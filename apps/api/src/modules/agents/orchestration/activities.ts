import { Inject, Injectable, Logger } from '@nestjs/common';
import { Context } from '@temporalio/activity';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';
import { createHash } from 'node:crypto';
import type { AuthContext } from '../../../common/request-context';
import { AppConfigService } from '../../../config/app-config.service';
import { DatabaseService, Tx } from '../../../database/database.service';
import { AuditService } from '../../audit/audit.service';
import { BudgetExceededError, BudgetService } from '../budget.service';
import { EvidenceService } from '../evidence.service';
import { loadMemberContext } from '../member-context';
import { validateAgainst } from '../output-validator';
import { buildPrompt, parseEnvelope, ToolDescriptor } from '../prompting';
import { AgentRegistryService, AgentVersionSpec } from '../registry.service';
import { provenanceViolations } from '../source-provenance';
import { creativeOutputViolations } from '../../production/agents/creative-output-checks';
import { AGENT_RUNTIME, AgentRuntime, ModelSelection, RuntimeError, RuntimeRunStatus, TERMINAL_RUNTIME_STATES } from '../runtime/agent-runtime';
import { parsePricing, priceUsage, PricingTable } from '../runtime/pricing';
import { decideToolRequest } from '../tool-policy';
import { SONIC_TOOLS } from '../tools';
import type {
  AgentActivitiesApi, ApprovalGateArgs, AttemptArgs, AttemptOutcome, PlanStep, PreparedPlan, ReservationOutcome,
  RunCompletionStatus, RunRef, StepOutcome, TaskRef, TaskSpecForWorkflow, ToolEvaluation, ToolResultForPrompt,
} from './types';

interface RunRow {
  id: string; tenant_id: string; initiated_by: string; kind: 'objective' | 'single_agent'; objective: string;
  status: string; input: Record<string, unknown>; root_agent_version_id: string;
}
interface TaskRow {
  id: string; run_id: string; agent_version_id: string; step_key: string; purpose: 'plan' | 'step' | 'report' | 'single';
  depends_on: string[]; input: Record<string, unknown>; output: unknown; status: string; status_reason: string | null;
}

const RUN_TERMINAL = new Set(['completed', 'completed_with_errors', 'failed', 'cancelled']);
const TASK_TERMINAL = new Set(['completed', 'failed', 'cancelled', 'skipped']);
const RESERVED_STEP_KEYS = new Set(['plan', 'report', 'main']);
const MAX_TOOL_RESULT_CHARS = 16_000;

const fail = (message: string, type: string) => ApplicationFailure.nonRetryable(message, type);

/**
 * Temporal activities: every side effect of agent orchestration.
 *
 * Each activity:
 *  - runs in its own DB transaction under the run's tenant (RLS) and the
 *    initiating user's identity — the worker has no privileged access;
 *  - is idempotent, because Temporal may retry it (worker crash, timeout):
 *    rows are keyed by deterministic ids/keys and use ON CONFLICT / state guards;
 *  - throws non-retryable ApplicationFailures for policy outcomes so retries
 *    cannot change a security decision.
 */
@Injectable()
export class AgentActivities implements AgentActivitiesApi {
  private readonly logger = new Logger(AgentActivities.name);
  private readonly pricing: PricingTable;
  private readonly modelRoutes: Record<string, ModelSelection>;

  constructor(
    private readonly db: DatabaseService,
    private readonly registry: AgentRegistryService,
    private readonly budget: BudgetService,
    private readonly evidence: EvidenceService,
    private readonly audit: AuditService,
    private readonly config: AppConfigService,
    @Inject(AGENT_RUNTIME) private readonly runtime: AgentRuntime,
  ) {
    this.pricing = parsePricing(config.get('MODEL_PRICING_JSON'), {
      inputPerMTok: config.get('AGENT_FALLBACK_INPUT_USD_PER_MTOK'),
      outputPerMTok: config.get('AGENT_FALLBACK_OUTPUT_USD_PER_MTOK'),
    });
    const routes = config.get('AGENT_MODEL_ROUTES');
    this.modelRoutes = routes ? (JSON.parse(routes) as Record<string, ModelSelection>) : {};
  }

  /** Plain object of bound methods for Worker.create({ activities }). */
  toActivities(): AgentActivitiesApi {
    const names: (keyof AgentActivitiesApi)[] = [
      'beginRun', 'recordWorkflow', 'beginTask', 'reserveTaskBudget', 'runAttempt', 'evaluateToolRequests', 'executeTools',
      'requestApproval', 'resolveExpiredApproval', 'resumeAfterApproval', 'completeTask', 'failTask', 'cancelTask',
      'settleTaskBudget', 'preparePlan', 'skipTask', 'createReportTask', 'completeRun',
    ];
    return Object.fromEntries(names.map((n) => [n, (this[n] as (...a: unknown[]) => unknown).bind(this)])) as unknown as AgentActivitiesApi;
  }

  // ----------------------------------------------------------- helpers ---
  /** Opens a tx scoped to the run's tenant, then binds the initiating user. */
  private inRun<T>(ref: RunRef, fn: (tx: Tx, run: RunRow) => Promise<T>): Promise<T> {
    return this.db.withContext({ tenantId: ref.tenantId }, async (tx) => {
      const run = await tx.maybeOne<RunRow>(
        'SELECT id, tenant_id, initiated_by, kind, objective, status, input, root_agent_version_id FROM agent_runs WHERE id = $1',
        [ref.runId],
      );
      if (!run) throw fail(`Run ${ref.runId} not found in tenant`, 'NotFound');
      await tx.setContext({ tenantId: ref.tenantId, userId: run.initiated_by });
      return fn(tx, run);
    });
  }

