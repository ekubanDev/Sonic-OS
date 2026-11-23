import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { AppError, Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, PgError, Tx } from '../../database/database.service';
import { AppConfigService } from '../../config/app-config.service';
import { AuditService } from '../audit/audit.service';
import type { CreateAgentRunDto } from './agents.dto';
import { EvidenceService } from './evidence.service';
import { TemporalService } from './orchestration/temporal.service';
import { runWorkflowId } from './orchestration/types';
import { validateAgainst } from './output-validator';
import { AgentRegistryService } from './registry.service';

const RUN_COLUMNS = `r.id, r.kind, r.objective, r.status, r.estimated_cost_micros AS "estimatedCostMicros",
  r.actual_cost_micros AS "actualCostMicros", r.result, r.error, r.created_at AS "createdAt", r.started_at AS "startedAt",
  r.completed_at AS "completedAt", r.initiated_by AS "initiatedBy", u.display_name AS "initiatedByName",
  d.key AS "agentKey", d.name AS "agentName"`;
const RUN_FROM = `agent_runs r JOIN users u ON u.id = r.initiated_by
  JOIN agent_versions v ON v.id = r.root_agent_version_id JOIN agent_definitions d ON d.id = v.agent_id`;
const TERMINAL = new Set(['completed', 'completed_with_errors', 'failed', 'cancelled']);

/**
 * Agent runs: creation (idempotent), queries, cancellation. All queries run
 * under the caller's tenant context, so cross-tenant ids are simply not found.
 */
@Injectable()
export class AgentRunsService {
  private readonly logger = new Logger(AgentRunsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly registry: AgentRegistryService,
    private readonly temporal: TemporalService,
    private readonly evidence: EvidenceService,
    private readonly audit: AuditService,
    private readonly config: AppConfigService,
  ) {}

  private ctx(auth: AuthContext) {
    return { userId: auth.userId, tenantId: auth.tenantId };
  }

