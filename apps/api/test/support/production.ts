import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';

/**
 * Fixture rows for production tests. They are written as the database owner with triggers disabled for the
 * transaction (session_replication_role = replica) ON PURPOSE: guards (state machine, approvals, exposure,
 * consent) are tested in production-schema.int-spec.ts; these helpers only build the situation a test needs.
 */
export function productionFixtures(owner: Pool) {
  const withReplica = async <T>(fn: (q: (sql: string, p?: unknown[]) => Promise<Record<string, any>[]>) => Promise<T>): Promise<T> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const cn = await owner.connect();
    try {
      await cn.query('BEGIN');
      await cn.query("SET LOCAL session_replication_role = 'replica'");
      const out = await fn(async (sql, p = []) => (await cn.query(sql, p)).rows);
      await cn.query('COMMIT');
      return out;
    } catch (e) { await cn.query('ROLLBACK'); throw e; } finally { cn.release(); }
  };

  const job = (tenantId: string, createdBy: string, over: { title?: string; objective?: string; maxExposureMicros?: number; status?: string; runSeq?: number } = {}) =>
    withReplica(async (q) => (await q("INSERT INTO production_jobs (tenant_id, title, objective, max_exposure_micros, status, run_seq, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
      [tenantId, over.title ?? 'Golden Hour', over.objective ?? 'Create an Afro-fusion single', over.maxExposureMicros ?? 1_000_000, over.status ?? 'draft', over.runSeq ?? 0, createdBy]))[0].id as string);

  const brief = (tenantId: string, jobId: string, createdBy: string, content: object = { concept: 'x' }) =>
    withReplica(async (q) => (await q("INSERT INTO production_briefs (tenant_id, job_id, version, source, content, created_by) VALUES ($1, $2, COALESCE((SELECT max(version) FROM production_briefs WHERE job_id = $2), 0) + 1, 'human', $3, $4) RETURNING id", [tenantId, jobId, JSON.stringify(content), createdBy]))[0].id as string);

  /** A plan; sets it as the job's current plan and (optionally) the job status. */
  const plan = (tenantId: string, jobId: string, createdBy: string, over: { exposure?: 'bounded' | 'unbounded_by_provider'; est?: number; max?: number; simulated?: boolean; provider?: string; setStatus?: string; limits?: object } = {}) =>
    withReplica(async (q) => {
      const b = (await q('SELECT id FROM production_briefs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [jobId]))[0]?.id
        ?? (await q("INSERT INTO production_briefs (tenant_id, job_id, version, source, content, created_by) VALUES ($1, $2, 1, 'human', '{}', $3) RETURNING id", [tenantId, jobId, createdBy]))[0].id;
      const exposure = over.exposure ?? 'bounded';
      const id = (await q(
        `INSERT INTO production_plans (tenant_id, job_id, version, brief_id, steps, provider_key, model_key, simulated, estimated_cost_micros, max_exposure_micros, exposure_class, provider_limits, author_kind, created_by)
         VALUES ($1, $2, COALESCE((SELECT max(version) FROM production_plans WHERE job_id = $2), 0) + 1, $3, '[]', $4, 'sim-1', $5, $6, $7, $8, $9, 'human', $10) RETURNING id`,
        [tenantId, jobId, b, over.provider ?? 'simulated', over.simulated ?? true, over.est ?? 100_000, over.max ?? 300_000, exposure, JSON.stringify(over.limits ?? (exposure === 'bounded' ? { max_seconds: 60 } : {})), createdBy]))[0].id as string;
      await q('UPDATE production_jobs SET current_plan_id = $2, status = COALESCE($3, status) WHERE id = $1', [jobId, id, over.setStatus ?? null]);
      return id;
    });

  const spec = (tenantId: string, jobId: string, createdBy: string) =>
    withReplica(async (q) => (await q("INSERT INTO composition_specs (tenant_id, job_id, version, spec, author_kind, created_by) VALUES ($1, $2, COALESCE((SELECT max(version) FROM composition_specs WHERE job_id = $2), 0) + 1, '{}', 'human', $3) RETURNING id", [tenantId, jobId, createdBy]))[0].id as string);

  const request = (tenantId: string, jobId: string, planId: string, specId: string, over: { est?: number; simulated?: boolean; status?: string; commercial?: string } = {}) =>
    withReplica(async (q) => (await q(
      `INSERT INTO generation_requests (tenant_id, job_id, plan_id, composition_spec_id, provider_key, model_key, simulated, kind, prompt_text, estimated_cost_micros, status, commercial_use_declared, idempotency_key)
       VALUES ($1, $2, $3, $4, 'simulated', 'sim-1', $5, 'full_song', 'an uplifting track', $6, $7, $8, $9) RETURNING id`,
      [tenantId, jobId, planId, specId, over.simulated ?? true, over.est ?? 100_000, over.status ?? 'pending', over.commercial ?? 'unknown', `k-${randomBytes(6).toString('hex')}`]))[0].id as string);

  const attempt = (tenantId: string, requestId: string, over: { status?: string } = {}) =>
    withReplica(async (q) => (await q(
      "INSERT INTO generation_attempts (tenant_id, request_id, attempt_number, provider_key, status, finished_at, error_class) VALUES ($1, $2, COALESCE((SELECT max(attempt_number) FROM generation_attempts WHERE request_id = $2), 0) + 1, 'simulated', $3, CASE WHEN $3 IN ('succeeded','failed') THEN now() END, CASE WHEN $3 = 'failed' THEN 'retryable' END) RETURNING id",
      [tenantId, requestId, over.status ?? 'submitting']))[0].id as string);

  const usage = (tenantId: string, jobId: string, requestId: string, attemptId: string | null, over: { category?: string; amount: number; estimate: boolean; by?: string }) =>
    withReplica(async (q) => (await q(
      "INSERT INTO provider_usage_records (tenant_id, job_id, request_id, attempt_id, provider_key, model_key, cost_category, is_estimate, amount_micros, reported_by) VALUES ($1,$2,$3,$4,'simulated','sim-1',$5,$6,$7,$8) RETURNING id",
      [tenantId, jobId, requestId, attemptId, over.category ?? 'generation', over.estimate, over.amount, over.by ?? (over.estimate ? 'sonic_estimate' : 'provider')]))[0].id as string);

  return { withReplica, job, brief, plan, spec, request, attempt, usage };
}
