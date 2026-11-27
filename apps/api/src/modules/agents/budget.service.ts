import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service';
import type { Tx } from '../../database/database.service';

export const USD = 1_000_000; // micro-dollars per dollar

export interface BudgetPolicy {
  id: string;
  monthlyLimitMicros: number;
  perRunLimitMicros: number;
  approvalThresholdMicros: number;
  currency: 'USD';
  updatedAt: Date;
}

export interface BudgetStatus {
  policy: BudgetPolicy;
  periodStart: string;
  spentMicros: number;
  reservedMicros: number;
  availableMicros: number;
  /** Spend above reservations this month: Hermes cannot cap tokens per request, so a call can exceed its reservation. */
  overrunMicros: number;
}

export class BudgetExceededError extends Error {
  constructor(readonly scope: 'monthly' | 'per_run', readonly requestedMicros: number, readonly availableMicros: number) {
    super(`${scope === 'monthly' ? 'Monthly' : 'Per-run'} agent budget exceeded: requested ${requestedMicros}µ$, available ${availableMicros}µ$`);
    this.name = 'BudgetExceededError';
  }
}

/**
 * Provider spend this month. For each (attempt, category) the provider-reported charge counts when there is one;
 * otherwise the SONIC estimate counts. An unreported charge is never treated as free. 'reasoning' is excluded
 * because LLM cost is already in model_usage.
 */
export const PROVIDER_SPEND_SQL = `
  SELECT sum(p.amount_micros) FROM provider_usage_records p
   WHERE p.recorded_at >= date_trunc('month', now()) AND p.cost_category <> 'reasoning'
     AND (NOT p.is_estimate OR NOT EXISTS (
            SELECT 1 FROM provider_usage_records a
             WHERE a.attempt_id IS NOT DISTINCT FROM p.attempt_id AND a.request_id IS NOT DISTINCT FROM p.request_id
               AND a.cost_category = p.cost_category AND NOT a.is_estimate))`;

interface PolicyRow { id: string; monthly_limit_micros: string; per_run_limit_micros: string; approval_threshold_micros: string; currency: 'USD'; updated_at: Date }
const toPolicy = (r: PolicyRow): BudgetPolicy => ({
  id: r.id, monthlyLimitMicros: Number(r.monthly_limit_micros), perRunLimitMicros: Number(r.per_run_limit_micros),
  approvalThresholdMicros: Number(r.approval_threshold_micros), currency: r.currency, updatedAt: r.updated_at,
});

/**
 * Budget enforcement with reservations.
 *
 * Before a task calls the runtime, its maximum cost (the agent version's
 * max_task_budget) is RESERVED under a row lock on the tenant's policy, so
 * concurrent tasks cannot jointly overspend. After the task, the reservation
 * is SETTLED at actual usage cost and the difference returns to the pool.
 *
 *   available = monthly_limit − (settled usage this month) − (active reservations)
 */
@Injectable()
export class BudgetService {
  constructor(private readonly config: AppConfigService) {}

  private defaults() {
    return {
      monthly: Math.round(this.config.get('AGENT_DEFAULT_MONTHLY_BUDGET_USD') * USD),
      perRun: Math.round(this.config.get('AGENT_DEFAULT_PER_RUN_BUDGET_USD') * USD),
      threshold: Math.round(this.config.get('AGENT_DEFAULT_APPROVAL_THRESHOLD_USD') * USD),
    };
  }

  /** Returns the tenant's policy, creating the configured default on first use. */
  async ensurePolicy(tx: Tx, tenantId: string, lock = false): Promise<BudgetPolicy> {
    const d = this.defaults();
    await tx.exec(
      `INSERT INTO budget_policies (tenant_id, monthly_limit_micros, per_run_limit_micros, approval_threshold_micros)
       VALUES ($1, $2, LEAST($3::bigint, $2::bigint), $4) ON CONFLICT (tenant_id) DO NOTHING`,
      [tenantId, d.monthly, d.perRun, d.threshold],
    );
    return toPolicy(await tx.one<PolicyRow>(
      `SELECT id, monthly_limit_micros, per_run_limit_micros, approval_threshold_micros, currency, updated_at
         FROM budget_policies WHERE tenant_id = $1 ${lock ? 'FOR UPDATE' : ''}`,
      [tenantId],
    ));
  }

