import { Injectable } from '@nestjs/common';
import { Errors } from '../../common/errors';
import type { AuthContext } from '../../common/request-context';
import { DatabaseService, Tx } from '../../database/database.service';
import { BudgetService } from '../agents/budget.service';

/** An estimate counts as spend only when the provider reported no actual charge for the same attempt and category. */
const NO_ACTUAL_FOR_SAME_ATTEMPT = `NOT EXISTS (SELECT 1 FROM provider_usage_records a WHERE a.attempt_id IS NOT DISTINCT FROM p.attempt_id AND a.request_id IS NOT DISTINCT FROM p.request_id AND a.cost_category = p.cost_category AND NOT a.is_estimate)`;

const n = (v: unknown): number => Number(v ?? 0);

/**
 * Where the money goes. Every figure is a function of recorded rows, and the three kinds of number are never blended:
 *  - provider-REPORTED charges (the provider said so),
 *  - SONIC ESTIMATES that count as spend because nothing was reported,
 *  - model-reasoning (LLM) cost from the agent runs that served the job.
 * Local audio processing has no charge. Overruns (spend above a reservation) are listed, never netted away.
 */
@Injectable()
export class ProductionCostsService {
  constructor(private readonly db: DatabaseService, private readonly budget: BudgetService) {}

  private ctx(a: AuthContext) {
    return { userId: a.userId, tenantId: a.tenantId };
  }

  private async jobBreakdown(tx: Tx, jobId: string) {
    const byCategory = await tx.many<{ category: string; reported: string | null; estimated: string | null }>(
      `SELECT p.cost_category AS category,
              sum(p.amount_micros) FILTER (WHERE NOT p.is_estimate) AS reported,
              sum(p.amount_micros) FILTER (WHERE p.is_estimate AND ${NO_ACTUAL_FOR_SAME_ATTEMPT}) AS estimated
         FROM provider_usage_records p WHERE p.job_id = $1 AND p.cost_category <> 'reasoning' GROUP BY 1 ORDER BY 1`, [jobId]);
    const llm = await tx.one<{ cost: string | null; runs: string }>(
      `SELECT sum(u.cost_micros) AS cost, count(DISTINCT r.id)::text AS runs FROM agent_runs r LEFT JOIN model_usage u ON u.run_id = r.id WHERE r.idempotency_key LIKE 'prod:' || $1 || ':%'`, [jobId]);
    const res = await tx.one<{ reserved: string | null; settled: string | null; overrun: string | null; active: string | null }>(
      `SELECT sum(amount_micros) AS reserved, sum(actual_micros) FILTER (WHERE status IN ('settled','released')) AS settled,
              sum(GREATEST(actual_micros - amount_micros, 0)) FILTER (WHERE status = 'settled') AS overrun, sum(amount_micros) FILTER (WHERE status = 'active') AS active
         FROM budget_reservations WHERE production_job_id = $1`, [jobId]);
    return { byCategory, llm, res };
  }

  async forJob(a: AuthContext, jobId: string) {
    return this.db.withContext(this.ctx(a), async (tx) => {
      const job = await tx.maybeOne<{ id: string; title: string; status: string; max_exposure_micros: string; current_plan_id: string | null }>('SELECT id, title, status, max_exposure_micros, current_plan_id FROM production_jobs WHERE id = $1', [jobId]);
      if (!job) throw Errors.notFound('Production job');
      const plan = job.current_plan_id ? await tx.maybeOne<{ estimated: string; max: string; exposure_class: string; simulated: boolean; provider_key: string }>(
        'SELECT estimated_cost_micros AS estimated, max_exposure_micros AS max, exposure_class, simulated, provider_key FROM production_plans WHERE id = $1', [job.current_plan_id]) : null;
      const b = await this.jobBreakdown(tx, jobId);
      const reported = b.byCategory.reduce((x, c) => x + n(c.reported), 0);
      const estimated = b.byCategory.reduce((x, c) => x + n(c.estimated), 0);
      const reasoning = n(b.llm.cost);
      return {
        jobId, title: job.title, status: job.status,
        exposure: { jobLimitMicros: n(job.max_exposure_micros), planEstimatedMicros: plan ? n(plan.estimated) : null, planMaximumMicros: plan ? n(plan.max) : null, exposureClass: plan?.exposure_class ?? null, simulated: plan?.simulated ?? null, provider: plan?.provider_key ?? null },
        provider: { byCategory: b.byCategory.map((c) => ({ category: c.category, reportedMicros: n(c.reported), estimatedMicros: n(c.estimated) })), reportedMicros: reported, countedEstimateMicros: estimated, totalMicros: reported + estimated },
        reasoning: { agentRuns: n(b.llm.runs), costMicros: reasoning },
        processing: { costMicros: 0, note: 'Audio processing runs locally with ffmpeg and has no charge.' },
        reservations: { reservedMicros: n(b.res.reserved), activeMicros: n(b.res.active), settledMicros: n(b.res.settled), overrunMicros: n(b.res.overrun) },
        totalMicros: reported + estimated + reasoning,
        notes: [
          ...(estimated > 0 ? ['Some provider costs are SONIC estimates (the provider reported no charge) and are counted as spend.'] : []),
          ...(n(b.res.overrun) > 0 ? ['Spend exceeded a reservation. The overrun is recorded and counts against the monthly budget.'] : []),
          ...(plan?.simulated ? ['The provider is simulated: its costs are simulated figures, not real charges.'] : []),
        ],
      };
    });
  }

