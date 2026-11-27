/**
 * Temporal workflows for agent orchestration.
 *
 * DETERMINISM RULES (enforced by Temporal's sandbox and by code review):
 *  - Only `@temporalio/workflow` and `./types` (pure) may be imported here.
 *  - No I/O, no Date-based business logic, no randomness, no Node APIs.
 *  - Every DB write, Hermes call, policy decision and clock-sensitive check
 *    happens in an activity (activities.ts).
 *
 * Workflow IDs are derived from SONIC IDs (`agent-run-<id>`, `agent-task-<id>`),
 * so a duplicate start is rejected by Temporal: execution is idempotent.
 */
import {
  ActivityCancellationType, ApplicationFailure, CancellationScope, condition, defineQuery, defineSignal, executeChild, isCancellation,
  proxyActivities, setHandler, workflowInfo,
} from '@temporalio/workflow';
import type {
  AgentActivitiesApi, ApprovalDecisionSignal, ApprovalGateArgs, RunRef, StepOutcome, TaskRef, ToolResultForPrompt,
} from './types';
import { APPROVAL_SIGNAL, NON_RETRYABLE, STATUS_QUERY, taskWorkflowId } from './types';

const acts = proxyActivities<AgentActivitiesApi>({
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '1s', backoffCoefficient: 2, maximumInterval: '30s', maximumAttempts: 10, nonRetryableErrorTypes: NON_RETRYABLE },
});

export const approvalDecided = defineSignal<[ApprovalDecisionSignal]>(APPROVAL_SIGNAL);

export interface WorkflowStatus {
  phase: string;
  attempts: number;
  waitingForApproval: string | null;
}
export const statusQuery = defineQuery<WorkflowStatus>(STATUS_QUERY);