  async status(tx: Tx, tenantId: string): Promise<BudgetStatus> {
    const policy = await this.ensurePolicy(tx, tenantId);
    const { spent, reserved, period } = await this.periodTotals(tx);
    const overrun = Number((await tx.one<{ o: string }>(
      `SELECT COALESCE(sum(GREATEST(actual_micros - amount_micros, 0)), 0) AS o FROM budget_reservations
        WHERE status = 'settled' AND period_start = date_trunc('month', now())::date`)).o);
    return {
      policy, periodStart: period, spentMicros: spent, reservedMicros: reserved, overrunMicros: overrun,
      availableMicros: Math.max(0, policy.monthlyLimitMicros - spent - reserved),
    };
  }

  private async periodTotals(tx: Tx): Promise<{ spent: number; reserved: number; period: string }> {
    const r = await tx.one<{ spent: string; reserved: string; period: string }>(
      `SELECT COALESCE((SELECT sum(cost_micros) FROM model_usage WHERE created_at >= date_trunc('month', now())), 0)
              + COALESCE((${PROVIDER_SPEND_SQL}), 0) AS spent,
              COALESCE((SELECT sum(amount_micros) FROM budget_reservations
                         WHERE status = 'active' AND period_start = date_trunc('month', now())::date), 0) AS reserved,
              to_char(date_trunc('month', now()), 'YYYY-MM-DD') AS period`,
    );
    return { spent: Number(r.spent), reserved: Number(r.reserved), period: r.period };
  }

  /**
   * Reserves `amountMicros` for a task. Idempotent per task (safe under
   * activity retries). Throws BudgetExceededError when limits would be breached.
   */
  async reserve(tx: Tx, p: { tenantId: string; runId: string; taskId: string; amountMicros: number }): Promise<{ policy: BudgetPolicy; reservationId: string }> {
    // Row lock serialises reservations per tenant.
    const policy = await this.ensurePolicy(tx, p.tenantId, true);
    const existing = await tx.maybeOne<{ id: string }>('SELECT id FROM budget_reservations WHERE task_id = $1', [p.taskId]);
    if (existing) return { policy, reservationId: existing.id };

    const { spent, reserved } = await this.periodTotals(tx);
    const monthlyAvailable = policy.monthlyLimitMicros - spent - reserved;
    if (p.amountMicros > monthlyAvailable) throw new BudgetExceededError('monthly', p.amountMicros, Math.max(0, monthlyAvailable));

    const run = await tx.one<{ committed: string }>(
      `SELECT COALESCE(sum(CASE WHEN status = 'active' THEN amount_micros ELSE COALESCE(actual_micros, 0) END), 0) AS committed
         FROM budget_reservations WHERE run_id = $1`,
      [p.runId],
    );
    const runAvailable = policy.perRunLimitMicros - Number(run.committed);
    if (p.amountMicros > runAvailable) throw new BudgetExceededError('per_run', p.amountMicros, Math.max(0, runAvailable));

    const row = await tx.one<{ id: string }>(
      `INSERT INTO budget_reservations (tenant_id, run_id, task_id, amount_micros, period_start)
       VALUES ($1, $2, $3, $4, date_trunc('month', now())::date) RETURNING id`,
      [p.tenantId, p.runId, p.taskId, p.amountMicros],
    );
    return { policy, reservationId: row.id };
  }

  /** Settles the task's reservation at its actual metered cost. Idempotent. */
  async settle(tx: Tx, taskId: string): Promise<{ actualMicros: number; reservedMicros: number } | null> {
    const actual = Number((await tx.one<{ c: string }>('SELECT COALESCE(sum(cost_micros), 0) AS c FROM model_usage WHERE task_id = $1', [taskId])).c);
    const reserved = Number((await tx.maybeOne<{ a: string }>('SELECT amount_micros AS a FROM budget_reservations WHERE task_id = $1', [taskId]))?.a ?? 0);
    const n = await tx.exec(
      `UPDATE budget_reservations SET status = CASE WHEN $2::bigint = 0 THEN 'released' ELSE 'settled' END,
              actual_micros = $2, settled_at = now()
        WHERE task_id = $1 AND status = 'active'`,
      [taskId, actual],
    );
    return n > 0 ? { actualMicros: actual, reservedMicros: reserved } : null;
  }