  async forTenant(a: AuthContext) {
    return this.db.withContext(this.ctx(a), async (tx) => {
      const status = await this.budget.status(tx, a.tenantId!);
      const byProvider = await tx.many<{ provider: string; category: string; reported: string | null; estimated: string | null }>(
        `SELECT p.provider_key AS provider, p.cost_category AS category,
                sum(p.amount_micros) FILTER (WHERE NOT p.is_estimate) AS reported,
                sum(p.amount_micros) FILTER (WHERE p.is_estimate AND ${NO_ACTUAL_FOR_SAME_ATTEMPT}) AS estimated
           FROM provider_usage_records p WHERE p.recorded_at >= date_trunc('month', now()) AND p.cost_category <> 'reasoning' GROUP BY 1, 2 ORDER BY 1, 2`);
      const jobs = await tx.many<Record<string, string | number | boolean | null>>(
        `SELECT j.id, j.title, j.status, j.max_exposure_micros AS "jobLimitMicros", pl.max_exposure_micros AS "planMaximumMicros", pl.estimated_cost_micros AS "planEstimatedMicros", pl.exposure_class AS "exposureClass", pl.simulated,
                COALESCE((SELECT sum(p.amount_micros) FROM provider_usage_records p WHERE p.job_id = j.id AND p.cost_category <> 'reasoning' AND (NOT p.is_estimate OR ${NO_ACTUAL_FOR_SAME_ATTEMPT})), 0) AS "providerMicros",
                COALESCE((SELECT sum(u.cost_micros) FROM agent_runs r JOIN model_usage u ON u.run_id = r.id WHERE r.idempotency_key LIKE 'prod:' || j.id || ':%'), 0) AS "reasoningMicros",
                COALESCE((SELECT sum(b.amount_micros) FROM budget_reservations b WHERE b.production_job_id = j.id AND b.status = 'active'), 0) AS "reservedMicros"
           FROM production_jobs j LEFT JOIN production_plans pl ON pl.id = j.current_plan_id ORDER BY j.created_at DESC LIMIT 50`);
      const overruns = await tx.many(
        `SELECT b.production_job_id AS "jobId", j.title, b.generation_request_id AS "requestId", b.amount_micros AS "reservedMicros", b.actual_micros AS "actualMicros", (b.actual_micros - b.amount_micros) AS "overrunMicros", b.settled_at AS "settledAt"
           FROM budget_reservations b JOIN production_jobs j ON j.id = b.production_job_id WHERE b.status = 'settled' AND b.actual_micros > b.amount_micros AND b.period_start = date_trunc('month', now())::date ORDER BY b.settled_at DESC LIMIT 50`);
      const unbounded = await tx.one<{ n: number }>("SELECT count(*)::int AS n FROM production_plans p JOIN production_jobs j ON j.current_plan_id = p.id WHERE p.exposure_class = 'unbounded_by_provider' AND j.status NOT IN ('completed','failed','cancelled')");
      const providerTotal = byProvider.reduce((x, r) => x + n(r.reported) + n(r.estimated), 0);
      return {
        month: status.periodStart,
        budget: { monthlyLimitMicros: status.policy.monthlyLimitMicros, spentMicros: status.spentMicros, reservedMicros: status.reservedMicros, availableMicros: status.availableMicros, overrunMicros: status.overrunMicros },
        providerSpend: { totalMicros: providerTotal, byProvider: byProvider.map((r) => ({ provider: r.provider, category: r.category, reportedMicros: n(r.reported), countedEstimateMicros: n(r.estimated) })) },
        activeUnboundedPlans: unbounded.n,
        jobs: jobs.map((j) => ({ ...j, jobLimitMicros: n(j.jobLimitMicros), planMaximumMicros: j.planMaximumMicros === null ? null : n(j.planMaximumMicros), planEstimatedMicros: j.planEstimatedMicros === null ? null : n(j.planEstimatedMicros), providerMicros: n(j.providerMicros), reasoningMicros: n(j.reasoningMicros), reservedMicros: n(j.reservedMicros) })),
        overruns,
      };
    });
  }
}