  private async loadTask(tx: Tx, taskId: string, lock = false): Promise<TaskRow> {
    const t = await tx.maybeOne<TaskRow>(
      `SELECT id, run_id, agent_version_id, step_key, purpose, depends_on, input, output, status, status_reason
         FROM agent_tasks WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
      [taskId],
    );
    if (!t) throw fail(`Task ${taskId} not found`, 'NotFound');
    return t;
  }

  private async spec(tx: Tx, versionId: string): Promise<AgentVersionSpec> {
    const s = await this.registry.specByVersionId(tx, versionId);
    if (!s) throw fail(`Agent version ${versionId} not found`, 'NotFound');
    return s;
  }

  private async initiator(tx: Tx, run: RunRow): Promise<AuthContext> {
    const ctx = await loadMemberContext(tx, run.initiated_by, run.tenant_id);
    if (!ctx || !ctx.permissions.has('agents:run')) throw fail('Initiating user is no longer authorised to run agents', 'InitiatorUnauthorized');
    return ctx;
  }

  private async taskCost(tx: Tx, taskId: string): Promise<number> {
    return Number((await tx.one<{ c: string }>('SELECT COALESCE(sum(cost_micros), 0) AS c FROM model_usage WHERE task_id = $1', [taskId])).c);
  }

  // -------------------------------------------------------------- runs ---
  async beginRun(ref: RunRef) {
    return this.inRun(ref, async (tx, run) => {
      const first = await tx.one<{ id: string }>(
        "SELECT id FROM agent_tasks WHERE run_id = $1 AND purpose IN ('plan', 'single') ORDER BY created_at LIMIT 1",
        [run.id],
      );
      if (RUN_TERMINAL.has(run.status)) return { kind: run.kind, firstTaskId: first.id, alreadyTerminal: true };
      await tx.exec(
        "UPDATE agent_runs SET status = $2, started_at = COALESCE(started_at, now()) WHERE id = $1 AND status = 'pending'",
        [run.id, run.kind === 'objective' ? 'planning' : 'running'],
      );
      await this.evidence.event(tx, ref, 'run.started', { kind: run.kind }, 'run.started');
      return { kind: run.kind, firstTaskId: first.id, alreadyTerminal: false };
    });
  }

  async recordWorkflow(ref: RunRef & { taskId: string | null; workflowId: string; type: 'agent_run' | 'agent_task' }) {
    await this.inRun(ref, (tx) => tx.exec(
      `INSERT INTO workflow_instances (tenant_id, run_id, task_id, workflow_type, temporal_workflow_id, temporal_namespace, task_queue)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (temporal_workflow_id) DO NOTHING`,
      [ref.tenantId, ref.runId, ref.taskId, ref.type, ref.workflowId, this.config.get('TEMPORAL_NAMESPACE'), this.config.get('TEMPORAL_TASK_QUEUE')],
    ));
  }

  async completeRun(ref: RunRef & { status: RunCompletionStatus; resultTaskId?: string; reason?: string }) {
    await this.inRun(ref, async (tx, run) => {
      if (RUN_TERMINAL.has(run.status)) return;
      const result = ref.resultTaskId
        ? (await tx.maybeOne<{ output: unknown }>('SELECT output FROM agent_tasks WHERE id = $1', [ref.resultTaskId]))?.output ?? null
        : null;
      const cost = Number((await tx.one<{ c: string }>('SELECT COALESCE(sum(cost_micros), 0) AS c FROM model_usage WHERE run_id = $1', [run.id])).c);
      await tx.exec(
        `UPDATE agent_runs SET status = $2, result = $3, error = $4, actual_cost_micros = $5, completed_at = now() WHERE id = $1`,
        [run.id, ref.status, result === null ? null : JSON.stringify(result), ref.reason ? JSON.stringify({ reason: ref.reason }) : null, cost],
      );
      // Any task still open (e.g. cancelled mid-flight) is closed so evidence is complete.
      await tx.exec(
        `UPDATE agent_tasks SET status = 'cancelled', status_reason = 'Run ended', completed_at = now()
          WHERE run_id = $1 AND status IN ('pending', 'awaiting_approval', 'running')`,
        [run.id],
      );
      await tx.exec(
        "UPDATE approval_requests SET status = 'cancelled', resolved_at = now() WHERE run_id = $1 AND status = 'pending'",
        [run.id],
      );
      const wfStatus = ref.status === 'cancelled' ? 'cancelled' : ref.status === 'failed' ? 'failed' : 'completed';
      await tx.exec("UPDATE workflow_instances SET status = $2, closed_at = now() WHERE run_id = $1 AND status = 'running'", [run.id, wfStatus]);
      await this.evidence.event(tx, ref, `run.${ref.status}`, { reason: ref.reason ?? null, costMicros: cost }, 'run.terminal');
      await this.audit.record(tx, {
        action: `agent_run.${ref.status}`, tenantId: run.tenant_id, actorUserId: run.initiated_by, targetType: 'agent_run', targetId: run.id,
        metadata: { costMicros: cost, reason: ref.reason ?? null },
      });
    });
  }

  // ------------------------------------------------------------- tasks ---
  async beginTask(ref: TaskRef): Promise<TaskSpecForWorkflow> {
    return this.inRun(ref, async (tx, run) => {
      const task = await this.loadTask(tx, ref.taskId, true);
      const spec = await this.spec(tx, task.agent_version_id);
      const base = {
        agentKey: spec.agentKey, purpose: task.purpose, timeoutSeconds: spec.timeoutSeconds, maxToolRounds: spec.maxToolRounds,
        heartbeatSeconds: this.config.get('AGENT_HEARTBEAT_SECONDS'),
      };
      if (TASK_TERMINAL.has(task.status) || RUN_TERMINAL.has(run.status)) return { ...base, alreadyTerminal: true };
      if (spec.agentStatus !== 'active') throw fail(`Agent ${spec.agentKey} is not active`, 'AgentInactive');
      const initiator = await this.initiator(tx, run);
      const missing = spec.requiredPermissions.filter((p) => !initiator.permissions.has(p));
      if (missing.length) throw fail(`Initiator lacks permissions: ${missing.join(', ')}`, 'InitiatorUnauthorized');
      await tx.exec("UPDATE agent_tasks SET status = 'running', started_at = COALESCE(started_at, now()) WHERE id = $1 AND status = 'pending'", [task.id]);
      await this.evidence.event(tx, ref, 'task.started', { agent: spec.agentKey, version: spec.version, purpose: task.purpose }, `task.started:${task.id}`);
      return { ...base, alreadyTerminal: false };
    });
  }

  async reserveTaskBudget(ref: TaskRef): Promise<ReservationOutcome> {
    try {
      return await this.inRun(ref, async (tx, run) => {
        const task = await this.loadTask(tx, ref.taskId);
        const spec = await this.spec(tx, task.agent_version_id);
        const amount = spec.maxTaskBudgetMicros;
        const { policy } = await this.budget.reserve(tx, { tenantId: ref.tenantId, runId: ref.runId, taskId: ref.taskId, amountMicros: amount });
        await tx.exec('UPDATE agent_tasks SET estimated_cost_micros = $2 WHERE id = $1 AND status NOT IN (\'completed\',\'failed\',\'cancelled\',\'skipped\')', [task.id, amount]);
        await this.evidence.event(tx, ref, 'budget.reserved', { amountMicros: amount }, `budget.reserved:${task.id}`);
        // Objective runs are approved once at plan level; single-agent runs per task.
        if (run.kind === 'single_agent' && amount > policy.approvalThresholdMicros) {
          return { kind: 'approval_required', amountMicros: amount, thresholdMicros: policy.approvalThresholdMicros } as const;
        }
        return { kind: 'reserved', amountMicros: amount } as const;
      });
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        await this.inRun(ref, (tx) => this.evidence.event(tx, ref, 'budget.exceeded', { scope: e.scope, requestedMicros: e.requestedMicros, availableMicros: e.availableMicros }, `budget.exceeded:${ref.taskId}`));
        throw fail(e.message, 'BudgetExceeded');
      }
      throw e;
    }
  }

  /** Builds the prompt for an attempt. Upstream outputs and tool results enter only as untrusted data. */
  private async buildAttemptPrompt(tx: Tx, run: RunRow, task: TaskRow, spec: AgentVersionSpec, args: AttemptArgs) {
    let taskInput: unknown = task.input;
    if (task.purpose === 'step' && task.depends_on.length) {
      const upstream = await tx.many<{ step_key: string; output: unknown }>(
        "SELECT step_key, output FROM agent_tasks WHERE run_id = $1 AND step_key = ANY($2) AND status = 'completed'",
        [run.id, task.depends_on],
      );
      taskInput = { ...task.input, context: { ...(task.input.context as object), upstream: Object.fromEntries(upstream.map((u) => [u.step_key, u.output])) } };
    }
    if (task.purpose === 'report') {
      const steps = await tx.many(
        `SELECT t.step_key AS key, d.key AS agent, t.status, t.status_reason AS reason, t.output
           FROM agent_tasks t JOIN agent_versions v ON v.id = t.agent_version_id JOIN agent_definitions d ON d.id = v.agent_id
          WHERE t.run_id = $1 AND t.purpose = 'step' ORDER BY t.created_at`,
        [run.id],
      );
      taskInput = { ...task.input, stepResults: steps };
    }
    // Defence in depth: the assembled input must satisfy the agent's input schema.
    const inputCheck = validateAgainst(spec.inputSchema, taskInput);
    if (!inputCheck.valid) throw fail(`Task input rejected by ${spec.agentKey} input schema: ${inputCheck.errors.join('; ')}`, 'PolicyViolation');
    const tools: ToolDescriptor[] = spec.tools
      .filter((g) => SONIC_TOOLS.has(g.toolKey))
      .map((g) => ({ key: g.toolKey, description: SONIC_TOOLS.get(g.toolKey)!.description, argumentsSchema: SONIC_TOOLS.get(g.toolKey)!.argumentsSchema, requiresApproval: g.requiresApproval }));
    const trustedContext = spec.agentKey === 'overseer' ? { agents: await this.registry.roster(tx) } : undefined;
    return buildPrompt({
      agentName: spec.agentName, agentInstructions: spec.instructions, outputSchema: spec.outputSchema, tools, trustedContext,
      taskInput, toolResults: args.toolResults, repairErrors: args.repairErrors,
    });
  }

  /**
   * One runtime attempt: create/resume attempt → start (idempotent) → poll
   * with heartbeats → meter usage → parse & validate. Safe to retry at any
   * point: the idempotency key is derived from (task, attempt number), so a
   * retried activity re-attaches to the same runtime run.
   */
  async runAttempt(args: AttemptArgs): Promise<AttemptOutcome> {
    const ctx = Context.current();
    const idemKey = `sonic-attempt:${args.taskId}:${args.attemptNumber}`;

    // 1. Create or resume the attempt record and (if needed) start the runtime run.
    const prep = await this.inRun(args, async (tx, run) => {
      const task = await this.loadTask(tx, args.taskId);
      if (TASK_TERMINAL.has(task.status)) throw fail(`Task already ${task.status}`, 'NotFound');
      const spec = await this.spec(tx, task.agent_version_id);
      await tx.exec(
        `INSERT INTO agent_task_attempts (tenant_id, task_id, attempt_number, kind, runtime, runtime_idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (task_id, attempt_number) DO NOTHING`,
        [args.tenantId, args.taskId, args.attemptNumber, args.kind, this.runtime.name, idemKey],
      );
      const attempt = await tx.one<{ id: string; runtime_run_id: string | null; status: string; started_at: Date }>(
        'SELECT id, runtime_run_id, status, started_at FROM agent_task_attempts WHERE task_id = $1 AND attempt_number = $2',
        [args.taskId, args.attemptNumber],
      );
      const prompt = await this.buildAttemptPrompt(tx, run, task, spec, args);
      // Exposure control: never send an unbounded prompt (its input tokens are billed). Non-retryable.
      const size = prompt.instructions.length + prompt.input.length;
      if (size > this.config.get('AGENT_MAX_PROMPT_CHARS')) throw fail(`Prompt is ${size} characters, above the ${this.config.get('AGENT_MAX_PROMPT_CHARS')} limit`, 'PolicyViolation');
      return { run, task, spec, attempt, prompt };
    });
    const { task, spec, attempt } = prep;
    const ev = { tenantId: args.tenantId, runId: args.runId, taskId: args.taskId, attemptId: attempt.id };

    let runtimeRunId = attempt.runtime_run_id;
    if (!runtimeRunId) {
      try {
        const started = await this.runtime.startRun({
          instructions: prep.prompt.instructions,
          input: prep.prompt.input,
          model: this.modelRoutes[spec.modelConfig.route ?? ''] ?? null,
          sessionId: `sonic-${attempt.id}`,
          metadata: { tenantId: args.tenantId, runId: args.runId, taskId: args.taskId, attemptId: attempt.id, agentKey: spec.agentKey, purpose: task.purpose },
        }, idemKey);
        runtimeRunId = started.runtimeRunId;
      } catch (e) {
        throw this.toActivityError(e);
      }
      await this.inRun(args, async (tx) => {
        await tx.exec("UPDATE agent_task_attempts SET runtime_run_id = $2 WHERE id = $1 AND status = 'started'", [attempt.id, runtimeRunId]);
        await this.evidence.log(tx, ev, 'info', `Runtime run started (${this.runtime.name})`, { runtimeRunId, kind: args.kind }, `attempt.started:${attempt.id}`);
      });
    }

    // 2. Poll until terminal, heartbeating so a dead worker is detected and
    //    the activity resumes elsewhere. Cancellation stops the remote run.
    const deadline = attempt.started_at.getTime() + spec.timeoutSeconds * 1000;
    const pollMs = this.config.get('AGENT_POLL_INTERVAL_MS');
    let status: RuntimeRunStatus;
    try {
      for (;;) {
        try {
          status = await this.runtime.getRun(runtimeRunId);
        } catch (e) {
          throw this.toActivityError(e);
        }
        ctx.heartbeat({ runtimeRunId, state: status.state });
        if (TERMINAL_RUNTIME_STATES.has(status.state)) break;
        if (status.state === 'waiting_for_approval') {
          // SONIC never lets the runtime gate its own (native) tools; treat as a policy breach.
          await this.runtime.stopRun(runtimeRunId).catch(() => undefined);
          await this.finishAttempt(args, attempt.id, 'failed', null, { reason: 'runtime_native_approval_requested' });
          throw fail('Runtime requested a native tool approval; native tools must be disabled for SONIC', 'RuntimeRejected');
        }
        if (Date.now() > deadline) {
          await this.runtime.stopRun(runtimeRunId).catch(() => undefined);
          await this.finishAttempt(args, attempt.id, 'timed_out', null, { reason: `exceeded ${spec.timeoutSeconds}s` });
          throw fail(`Agent ${spec.agentKey} exceeded its ${spec.timeoutSeconds}s timeout`, 'RuntimeTimeout');
        }
        await ctx.sleep(pollMs); // rejects with CancelledFailure on cancellation
      }
    } catch (e) {
      // Only a genuine cancellation request stops the remote run. Worker
      // shutdown or an activity timeout also surface as cancellation, but the
      // retried activity must re-attach to the SAME runtime run (idempotency
      // key), so the remote work is deliberately left running.
      if ((e instanceof CancelledFailure || ctx.cancellationSignal.aborted) && ctx.cancellationDetails?.cancelRequested) {
        await this.runtime.stopRun(runtimeRunId).catch(() => undefined);
        await this.finishAttempt(args, attempt.id, 'cancelled', null, { reason: 'workflow cancelled' }).catch(() => undefined);
      }
      throw e;
    }

    // 3. Meter usage (idempotent per attempt) and record the attempt outcome.
    if (status.usage) {
      const { costMicros, source } = priceUsage(this.pricing, status.usage, status.served);
      await this.inRun(args, async (tx) => {
        await tx.exec(
          `INSERT INTO model_usage (tenant_id, run_id, task_id, attempt_id, runtime, provider, model, input_tokens, output_tokens,
                                    cache_read_tokens, cache_write_tokens, cost_micros, pricing_source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (attempt_id) DO NOTHING`,
          [args.tenantId, args.runId, args.taskId, attempt.id, this.runtime.name, status.served?.provider ?? null, status.served?.model ?? null,
            status.usage!.inputTokens, status.usage!.outputTokens, status.usage!.cacheReadTokens, status.usage!.cacheWriteTokens, costMicros, source],
        );
      });
    }

    if (status.state !== 'completed') {
      const st = status.state === 'cancelled' ? 'cancelled' : status.state === 'interrupted' ? 'interrupted' : 'failed';
      await this.finishAttempt(args, attempt.id, st, null, { runtimeError: (status.error ?? '').slice(0, 500) });
      throw fail(`Runtime run ${status.state}: ${(status.error ?? '').slice(0, 300)}`, 'RuntimeFailed');
    }

    const parsed = parseEnvelope(status.output);
    const digest = createHash('sha256').update(status.output ?? '').digest('hex');
    if (!parsed.ok) {
      await this.finishAttempt(args, attempt.id, 'completed', digest, { validation: parsed.errors }, false);
      return { kind: 'invalid', attemptId: attempt.id, errors: parsed.errors };
    }
    if (parsed.status === 'needs_tools') {
      await this.finishAttempt(args, attempt.id, 'completed', digest, { toolRequests: parsed.toolRequests.map((r) => r.tool) }, true);
      return { kind: 'tool_requests', attemptId: attempt.id, requests: parsed.toolRequests };
    }
    const check = validateAgainst(spec.outputSchema, parsed.result);
    const errors = check.valid ? [] : check.errors;
    // Overseer outputs a union; the variant must match the task's purpose.
    if (check.valid && spec.agentKey === 'overseer') {
      const kind = (parsed.result as { kind?: string }).kind;
      if ((task.purpose === 'plan' && kind !== 'plan') || (task.purpose === 'report' && kind !== 'report')) {
        errors.push(`result.kind must be "${task.purpose}"`);
      }
    }
    // A declared data source must be backed by what actually happened (see source-provenance.ts).
    if (check.valid && !errors.length) {
      const evidence = await this.inRun(args, async (tx) => ({
        ok: Number((await tx.one<{ n: string }>("SELECT count(*) AS n FROM agent_tool_invocations WHERE task_id = $1 AND status = 'succeeded'", [args.taskId])).n),
        upstream: task.purpose === 'report'
          ? (await tx.many<{ s: string | null }>("SELECT output -> 'dataProvenance' ->> 'source' AS s FROM agent_tasks WHERE run_id = $1 AND purpose = 'step' AND status = 'completed'", [args.runId])).map((r) => r.s ?? undefined)
          : null,
      }));
      errors.push(...provenanceViolations(parsed.result, { succeededToolCalls: evidence.ok, upstreamSources: evidence.upstream }));
      // Creative agents: semantic rules a JSON Schema cannot express (imitation requests, voice policy, processing limits).
      errors.push(...creativeOutputViolations(spec.agentKey, parsed.result, { taskInput: task.input }));
    }
    if (errors.length) {
      await this.finishAttempt(args, attempt.id, 'completed', digest, { validation: errors }, false);
      return { kind: 'invalid', attemptId: attempt.id, errors };
    }
    await this.finishAttempt(args, attempt.id, 'completed', digest, {}, true);
    return { kind: 'final', attemptId: attempt.id, result: parsed.result };
  }

  private async finishAttempt(
    ref: TaskRef, attemptId: string, status: string, digest: string | null, data: Record<string, unknown>, valid?: boolean,
  ): Promise<void> {
    await this.inRun(ref, async (tx) => {
      await tx.exec(
        `UPDATE agent_task_attempts SET status = $2, raw_output_sha256 = $3, output_valid = $4, error = $5, finished_at = now()
          WHERE id = $1 AND status = 'started'`,
        [attemptId, status, digest, valid ?? null, status === 'completed' ? null : JSON.stringify(data)],
      );
      await this.evidence.log(tx, { ...ref, attemptId }, status === 'completed' && valid !== false ? 'info' : 'warn',
        `Attempt ${status}${valid === false ? ' (output rejected by validation)' : ''}`, data, `attempt.finished:${attemptId}`);
    });
  }

  private toActivityError(e: unknown): Error {
    if (e instanceof RuntimeError) {
      return e.retryable ? new Error(`Runtime ${e.code}: ${e.message}`) : fail(`Runtime ${e.code}: ${e.message}`, 'RuntimeRejected');
    }
    return e as Error;
  }

  // -------------------------------------------------------------- tools ---
  async evaluateToolRequests(ref: TaskRef & { attemptId: string; requests: { tool: string; arguments: Record<string, unknown> }[] }): Promise<ToolEvaluation[]> {
    return this.inRun(ref, async (tx, run) => {
      const task = await this.loadTask(tx, ref.taskId);
      const spec = await this.spec(tx, task.agent_version_id);
      const initiator = await this.initiator(tx, run);
      const prior = await tx.many<{ tool_key: string; n: number }>(
        "SELECT tool_key, count(*)::int AS n FROM agent_tool_invocations WHERE task_id = $1 AND decision IN ('allowed', 'approved') GROUP BY tool_key",
        [task.id],
      );
      const counts = new Map(prior.map((p) => [p.tool_key, p.n]));
      const out: ToolEvaluation[] = ref.requests.map((request, index) => {
        const d = decideToolRequest({
          request, registry: SONIC_TOOLS, grants: spec.tools, initiatorPermissions: initiator.permissions, priorCalls: counts.get(request.tool) ?? 0,
        });
        if (d.decision !== 'denied') counts.set(request.tool, (counts.get(request.tool) ?? 0) + 1);
        return { index, tool: request.tool, decision: d.decision, reason: d.decision === 'denied' ? d.reason : undefined };
      });
      await this.evidence.event(tx, ref, 'tool.evaluated', { attemptId: ref.attemptId, evaluations: out }, `tool.evaluated:${ref.attemptId}`);
      return out;
    });
  }

  /**
   * Executes allowed/approved tool requests as the initiating user under RLS.
   * Each invocation is recorded once (insert-only); a retried activity returns
   * the recorded result instead of executing a write tool twice.
   */
  async executeTools(ref: TaskRef & {
    attemptId: string;
    requests: { tool: string; arguments: Record<string, unknown> }[];
    evaluations: ToolEvaluation[];
    approvals: Record<number, { approvalRequestId: string; approved: boolean }>;
  }): Promise<ToolResultForPrompt[]> {
    return this.inRun(ref, async (tx, run) => {
      const recorded = new Map((await tx.many<{ request_index: number; tool_key: string; status: string; decision: string; result: unknown }>(
        'SELECT request_index, tool_key, status, decision, result FROM agent_tool_invocations WHERE attempt_id = $1', [ref.attemptId],
      )).map((r) => [r.request_index, r]));
      const initiator = await loadMemberContext(tx, run.initiated_by, run.tenant_id);
      const results: ToolResultForPrompt[] = [];

      for (const e of ref.evaluations) {
        const req = ref.requests[e.index];
        const prior = recorded.get(e.index);
        if (prior) {
          results.push({ tool: prior.tool_key, status: prior.decision === 'rejected' ? 'rejected' : (prior.status as ToolResultForPrompt['status']), result: prior.result });
          continue;
        }
        let decision: string = e.decision;
        let status: 'succeeded' | 'failed' | 'denied' = 'denied';
        let result: unknown = { denied: e.reason };
        const approval = ref.approvals[e.index];

        if (e.decision === 'approval_required') {
          decision = approval?.approved ? 'approved' : 'rejected';
          result = { denied: 'rejected_by_approver' };
        }
        if ((decision === 'allowed' || decision === 'approved') && initiator) {
          try {
            const out = await tx.savepoint(() => SONIC_TOOLS.get(req.tool)!.execute({ tx, initiator, runId: ref.runId, taskId: ref.taskId }, req.arguments));
            const text = JSON.stringify(out);
            result = text.length > MAX_TOOL_RESULT_CHARS ? { truncated: true, preview: text.slice(0, MAX_TOOL_RESULT_CHARS) } : out;
            status = 'succeeded';
          } catch (err) {
            this.logger.warn(`Tool ${req.tool} failed: ${(err as Error).message}`);
            result = { error: 'Tool execution failed' }; // no internals to the model
            status = 'failed';
          }
        } else if (decision === 'allowed' || decision === 'approved') {
          decision = 'denied';
          result = { denied: 'initiator_lacks_permission' };
        }
        await tx.exec(
          `INSERT INTO agent_tool_invocations (tenant_id, run_id, task_id, attempt_id, request_index, tool_key, arguments, decision,
                                               denial_reason, approval_request_id, status, result)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [ref.tenantId, ref.runId, ref.taskId, ref.attemptId, e.index, req.tool.slice(0, 100), JSON.stringify(req.arguments),
            decision === 'approval_required' ? 'rejected' : decision, e.reason ?? (decision === 'rejected' ? 'rejected_by_approver' : null),
            approval?.approvalRequestId ?? null, status, JSON.stringify(result)],
        );
        if (status === 'succeeded' && SONIC_TOOLS.get(req.tool) && req.tool !== 'projects.list') {
          await this.audit.record(tx, {
            action: 'agent_tool.executed', tenantId: run.tenant_id, actorUserId: run.initiated_by, targetType: 'agent_task', targetId: ref.taskId,
            metadata: { tool: req.tool, runId: run.id },
          });
        }
        results.push({ tool: req.tool, status: decision === 'rejected' ? 'rejected' : status, result });
      }
      await this.evidence.event(tx, ref, 'tool.executed', { attemptId: ref.attemptId, results: results.map((r) => ({ tool: r.tool, status: r.status })) }, `tool.executed:${ref.attemptId}`);
      return results;
    });
  }

  // ---------------------------------------------------------- approvals ---
  async requestApproval(args: ApprovalGateArgs) {
    return this.inRun(args, async (tx, run) => {
      const minutes = this.config.get('AGENT_APPROVAL_TIMEOUT_MINUTES');
      await tx.exec(
        `INSERT INTO approval_requests (tenant_id, run_id, task_id, kind, reason, details, requested_by, temporal_workflow_id, gate_key, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(mins => $10)) ON CONFLICT (run_id, gate_key) DO NOTHING`,
        [args.tenantId, args.runId, args.taskId, args.kind, args.reason, JSON.stringify(args.details), run.initiated_by, args.workflowId, args.gateKey, minutes],
      );
      const req = await tx.one<{ id: string; status: string; ms: number }>(
        `SELECT id, status, GREATEST(1000, (EXTRACT(EPOCH FROM (expires_at - now())) * 1000)::bigint)::int AS ms
           FROM approval_requests WHERE run_id = $1 AND gate_key = $2`,
        [args.runId, args.gateKey],
      );
      if (req.status === 'pending') {
        await tx.exec("UPDATE agent_runs SET status = 'awaiting_approval' WHERE id = $1 AND status IN ('pending', 'planning', 'running')", [args.runId]);
        if (args.taskId) await tx.exec("UPDATE agent_tasks SET status = 'awaiting_approval' WHERE id = $1 AND status IN ('pending', 'running')", [args.taskId]);
        await this.evidence.event(tx, args, 'approval.requested', { approvalRequestId: req.id, kind: args.kind, reason: args.reason }, `approval.requested:${req.id}`);
        await this.audit.record(tx, {
          action: 'approval.requested', tenantId: args.tenantId, actorUserId: run.initiated_by, targetType: 'approval_request', targetId: req.id,
          metadata: { kind: args.kind, runId: args.runId },
        });
      }
      const alreadyDecided = req.status === 'approved' ? 'approved' : req.status === 'pending' ? null : 'rejected';
      return { approvalRequestId: req.id, expiresInMs: req.ms, alreadyDecided } as const;
    });
  }

  /** Timer fired: honour a decision recorded in the DB (lost signal), else expire. */
  async resolveExpiredApproval(ref: RunRef & { approvalRequestId: string }): Promise<'approved' | 'rejected' | 'expired'> {
    return this.inRun(ref, async (tx) => {
      const r = await tx.one<{ status: string }>('SELECT status FROM approval_requests WHERE id = $1 FOR UPDATE', [ref.approvalRequestId]);
      if (r.status === 'approved' || r.status === 'rejected') return r.status;
      if (r.status === 'pending') {
        await tx.exec("UPDATE approval_requests SET status = 'expired', resolved_at = now() WHERE id = $1", [ref.approvalRequestId]);
        await this.evidence.event(tx, ref, 'approval.expired', { approvalRequestId: ref.approvalRequestId }, `approval.expired:${ref.approvalRequestId}`);
      }
      return 'expired';
    });
  }

  async resumeAfterApproval(ref: RunRef & { taskId: string | null }): Promise<void> {
    await this.inRun(ref, async (tx) => {
      await tx.exec("UPDATE agent_runs SET status = 'running' WHERE id = $1 AND status = 'awaiting_approval'", [ref.runId]);
      if (ref.taskId) await tx.exec("UPDATE agent_tasks SET status = 'running' WHERE id = $1 AND status = 'awaiting_approval'", [ref.taskId]);
    });
  }

  // ------------------------------------------------------ task closure ---
  private async closeTask(ref: TaskRef, status: 'completed' | 'failed' | 'cancelled' | 'skipped', output: unknown, reason: string | null): Promise<void> {
    await this.inRun(ref, async (tx) => {
      const task = await this.loadTask(tx, ref.taskId, true);
      if (TASK_TERMINAL.has(task.status)) return;
      const cost = await this.taskCost(tx, task.id);
      await tx.exec(
        'UPDATE agent_tasks SET status = $2, output = $3, status_reason = $4, actual_cost_micros = $5, completed_at = now() WHERE id = $1',
        [task.id, status, output === null ? null : JSON.stringify(output), reason, cost],
      );
      const wf = status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed';
      await tx.exec("UPDATE workflow_instances SET status = $2, closed_at = now() WHERE task_id = $1 AND status = 'running'", [task.id, wf]);
      await this.evidence.event(tx, ref, `task.${status}`, { reason, costMicros: cost }, `task.terminal:${task.id}`);
      if (status === 'failed') await this.evidence.log(tx, ref, 'error', `Task failed: ${reason ?? 'unknown'}`, {}, `task.failed.log:${task.id}`);
    });
  }

  async completeTask(ref: TaskRef & { result: unknown }) {
    await this.closeTask(ref, 'completed', ref.result, null);
  }
  async failTask(ref: TaskRef & { reason: string; detail?: string }) {
    await this.closeTask(ref, 'failed', null, `${ref.reason}${ref.detail ? `: ${ref.detail}` : ''}`.slice(0, 1000));
  }
  async cancelTask(ref: TaskRef) {
    await this.closeTask(ref, 'cancelled', null, 'Cancelled');
  }
  async skipTask(ref: TaskRef & { reason: string }) {
    await this.closeTask(ref, 'skipped', null, ref.reason);
  }

  async settleTaskBudget(ref: TaskRef) {
    await this.inRun(ref, async (tx) => {
      const settled = await this.budget.settle(tx, ref.taskId);
      if (!settled) return;
      await this.evidence.event(tx, ref, 'budget.settled', settled, `budget.settled:${ref.taskId}`);
      // Hermes cannot cap tokens per request, so one call may cost more than was reserved.
      // That is allowed to complete (we cannot un-spend it) but is never silent: it is
      // recorded as evidence, logged as a warning, and surfaced in the budget overview.
      if (settled.actualMicros > settled.reservedMicros) {
        const over = settled.actualMicros - settled.reservedMicros;
        await this.evidence.event(tx, ref, 'budget.overrun', { reservedMicros: settled.reservedMicros, actualMicros: settled.actualMicros, overrunMicros: over }, `budget.overrun:${ref.taskId}`);
        await this.evidence.log(tx, ref, 'warn', `Task cost exceeded its reservation by ${over} micro-dollars`, { reservedMicros: settled.reservedMicros, actualMicros: settled.actualMicros }, `budget.overrun.log:${ref.taskId}`);
      }
    });
  }

  // ------------------------------------------------------------ overseer ---
  /**
   * Validates the Overseer's plan server-side before anything is delegated:
   * structure (unique keys, known dependencies, acyclic), agents (exist,
   * not the overseer, active, initiator holds their required permissions)
   * and cost (within the per-run limit). Creates the step tasks idempotently.
   */
  async preparePlan(ref: RunRef & { planTaskId: string }): Promise<PreparedPlan> {
    try {
      return await this.inRun(ref, async (tx, run) => {
        const planTask = await this.loadTask(tx, ref.planTaskId);
        const plan = planTask.output as { kind: 'plan'; steps: { key: string; agent: string; objective: string; dependsOn: string[] }[] };
        if (planTask.status !== 'completed' || plan?.kind !== 'plan') throw fail('Plan task has no valid plan', 'InvalidPlan');

        const keys = new Set<string>();
        for (const s of plan.steps) {
          if (keys.has(s.key)) throw fail(`Duplicate step key ${s.key}`, 'InvalidPlan');
          if (RESERVED_STEP_KEYS.has(s.key)) throw fail(`Step key "${s.key}" is reserved`, 'InvalidPlan');
          keys.add(s.key);
        }
        for (const s of plan.steps) {
          for (const d of s.dependsOn) if (!keys.has(d) || d === s.key) throw fail(`Step ${s.key} has invalid dependency ${d}`, 'InvalidPlan');
        }
        // Kahn's algorithm: reject cycles.
        const indeg = new Map(plan.steps.map((s) => [s.key, s.dependsOn.length]));
        const queue = plan.steps.filter((s) => s.dependsOn.length === 0).map((s) => s.key);
        let visited = 0;
        while (queue.length) {
          const k = queue.shift()!;
          visited++;
          for (const s of plan.steps) if (s.dependsOn.includes(k)) {
            indeg.set(s.key, indeg.get(s.key)! - 1);
            if (indeg.get(s.key) === 0) queue.push(s.key);
          }
        }
        if (visited !== plan.steps.length) throw fail('Plan dependencies contain a cycle', 'InvalidPlan');

        const initiator = await this.initiator(tx, run);
        const policy = await this.budget.ensurePolicy(tx, run.tenant_id);
        const overseer = await this.spec(tx, planTask.agent_version_id);
        const steps: PlanStep[] = [];
        let estimate = overseer.maxTaskBudgetMicros * 2; // planning + final report

        for (const s of plan.steps) {
          const spec = await this.registry.currentSpecByKey(tx, s.agent);
          let skipReason: string | undefined;
          if (!spec) skipReason = `unknown agent "${s.agent}"`;
          else if (spec.agentKey === 'overseer') skipReason = 'the overseer cannot delegate to itself';
          else if (spec.agentStatus !== 'active') skipReason = `agent "${s.agent}" is not operational yet`;
          else if (spec.requiredPermissions.some((p) => !initiator.permissions.has(p))) skipReason = 'initiator lacks permissions for this agent';

          const versionId = spec?.versionId ?? overseer.versionId; // skipped rows still need a valid FK
          await tx.exec(
            // created_at uses clock_timestamp() (not the transaction's now()) so steps inserted in one
            // transaction keep the plan's order when listed "by creation time".
            `INSERT INTO agent_tasks (tenant_id, run_id, parent_task_id, agent_version_id, step_key, purpose, depends_on, input, status, status_reason, completed_at, created_at)
             VALUES ($1, $2, $3, $4, $5, 'step', $6, $7, $8, $9, CASE WHEN $8 = 'skipped' THEN now() END, clock_timestamp())
             ON CONFLICT (run_id, step_key) DO NOTHING`,
            [run.tenant_id, run.id, planTask.id, versionId, s.key, s.dependsOn,
              JSON.stringify({ objective: s.objective, context: { overallObjective: run.objective } }),
              skipReason ? 'skipped' : 'pending', skipReason ?? null],
          );
          const row = await tx.one<{ id: string }>('SELECT id FROM agent_tasks WHERE run_id = $1 AND step_key = $2', [run.id, s.key]);
          if (!skipReason) estimate += spec!.maxTaskBudgetMicros;
          steps.push({ taskId: row.id, key: s.key, agentKey: s.agent, dependsOn: s.dependsOn, skipped: !!skipReason, skipReason });
        }
        if (!steps.some((s) => !s.skipped)) throw fail('Plan contains no executable steps', 'InvalidPlan');
        if (estimate > policy.perRunLimitMicros) {
          throw new BudgetExceededError('per_run', estimate, policy.perRunLimitMicros);
        }
        await tx.exec("UPDATE agent_runs SET estimated_cost_micros = $2, status = CASE WHEN status = 'planning' THEN 'running' ELSE status END WHERE id = $1", [run.id, estimate]);
        await this.evidence.event(tx, ref, 'plan.prepared', {
          estimateMicros: estimate, steps: steps.map((s) => ({ key: s.key, agent: s.agentKey, skipped: s.skipped, reason: s.skipReason ?? null })),
        }, 'plan.prepared');
        return { steps, estimateMicros: estimate, approvalRequired: estimate > policy.approvalThresholdMicros, thresholdMicros: policy.approvalThresholdMicros };
      });
    } catch (e) {
      if (e instanceof BudgetExceededError) throw fail(e.message, 'BudgetExceeded');
      throw e;
    }
  }

  async createReportTask(ref: RunRef & { outcomes: StepOutcome[] }): Promise<{ taskId: string }> {
    return this.inRun(ref, async (tx, run) => {
      const overseer = await this.registry.currentSpecByKey(tx, 'overseer');
      await tx.exec(
        `INSERT INTO agent_tasks (tenant_id, run_id, agent_version_id, step_key, purpose, input)
         VALUES ($1, $2, $3, 'report', 'report', $4) ON CONFLICT (run_id, step_key) DO NOTHING`,
        [run.tenant_id, run.id, overseer!.versionId, JSON.stringify({ mode: 'report', objective: run.objective })],
      );
      return tx.one<{ taskId: string }>(`SELECT id AS "taskId" FROM agent_tasks WHERE run_id = $1 AND step_key = 'report'`, [run.id]);
    });
  }
}