  // ------------------------------------------------- provider (production) spend ---
  /**
   * Reserves a generation request's estimated cost BEFORE the provider is called. Idempotent per request. Locks the
   * tenant's policy row so concurrent requests cannot jointly overspend the monthly limit.
   * (The per-job limit is the plan's maximum exposure, enforced by the database when the request is stored.)
   */
  async reserveProvider(tx: Tx, p: { tenantId: string; jobId: string; requestId: string; amountMicros: number }): Promise<{ reservationId: string; alreadyReserved: boolean }> {
    const policy = await this.ensurePolicy(tx, p.tenantId, true);
    const existing = await tx.maybeOne<{ id: string }>('SELECT id FROM budget_reservations WHERE generation_request_id = $1', [p.requestId]);
    if (existing) return { reservationId: existing.id, alreadyReserved: true };
    if (!(p.amountMicros > 0)) {
      // A zero-cost request (for example a free tier) still gets a record, so the ledger is complete; nothing to check.
      p = { ...p, amountMicros: 1 };
    }
    const { spent, reserved } = await this.periodTotals(tx);
    const available = policy.monthlyLimitMicros - spent - reserved;
    if (p.amountMicros > available) throw new BudgetExceededError('monthly', p.amountMicros, Math.max(0, available));
    const row = await tx.one<{ id: string }>(
      `INSERT INTO budget_reservations (tenant_id, production_job_id, generation_request_id, amount_micros, period_start)
       VALUES ($1, $2, $3, $4, date_trunc('month', now())::date) RETURNING id`,
      [p.tenantId, p.jobId, p.requestId, p.amountMicros]);
    return { reservationId: row.id, alreadyReserved: false };
  }

  /**
   * Settles a request's reservation at the effective cost recorded so far (provider-reported charge, else SONIC
   * estimate). Idempotent. `overrunMicros` is spend above what was reserved: it is returned so the caller can record
   * it. It is never hidden, and it already counts against the monthly limit.
   */
  async settleProvider(tx: Tx, requestId: string): Promise<{ reservedMicros: number; actualMicros: number; overrunMicros: number } | null> {
    const row = await tx.maybeOne<{ amount_micros: string; status: string }>('SELECT amount_micros, status FROM budget_reservations WHERE generation_request_id = $1 FOR UPDATE', [requestId]);
    if (!row || row.status !== 'active') return null;
    const actual = Number((await tx.one<{ c: string }>(
      `SELECT COALESCE(sum(p.amount_micros), 0) AS c FROM provider_usage_records p
        WHERE p.request_id = $1 AND p.cost_category <> 'reasoning'
          AND (NOT p.is_estimate OR NOT EXISTS (SELECT 1 FROM provider_usage_records a WHERE a.attempt_id IS NOT DISTINCT FROM p.attempt_id AND a.request_id = p.request_id AND a.cost_category = p.cost_category AND NOT a.is_estimate))`,
      [requestId])).c);
    await tx.exec(
      `UPDATE budget_reservations SET status = CASE WHEN $2::bigint = 0 THEN 'released' ELSE 'settled' END, actual_micros = $2, settled_at = now()
        WHERE generation_request_id = $1 AND status = 'active'`, [requestId, actual]);
    const reserved = Number(row.amount_micros);
    return { reservedMicros: reserved, actualMicros: actual, overrunMicros: Math.max(0, actual - reserved) };
  }

  async updatePolicy(tx: Tx, tenantId: string, userId: string, p: { monthlyLimitMicros: number; perRunLimitMicros: number; approvalThresholdMicros: number }): Promise<BudgetPolicy> {
    await this.ensurePolicy(tx, tenantId);
    await tx.exec(
      `UPDATE budget_policies SET monthly_limit_micros = $2, per_run_limit_micros = $3, approval_threshold_micros = $4, updated_by = $5
        WHERE tenant_id = $1`,
      [tenantId, p.monthlyLimitMicros, p.perRunLimitMicros, p.approvalThresholdMicros, userId],
    );
    return this.ensurePolicy(tx, tenantId);
  }
}
