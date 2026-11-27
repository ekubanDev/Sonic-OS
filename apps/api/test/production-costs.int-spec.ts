/** Module 04 / Stage 5: where the money goes. Reported charges, counted estimates and reasoning cost stay apart; overruns are never hidden. */
import { Pool } from 'pg';
import { bearer, createTestApp, inviteMember, Session, signUp, TestApp } from './support/app';
import { ownerPool } from './support/db';
import { productionFixtures } from './support/production';

describe('Production costs (integration)', () => {
  let t: TestApp;
  let owner: Pool;
  let fx: ReturnType<typeof productionFixtures>;
  let me: Session; let mgr: Session; let creator: Session; let viewer: Session; let rival: Session;
  let tenantId: string; let userId: string;

  const get = (s: Session, path: string) => t.http.get(`/api/v1${path}`).set(...bearer(s));
  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
    fx = productionFixtures(owner);
    me = await signUp(t, 'pcowner', 'Costs Label');
    mgr = await inviteMember(t, me, 'manager', 'pcmgr');
    creator = await inviteMember(t, me, 'creator', 'pccreator');
    viewer = await inviteMember(t, me, 'viewer', 'pcviewer');
    rival = await signUp(t, 'pcrival', 'Rival Costs');
    const m = (await get(me, '/auth/me').expect(200)).body;
    tenantId = m.tenant.id; userId = m.user.id;
  }, 60_000);
  afterAll(async () => { await t.close(); await owner.end(); });

  async function jobWithRequest(over: { maxExposure?: number; exposure?: 'bounded' | 'unbounded_by_provider'; est?: number; max?: number } = {}) {
    const j = await fx.job(tenantId, userId, { maxExposureMicros: over.maxExposure ?? 1_000_000 });
    const p = await fx.plan(tenantId, j, userId, { est: over.est ?? 100_000, max: over.max ?? 400_000, exposure: over.exposure });
    const r = await fx.request(tenantId, j, p, await fx.spec(tenantId, j, userId), { est: 200_000 });
    return { j, r };
  }

  it('money figures need production_costs:read; another workspace sees nothing', async () => {
    const { j } = await jobWithRequest();
    for (const s of [creator, viewer]) { await get(s, '/production/costs').expect(403); await get(s, `/production/jobs/${j}/costs`).expect(403); }
    await get(mgr, '/production/costs').expect(200);
    await get(me, `/production/jobs/${j}/costs`).expect(200);
    await get(rival, `/production/jobs/${j}/costs`).expect(404);
    expect((await get(rival, '/production/costs').expect(200)).body.jobs.some((x: { id: string }) => x.id === j)).toBe(false);
  });

  it('an estimate counts only when the provider reported nothing; reported charges replace it; categories stay separate', async () => {
    const { j, r } = await jobWithRequest();
    const a1 = await fx.attempt(tenantId, r, { status: 'succeeded' });
    await fx.usage(tenantId, j, r, a1, { category: 'generation', amount: 100_000, estimate: true });
    await fx.usage(tenantId, j, r, a1, { category: 'generation', amount: 70_000, estimate: false });         // the provider reported less: this replaces the estimate
    const a2 = await fx.attempt(tenantId, r, { status: 'failed' });
    await fx.usage(tenantId, j, r, a2, { category: 'failed_attempt', amount: 40_000, estimate: true });       // nothing reported: the estimate counts
    const a3 = await fx.attempt(tenantId, r, { status: 'succeeded' });
    await fx.usage(tenantId, j, r, a3, { category: 'retry', amount: 55_000, estimate: false });
    await fx.usage(tenantId, j, r, a3, { category: 'reasoning', amount: 999_999, estimate: false });          // LLM cost lives in model_usage: never counted here
    const c = (await get(me, `/production/jobs/${j}/costs`).expect(200)).body;
    expect(c.provider.byCategory).toEqual([
      { category: 'failed_attempt', reportedMicros: 0, estimatedMicros: 40_000 },
      { category: 'generation', reportedMicros: 70_000, estimatedMicros: 0 },
      { category: 'retry', reportedMicros: 55_000, estimatedMicros: 0 },
    ]);
    expect(c.provider).toMatchObject({ reportedMicros: 125_000, countedEstimateMicros: 40_000, totalMicros: 165_000 });
    expect(c.totalMicros).toBe(165_000 + c.reasoning.costMicros);
    expect(c.notes.join(' ')).toMatch(/SONIC estimates/);
    expect(c.processing).toMatchObject({ costMicros: 0 });
  });

  it('shows the exposure the approver accepted, and flags active plans whose provider cannot cap spend', async () => {
    const a = await jobWithRequest({ maxExposure: 750_000, est: 120_000, max: 480_000, exposure: 'unbounded_by_provider' });
    const c = (await get(me, `/production/jobs/${a.j}/costs`).expect(200)).body;
    expect(c.exposure).toMatchObject({ jobLimitMicros: 750_000, planEstimatedMicros: 120_000, planMaximumMicros: 480_000, exposureClass: 'unbounded_by_provider', simulated: true });
    const t1 = (await get(me, '/production/costs').expect(200)).body;
    expect(t1.activeUnboundedPlans).toBeGreaterThanOrEqual(1);
    expect(t1.jobs.find((x: { id: string }) => x.id === a.j)).toMatchObject({ jobLimitMicros: 750_000, planMaximumMicros: 480_000, exposureClass: 'unbounded_by_provider' });
  });

  it('lists overruns (spend above a reservation) per job and request, and never nets them against savings', async () => {
    const { j, r } = await jobWithRequest();
    await q("INSERT INTO budget_reservations (tenant_id, production_job_id, generation_request_id, amount_micros, actual_micros, status, period_start, settled_at) VALUES ($1,$2,$3,100000,160000,'settled',date_trunc('month', now())::date, now())", [tenantId, j, r]);
    const { j: j2, r: r2 } = await jobWithRequest();
    await q("INSERT INTO budget_reservations (tenant_id, production_job_id, generation_request_id, amount_micros, actual_micros, status, period_start, settled_at) VALUES ($1,$2,$3,500000,10000,'settled',date_trunc('month', now())::date, now())", [tenantId, j2, r2]);
    const tenant = (await get(me, '/production/costs').expect(200)).body;
    expect(tenant.overruns.find((o: { jobId: string }) => o.jobId === j)).toMatchObject({ reservedMicros: '100000', actualMicros: '160000', overrunMicros: '60000' });
    expect(tenant.overruns.some((o: { jobId: string }) => o.jobId === j2)).toBe(false);            // an under-spend is not an overrun, and does not cancel one out
    const c = (await get(me, `/production/jobs/${j}/costs`).expect(200)).body;
    expect(c.reservations.overrunMicros).toBe(60_000);
    expect(c.notes.join(' ')).toMatch(/exceeded a reservation/);
  });

  it('the tenant view covers THIS month only and reconciles with the budget', async () => {
    const { j, r } = await jobWithRequest();
    const old = await fx.attempt(tenantId, r, { status: 'succeeded' });
    const oldUsage = await fx.usage(tenantId, j, r, old, { amount: 888_000, estimate: false });
    await q("UPDATE provider_usage_records SET recorded_at = now() - interval '45 days' WHERE id = $1", [oldUsage]);
    const fresh = await fx.attempt(tenantId, r, { status: 'succeeded' });
    await fx.usage(tenantId, j, r, fresh, { amount: 33_000, estimate: false });
    const t1 = (await get(me, '/production/costs').expect(200)).body;
    const row = t1.providerSpend.byProvider.find((x: { provider: string; category: string }) => x.provider === 'simulated' && x.category === 'generation');
    expect(row.reportedMicros).toBeGreaterThanOrEqual(33_000);
    expect(JSON.stringify(t1.providerSpend)).not.toContain('888000');
    expect(t1.providerSpend.totalMicros).toBeLessThanOrEqual(t1.budget.spentMicros);                  // provider spend is part of the monthly total
    expect(t1.budget).toMatchObject({ monthlyLimitMicros: expect.any(Number), availableMicros: expect.any(Number) });
  });
});