  async create(auth: AuthContext, dto: CreateAgentRunDto, idempotencyKey: string | null, client: ClientMeta) {
    const agentKey = dto.agentKey ?? 'overseer';
    const created = await this.db.withContext(this.ctx(auth), async (tx) => {
      if (idempotencyKey) {
        const existing = await tx.maybeOne<{ id: string }>('SELECT id FROM agent_runs WHERE idempotency_key = $1', [idempotencyKey]);
        if (existing) return { runId: existing.id, replayed: true };
      }
      // Exposure control: bound how many runs a workspace can have in flight (each can spend real money).
      const limit = this.config.get('AGENT_MAX_ACTIVE_RUNS_PER_TENANT');
      const active = (await tx.one<{ n: number }>("SELECT count(*)::int AS n FROM agent_runs WHERE status NOT IN ('completed', 'completed_with_errors', 'failed', 'cancelled')")).n;
      if (active >= limit) throw new AppError(HttpStatus.TOO_MANY_REQUESTS, 'RATE_LIMITED', `This workspace already has ${active} active agent runs (limit ${limit}); wait for some to finish`);
      const spec = await this.registry.currentSpecByKey(tx, agentKey);
      if (!spec) throw Errors.notFound('Agent');
      if (spec.agentStatus !== 'active') throw new AppError(HttpStatus.CONFLICT, 'CONFLICT', `Agent "${agentKey}" is not operational yet`);
      const missing = spec.requiredPermissions.filter((p) => !auth.permissions.has(p));
      if (missing.length) throw Errors.forbidden(`Running ${spec.agentName} requires: ${missing.join(', ')}`);

      const kind = agentKey === 'overseer' ? 'objective' : 'single_agent';
      const input = kind === 'objective' ? { mode: 'plan', objective: dto.objective } : { objective: dto.objective, ...(dto.context ? { context: dto.context } : {}) };
      const check = validateAgainst(spec.inputSchema, input);
      if (!check.valid) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', `Input rejected by agent schema: ${check.errors.join('; ')}`);

      let run: { id: string };
      try {
        run = await tx.savepoint(() => tx.one<{ id: string }>(
          `INSERT INTO agent_runs (tenant_id, initiated_by, root_agent_version_id, kind, objective, input, idempotency_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [auth.tenantId, auth.userId, spec.versionId, kind, dto.objective, JSON.stringify(input), idempotencyKey],
        ));
      } catch (e) {
        if (PgError.isUniqueViolation(e) && idempotencyKey) {
          const existing = await tx.one<{ id: string }>('SELECT id FROM agent_runs WHERE idempotency_key = $1', [idempotencyKey]);
          return { runId: existing.id, replayed: true };
        }
        throw e;
      }
      await tx.exec(
        `INSERT INTO agent_tasks (tenant_id, run_id, agent_version_id, step_key, purpose, input) VALUES ($1, $2, $3, $4, $5, $6)`,
        [auth.tenantId, run.id, spec.versionId, kind === 'objective' ? 'plan' : 'main', kind === 'objective' ? 'plan' : 'single', JSON.stringify(input)],
      );
      await this.evidence.event(tx, { tenantId: auth.tenantId!, runId: run.id }, 'run.created', { agent: agentKey, kind, initiatedBy: auth.userId }, 'run.created');
      await this.audit.record(tx, {
        action: 'agent_run.created', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'agent_run', targetId: run.id,
        metadata: { agent: agentKey, kind }, client,
      });
      return { runId: run.id, replayed: false };
    });

    if (!created.replayed) {
      try {
        await this.temporal.startRun(auth.tenantId!, created.runId);
      } catch (e) {
        this.logger.error(`Failed to start workflow for run ${created.runId}: ${(e as Error).message}`);
        await this.db.withContext(this.ctx(auth), (tx) => tx.exec(
          "UPDATE agent_runs SET status = 'failed', error = $2, completed_at = now() WHERE id = $1 AND status = 'pending'",
          [created.runId, JSON.stringify({ reason: 'orchestrator_unavailable' })],
        ));
        throw new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'INTERNAL_ERROR', 'The orchestration service is unavailable; please retry with a new idempotency key');
      }
    }
    return { run: await this.get(auth, created.runId), replayed: created.replayed };
  }

  list(auth: AuthContext, opts: { status?: string; limit: number }) {
    return this.db.withContext(this.ctx(auth), (tx) => tx.many(
      `SELECT ${RUN_COLUMNS} FROM ${RUN_FROM} WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.created_at DESC LIMIT $2`,
      [opts.status ?? null, opts.limit],
    ));
  }

  async get(auth: AuthContext, runId: string) {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      const run = await tx.maybeOne(`SELECT ${RUN_COLUMNS} FROM ${RUN_FROM} WHERE r.id = $1`, [runId]);
      if (!run) throw Errors.notFound('Agent run');
      const tasks = await tx.many(
        `SELECT t.id, t.step_key AS "stepKey", t.purpose, t.depends_on AS "dependsOn", t.status, t.status_reason AS "statusReason",
                t.estimated_cost_micros AS "estimatedCostMicros", t.actual_cost_micros AS "actualCostMicros",
                t.created_at AS "createdAt", t.started_at AS "startedAt", t.completed_at AS "completedAt",
                d.key AS "agentKey", d.name AS "agentName", v.version
           FROM agent_tasks t JOIN agent_versions v ON v.id = t.agent_version_id JOIN agent_definitions d ON d.id = v.agent_id
          WHERE t.run_id = $1 ORDER BY t.created_at`,
        [runId],
      );
      const approvals = await tx.many(
        `SELECT id, kind, reason, status, requested_at AS "requestedAt", expires_at AS "expiresAt", resolved_at AS "resolvedAt"
           FROM approval_requests WHERE run_id = $1 ORDER BY requested_at`,
        [runId],
      );
      return { ...run, tasks, approvals };
    });
  }

  async task(auth: AuthContext, taskId: string) {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      const task = await tx.maybeOne(
        `SELECT t.id, t.run_id AS "runId", t.step_key AS "stepKey", t.purpose, t.depends_on AS "dependsOn", t.status,
                t.status_reason AS "statusReason", t.input, t.output, t.estimated_cost_micros AS "estimatedCostMicros",
                t.actual_cost_micros AS "actualCostMicros", t.created_at AS "createdAt", t.started_at AS "startedAt",
                t.completed_at AS "completedAt", d.key AS "agentKey", d.name AS "agentName", v.version
           FROM agent_tasks t JOIN agent_versions v ON v.id = t.agent_version_id JOIN agent_definitions d ON d.id = v.agent_id
          WHERE t.id = $1`,
        [taskId],
      );
      if (!task) throw Errors.notFound('Agent task');
      const attempts = await tx.many(
        `SELECT a.id, a.attempt_number AS "attemptNumber", a.kind, a.runtime, a.runtime_run_id AS "runtimeRunId", a.status,
                a.output_valid AS "outputValid", a.raw_output_sha256 AS "rawOutputSha256", a.error,
                a.started_at AS "startedAt", a.finished_at AS "finishedAt",
                m.provider, m.model, m.input_tokens AS "inputTokens", m.output_tokens AS "outputTokens", m.cost_micros AS "costMicros",
                m.pricing_source AS "pricingSource"
           FROM agent_task_attempts a LEFT JOIN model_usage m ON m.attempt_id = a.id
          WHERE a.task_id = $1 ORDER BY a.attempt_number`,
        [taskId],
      );
      const toolInvocations = await tx.many(
        `SELECT id, attempt_id AS "attemptId", request_index AS "requestIndex", tool_key AS "toolKey", arguments, decision,
                denial_reason AS "denialReason", approval_request_id AS "approvalRequestId", status, result, created_at AS "createdAt"
           FROM agent_tool_invocations WHERE task_id = $1 ORDER BY created_at, request_index`,
        [taskId],
      );
      return { ...task, attempts, toolInvocations };
    });
  }

  workflows(auth: AuthContext, runId?: string, limit = 100) {
    return this.db.withContext(this.ctx(auth), (tx) => tx.many(
      `SELECT w.id, w.run_id AS "runId", w.task_id AS "taskId", w.workflow_type AS "workflowType",
              w.temporal_workflow_id AS "temporalWorkflowId", w.temporal_namespace AS "namespace", w.task_queue AS "taskQueue",
              w.status, w.started_at AS "startedAt", w.closed_at AS "closedAt", r.objective
         FROM workflow_instances w JOIN agent_runs r ON r.id = w.run_id
        WHERE ($1::uuid IS NULL OR w.run_id = $1) ORDER BY w.started_at DESC LIMIT $2`,
      [runId ?? null, limit],
    ));
  }

  /** Live Temporal state for a run's workflow, if the caller can see the run. */
  async liveStatus(auth: AuthContext, runId: string) {
    await this.get(auth, runId); // tenant check (404 otherwise)
    return this.temporal.describe(runWorkflowId(runId));
  }

  events(auth: AuthContext, runId: string) {
    return this.db.withContext(this.ctx(auth), (tx) => tx.many(
      `SELECT id::text, seq::int, task_id AS "taskId", event_type AS "eventType", payload, created_at AS "createdAt",
              encode(hash, 'hex') AS hash
         FROM workflow_events WHERE run_id = $1 ORDER BY seq`,
      [runId],
    ));
  }

  logs(auth: AuthContext, opts: { runId?: string; level?: string; limit: number }) {
    return this.db.withContext(this.ctx(auth), (tx) => tx.many(
      `SELECT l.id::text, l.seq::int, l.run_id AS "runId", l.task_id AS "taskId", l.attempt_id AS "attemptId", l.level, l.message,
              l.data, l.created_at AS "createdAt"
         FROM agent_execution_logs l
        WHERE ($1::uuid IS NULL OR l.run_id = $1) AND ($2::text IS NULL OR l.level = $2)
        ORDER BY l.created_at DESC, l.id DESC LIMIT $3`,
      [opts.runId ?? null, opts.level ?? null, opts.limit],
    ));
  }

  verifyEvidence(auth: AuthContext, runId: string) {
    return this.db.withContext(this.ctx(auth), async (tx: Tx) => {
      if (!(await tx.maybeOne('SELECT 1 FROM agent_runs WHERE id = $1', [runId]))) throw Errors.notFound('Agent run');
      const rows = await tx.many<{ table_name: string; rows_checked: string; valid: boolean; first_invalid_seq: string | null }>(
        'SELECT * FROM verify_run_evidence($1)', [runId],
      );
      return {
        valid: rows.every((r) => r.valid),
        chains: rows.map((r) => ({ table: r.table_name, rowsChecked: Number(r.rows_checked), valid: r.valid, firstInvalidSeq: r.first_invalid_seq ? Number(r.first_invalid_seq) : null })),
      };
    });
  }

  /** Initiator may cancel their own run; agents:manage may cancel any run in the tenant. */
  async cancel(auth: AuthContext, runId: string, client: ClientMeta) {
    const run = await this.db.withContext(this.ctx(auth), async (tx) => {
      const r = await tx.maybeOne<{ status: string; initiated_by: string }>('SELECT status, initiated_by FROM agent_runs WHERE id = $1', [runId]);
      if (!r) throw Errors.notFound('Agent run');
      if (r.initiated_by !== auth.userId && !auth.permissions.has('agents:manage')) throw Errors.forbidden('You can only cancel runs you started');
      if (TERMINAL.has(r.status)) throw Errors.conflict(`Run is already ${r.status}`);
      await this.evidence.event(tx, { tenantId: auth.tenantId!, runId }, 'run.cancel_requested', { by: auth.userId }, `run.cancel_requested:${auth.userId}`);
      await this.audit.record(tx, { action: 'agent_run.cancel_requested', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'agent_run', targetId: runId, client });
      return r;
    });
    const found = await this.temporal.cancelRun(runId);
    if (!found) {
      // Workflow never started (e.g. orchestrator outage): close the run directly.
      await this.db.withContext(this.ctx(auth), (tx) => tx.exec(
        "UPDATE agent_runs SET status = 'cancelled', completed_at = now() WHERE id = $1 AND status = $2", [runId, run.status],
      ));
    }
    return { status: 'cancelling' };
  }
}