/** Finds the ApplicationFailure type anywhere in a failure's cause chain. */
function failureType(err: unknown): string | undefined {
  let e: unknown = err;
  for (let i = 0; i < 6 && e; i++) {
    if (e instanceof ApplicationFailure && e.type) return e.type;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

function failureMessage(err: unknown): string {
  let e: unknown = err;
  let msg = (err as Error)?.message ?? 'error';
  for (let i = 0; i < 6 && e; i++) {
    if (e instanceof ApplicationFailure) msg = e.message;
    e = (e as { cause?: unknown }).cause;
  }
  return msg.slice(0, 500);
}

/** Shared human-approval gate: durable wait for a signal, with expiry. */
async function approvalGate(
  decisions: Map<string, 'approved' | 'rejected'>,
  state: WorkflowStatus,
  args: Omit<ApprovalGateArgs, 'workflowId'>,
): Promise<{ outcome: 'approved' | 'rejected' | 'expired'; approvalRequestId: string }> {
  const req = await acts.requestApproval({ ...args, workflowId: workflowInfo().workflowId });
  if (req.alreadyDecided) return { outcome: req.alreadyDecided, approvalRequestId: req.approvalRequestId };
  state.waitingForApproval = req.approvalRequestId;
  const signalled = await condition(() => decisions.has(req.approvalRequestId), req.expiresInMs);
  state.waitingForApproval = null;
  // If the timer fired, the decision may still exist in the DB (signal lost); the activity checks.
  const outcome = signalled
    ? decisions.get(req.approvalRequestId)!
    : await acts.resolveExpiredApproval({ tenantId: args.tenantId, runId: args.runId, approvalRequestId: req.approvalRequestId });
  if (outcome === 'approved') await acts.resumeAfterApproval({ tenantId: args.tenantId, runId: args.runId, taskId: args.taskId });
  return { outcome, approvalRequestId: req.approvalRequestId };
}

// ===================================================== agent task workflow ===
/**
 * Executes ONE agent task: budget reservation → (approval) → runtime attempts
 * with structured-output validation, bounded tool rounds and one repair
 * attempt → completion. Budget is always settled, even on failure/cancel.
 */
export async function agentTaskWorkflow(ref: TaskRef): Promise<unknown> {
  const decisions = new Map<string, 'approved' | 'rejected'>();
  const state: WorkflowStatus = { phase: 'starting', attempts: 0, waitingForApproval: null };
  setHandler(approvalDecided, (s) => void decisions.set(s.approvalRequestId, s.decision));
  setHandler(statusQuery, () => state);

  // Everything, including start-up, is inside the try: a cancellation that arrives before the
  // first activity runs must still close the task and settle the budget (never leave it pending).
  try {
  await acts.recordWorkflow({ tenantId: ref.tenantId, runId: ref.runId, taskId: ref.taskId, workflowId: workflowInfo().workflowId, type: 'agent_task' });
  const spec = await acts.beginTask(ref);
  if (spec.alreadyTerminal) return null;

  // Per-agent timeout. Heartbeats let Temporal detect a dead worker quickly and
  // retry the activity elsewhere; the retry re-attaches to the same runtime run.
  const runtime = proxyActivities<Pick<AgentActivitiesApi, 'runAttempt'>>({
    startToCloseTimeout: `${spec.timeoutSeconds + 60}s`,
    heartbeatTimeout: `${spec.heartbeatSeconds}s`,
    // Cancellation completes only after the activity has stopped the remote
    // run, so "cancelled" in SONIC guarantees no runtime work continues.
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: { initialInterval: '2s', backoffCoefficient: 2, maximumAttempts: 5, nonRetryableErrorTypes: NON_RETRYABLE },
  });

    state.phase = 'reserving_budget';
    const reservation = await acts.reserveTaskBudget(ref);
    if (reservation.kind === 'approval_required') {
      state.phase = 'awaiting_budget_approval';
      const gate = await approvalGate(decisions, state, {
        tenantId: ref.tenantId, runId: ref.runId, taskId: ref.taskId, kind: 'budget', gateKey: `budget:${ref.taskId}`,
        reason: `Estimated cost exceeds the approval threshold`,
        details: { estimatedMicros: reservation.amountMicros, thresholdMicros: reservation.thresholdMicros },
      });
      if (gate.outcome !== 'approved') {
        throw ApplicationFailure.nonRetryable(`Budget approval ${gate.outcome}`, gate.outcome === 'rejected' ? 'ApprovalRejected' : 'ApprovalExpired');
      }
    }

    let attemptNumber = 0;
    let toolRounds = 0;
    let repairs = 0;
    let runtimeFailures = 0;
    let kind: 'initial' | 'tool_followup' | 'repair' = 'initial';
    let toolResults: ToolResultForPrompt[] = [];
    let repairErrors: string[] = [];

    for (;;) {
      attemptNumber++;
      state.phase = 'running';
      state.attempts = attemptNumber;
      let outcome;
      try {
        outcome = await runtime.runAttempt({ ...ref, attemptNumber, kind, toolResults, repairErrors });
      } catch (err) {
        // Failure recovery: a runtime-side failure/interruption gets ONE fresh
        // attempt (new idempotency key). Policy/timeout failures do not.
        if (!isCancellation(err) && failureType(err) === 'RuntimeFailed' && runtimeFailures++ < 1) continue;
        throw err;
      }

      if (outcome.kind === 'final') {
        state.phase = 'completed';
        await acts.completeTask({ ...ref, result: outcome.result });
        return outcome.result;
      }
      if (outcome.kind === 'invalid') {
        if (repairs++ >= 1) throw ApplicationFailure.nonRetryable(`Invalid output: ${outcome.errors.slice(0, 5).join('; ')}`, 'InvalidOutput');
        kind = 'repair';
        repairErrors = outcome.errors;
        toolResults = [];
        continue;
      }
      // Tool requests: evaluated and executed by SONIC, never by the runtime.
      if (toolRounds++ >= spec.maxToolRounds) throw ApplicationFailure.nonRetryable('Too many tool rounds', 'PolicyViolation');
      state.phase = 'tools';
      const evaluations = await acts.evaluateToolRequests({ ...ref, attemptId: outcome.attemptId, requests: outcome.requests });
      const approvals: Record<number, { approvalRequestId: string; approved: boolean }> = {};
      for (const e of evaluations.filter((x) => x.decision === 'approval_required')) {
        state.phase = 'awaiting_tool_approval';
        const gate = await approvalGate(decisions, state, {
          tenantId: ref.tenantId, runId: ref.runId, taskId: ref.taskId, kind: 'tool', gateKey: `tool:${outcome.attemptId}:${e.index}`,
          reason: `Agent requests tool ${e.tool}`, details: { tool: e.tool, arguments: outcome.requests[e.index].arguments },
        });
        approvals[e.index] = { approvalRequestId: gate.approvalRequestId, approved: gate.outcome === 'approved' };
      }
      toolResults = await acts.executeTools({ ...ref, attemptId: outcome.attemptId, requests: outcome.requests, evaluations, approvals });
      kind = 'tool_followup';
      repairErrors = [];
    }
  } catch (err) {
    if (isCancellation(err)) {
      await CancellationScope.nonCancellable(() => acts.cancelTask(ref));
      throw err;
    }
    await CancellationScope.nonCancellable(() =>
      acts.failTask({ ...ref, reason: failureType(err) ?? 'Error', detail: failureMessage(err) }));
    throw err;
  } finally {
    await CancellationScope.nonCancellable(() => acts.settleTaskBudget(ref));
  }
}

// ====================================================== agent run workflow ===
/**
 * Top-level run. single_agent: one task. objective: the Overseer plans →
 * SONIC validates the plan (agents, permissions, DAG, cost) → optional human
 * approval → specialists run as child workflows in dependency order →
 * the Overseer writes the final report. Failed steps skip their dependents
 * and are reported (escalation) rather than silently dropped.
 */
export async function agentRunWorkflow(ref: RunRef): Promise<void> {
  const decisions = new Map<string, 'approved' | 'rejected'>();
  const state: WorkflowStatus = { phase: 'starting', attempts: 0, waitingForApproval: null };
  setHandler(approvalDecided, (s) => void decisions.set(s.approvalRequestId, s.decision));
  setHandler(statusQuery, () => state);

  const runTask = (taskId: string) =>
    executeChild(agentTaskWorkflow, { workflowId: taskWorkflowId(taskId), args: [{ ...ref, taskId }] });

  // Start-up is inside the try so a cancellation before the first activity still closes the run.
  try {
    await acts.recordWorkflow({ ...ref, taskId: null, workflowId: workflowInfo().workflowId, type: 'agent_run' });
    const run = await acts.beginRun(ref);
    if (run.alreadyTerminal) return;

    if (run.kind === 'single_agent') {
      state.phase = 'running';
      await runTask(run.firstTaskId);
      await acts.completeRun({ ...ref, status: 'completed', resultTaskId: run.firstTaskId });
      return;
    }

    state.phase = 'planning';
    await runTask(run.firstTaskId);
    const plan = await acts.preparePlan({ ...ref, planTaskId: run.firstTaskId });

    if (plan.approvalRequired) {
      state.phase = 'awaiting_plan_approval';
      const gate = await approvalGate(decisions, state, {
        ...ref, taskId: null, kind: 'plan', gateKey: 'plan',
        reason: 'Estimated run cost exceeds the approval threshold',
        details: { estimatedMicros: plan.estimateMicros, thresholdMicros: plan.thresholdMicros, steps: plan.steps.map((s) => ({ key: s.key, agent: s.agentKey, skipped: s.skipped })) },
      });
      if (gate.outcome !== 'approved') {
        throw ApplicationFailure.nonRetryable(`Plan approval ${gate.outcome}`, gate.outcome === 'rejected' ? 'ApprovalRejected' : 'ApprovalExpired');
      }
    }

    state.phase = 'delegating';
    const outcomes = new Map<string, StepOutcome>();
    for (const s of plan.steps.filter((x) => x.skipped)) outcomes.set(s.key, { key: s.key, status: 'skipped', reason: s.skipReason });
    const pending = new Set(plan.steps.filter((s) => !s.skipped));

    while (pending.size > 0) {
      // Steps whose dependencies did not complete are skipped, not run.
      for (const s of [...pending]) {
        const bad = s.dependsOn.find((d) => outcomes.has(d) && outcomes.get(d)!.status !== 'completed');
        if (bad) {
          pending.delete(s);
          const reason = `dependency "${bad}" did not complete`;
          await acts.skipTask({ ...ref, taskId: s.taskId, reason });
          outcomes.set(s.key, { key: s.key, status: 'skipped', reason });
        }
      }
      const ready = [...pending].filter((s) => s.dependsOn.every((d) => outcomes.get(d)?.status === 'completed'));
      if (ready.length === 0) break; // validated acyclic in preparePlan; defensive
      for (const s of ready) pending.delete(s);
      await Promise.all(ready.map(async (s) => {
        try {
          await runTask(s.taskId);
          outcomes.set(s.key, { key: s.key, status: 'completed' });
        } catch (err) {
          if (isCancellation(err)) throw err;
          outcomes.set(s.key, { key: s.key, status: 'failed', reason: failureMessage(err) });
        }
      }));
    }

    const results = [...outcomes.values()];
    if (!results.some((o) => o.status === 'completed')) {
      throw ApplicationFailure.nonRetryable('No delegated step completed', 'RuntimeFailed');
    }

    state.phase = 'reporting';
    const report = await acts.createReportTask({ ...ref, outcomes: results });
    await runTask(report.taskId);
    const problems = results.some((o) => o.status === 'failed' || (o.status === 'skipped' && o.reason?.startsWith('dependency')));
    await acts.completeRun({ ...ref, status: problems ? 'completed_with_errors' : 'completed', resultTaskId: report.taskId });
    state.phase = 'completed';
  } catch (err) {
    if (isCancellation(err)) {
      await CancellationScope.nonCancellable(() => acts.completeRun({ ...ref, status: 'cancelled', reason: 'Cancelled' }));
      throw err;
    }
    await CancellationScope.nonCancellable(() => acts.completeRun({ ...ref, status: 'failed', reason: `${failureType(err) ?? 'Error'}: ${failureMessage(err)}` }));
    throw err;
  }
}

// Module 04: the production workflow lives with its module but is bundled with the others (one workflows entry point).
export { productionWorkflow, productionDecided, productionStatus } from '../../production/orchestration/production-workflow';
