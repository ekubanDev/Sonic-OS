/**
 * Module 04 / Stage 4a: production job API, authorization layers, cost visibility, and provider spend joining the
 * Module 02 budget (reservations, effective cost, monthly limit). The workflow itself is tested in stage 4b.
 */
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { BudgetExceededError, BudgetService } from '../src/modules/agents/budget.service';
import { DatabaseService } from '../src/database/database.service';
import { bearer, createTestApp, inviteMember, Session, signUp, TestApp } from './support/app';
import { ownerPool } from './support/db';
import { productionFixtures } from './support/production';

describe('Production jobs API and provider spend (integration)', () => {
  let t: TestApp;
  let owner: Pool;
  let fx: ReturnType<typeof productionFixtures>;
  let me: Session; let manager: Session; let creator: Session; let creator2: Session; let viewer: Session; let rival: Session;
  let tenantId: string; let ownerId: string; let creatorId: string; let managerId: string;
  let budget: BudgetService; let db: DatabaseService;

  const get = (s: Session, path: string) => t.http.get(`/api/v1${path}`).set(...bearer(s));
  const post = (s: Session, path: string, body: object = {}) => t.http.post(`/api/v1${path}`).set(...bearer(s)).send(body);
  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);
  const who = async (s: Session) => (await get(s, '/auth/me').expect(200)).body as { user: { id: string }; tenant: { id: string } };
  const inTx = <T>(fn: Parameters<DatabaseService['withContext']>[1] extends (tx: infer X) => Promise<unknown> ? (tx: X) => Promise<T> : never) => db.withContext({ tenantId, userId: ownerId }, fn as never) as Promise<T>;
  const setLimits = (monthlyUsd: number) => t.http.put('/api/v1/agent-budget').set(...bearer(me)).send({ monthlyLimitUsd: monthlyUsd, perRunLimitUsd: Math.min(3, monthlyUsd), approvalThresholdUsd: Math.min(1, monthlyUsd) }).expect(200);
  const budgetStatus = async () => (await get(me, '/agent-budget').expect(200)).body as { spentMicros: number; reservedMicros: number; reservations: { productionJobId?: string; runId: string | null; amountMicros: string }[] };

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
    fx = productionFixtures(owner);
    budget = t.app.get(BudgetService);
    db = t.app.get(DatabaseService);
    me = await signUp(t, 'pjowner', 'Production Label');
    manager = await inviteMember(t, me, 'manager', 'pjmanager');
    creator = await inviteMember(t, me, 'creator', 'pjcreator');
    creator2 = await inviteMember(t, me, 'creator', 'pjcreator2');
    viewer = await inviteMember(t, me, 'viewer', 'pjviewer');
    rival = await signUp(t, 'pjrival', 'Rival Production');
    const m = await who(me);
    tenantId = m.tenant.id; ownerId = m.user.id;
    creatorId = (await who(creator)).user.id; managerId = (await who(manager)).user.id;
  }, 90_000);
  afterAll(async () => {
    await t.close();
    await owner.end();
  });

  const create = (s: Session, over: object = {}, key?: string) => {
    const r = post(s, '/production/jobs', { title: 'Golden Hour', objective: 'Create an original Afro-fusion single', maxExposureUsd: 1, ...over });
    return key ? r.set('Idempotency-Key', key) : r;
  };

  describe('creating jobs', () => {
    it('creates a draft job (and a human-written brief if one is supplied) for someone with production:write', async () => {
      const res = await create(creator, { brief: { concept: 'Uplifting highlife-influenced single', genres: ['Afro-fusion'] } }).expect(201);
      expect(res.body.job).toMatchObject({ title: 'Golden Hour', status: 'draft', createdBy: creatorId, runSeq: 0 });
      expect(res.body.brief).toMatchObject({ version: 1, source: 'human', content: { concept: 'Uplifting highlife-influenced single' } });
      expect(res.body.events.map((e: { to: string }) => e.to)).toEqual(['draft']);
      expect((await q('SELECT 1 FROM audit_events WHERE target_id = $1 AND action = \'production_job.created\'', [res.body.job.id])).length).toBe(1);
    });
    it('viewers cannot create; unauthenticated is refused; bad input is rejected with stable errors', async () => {
      await create(viewer).expect(403);
      await t.http.post('/api/v1/production/jobs').send({}).expect(401);
      await create(creator, { maxExposureUsd: 0 }).expect(400);
      await create(creator, { maxExposureUsd: 1.234 }).expect(400);
      await create(creator, { title: '' }).expect(400);
      await create(creator, { unknownField: 1 }).expect(400);
      await create(creator, { artistId: '00000000-0000-0000-0000-000000000000' }).expect(404);          // not in this workspace
    });
    it('is idempotent per Idempotency-Key: one job, same response', async () => {
      const key = `job-${randomBytes(6).toString('hex')}`;
      const a = await create(creator, {}, key).expect(201);
      const b = await create(creator, {}, key).expect(201);
      expect(b.body.job.id).toBe(a.body.job.id);
      expect((await q("SELECT 1 FROM production_jobs WHERE idempotency_key = $1", [key])).length).toBe(1);
    });
    it('screens free text: an objective or brief that asks to imitate a named artist is refused before anything is stored', async () => {
      const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM production_jobs WHERE tenant_id = $1', [tenantId]))[0].n;
      await create(creator, { objective: 'Make a track that sounds like Burna Boy' }).expect(400);
      await create(creator, { brief: { sonicDirection: 'In the style of Fela Kuti' } }).expect(400);
      await create(creator, { brief: { concept: 'x'.repeat(70_000) } }).expect(400);
      expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM production_jobs WHERE tenant_id = $1', [tenantId]))[0].n).toBe(before);
    });
  });

  describe('reading', () => {
    it('lists and shows jobs to anyone with production:read, and keeps another workspace out', async () => {
      const j = (await create(creator).expect(201)).body.job.id as string;
      expect((await get(viewer, '/production/jobs').expect(200)).body.some((x: { id: string }) => x.id === j)).toBe(true);
      expect((await get(viewer, `/production/jobs/${j}`).expect(200)).body.job.id).toBe(j);
      expect((await get(rival, '/production/jobs').expect(200)).body.some((x: { id: string }) => x.id === j)).toBe(false);
      await get(rival, `/production/jobs/${j}`).expect(404);
      await get(rival, `/production/jobs/${j}/report`).expect(404);
      await get(viewer, '/production/jobs?status=NOT-VALID!').expect(400);
    });
    it('money fields appear only for people with production_costs:read', async () => {
      const j = await fx.job(tenantId, creatorId, { maxExposureMicros: 750_000 });
      await fx.plan(tenantId, j, creatorId, { est: 120_000, max: 400_000, setStatus: 'planned' });
      const asCreator = (await get(creator, `/production/jobs/${j}`).expect(200)).body;
      const asManager = (await get(manager, `/production/jobs/${j}`).expect(200)).body;
      expect(JSON.stringify(asCreator)).not.toMatch(/maxExposureMicros|estimatedCostMicros|"costs"/);
      expect(asManager.job.maxExposureMicros).toBe('750000');
      expect(asManager.plan).toMatchObject({ estimatedCostMicros: '120000', maxExposureMicros: '400000', exposureClass: 'bounded', simulated: true });
      expect(asManager.costs).toBeDefined();
    });
    it('never returns prompt text (it is provenance, read through the provenance tool and report)', async () => {
      const j = await fx.job(tenantId, creatorId);
      const p = await fx.plan(tenantId, j, creatorId);
      await fx.request(tenantId, j, p, await fx.spec(tenantId, j, creatorId));
      const body = JSON.stringify((await get(manager, `/production/jobs/${j}`).expect(200)).body);
      expect(body).not.toContain('an uplifting track');
      expect((await get(manager, `/production/jobs/${j}`).expect(200)).body.requests[0]).toMatchObject({ providerKey: 'simulated', simulated: true });
    });
  });

  describe('decisions: a human, through the database function', () => {
    async function planned(over: Parameters<typeof fx.plan>[3] = {}, createdBy = creatorId) {
      const j = await fx.job(tenantId, createdBy);
      await fx.plan(tenantId, j, createdBy, { setStatus: 'planned', ...over });
      return j;
    }
    it('a manager approves a plan; the decision is recorded, audited, attributed and reported as not yet signalled when no workflow runs', async () => {
      const j = await planned();
      const r = (await post(manager, `/production/jobs/${j}/decisions`, { kind: 'plan', decision: 'approved', comment: 'Looks right' }).expect(200)).body;
      expect(r).toMatchObject({ kind: 'plan', decision: 'approved', workflowNotified: false });
      const detail = (await get(viewer, `/production/jobs/${j}`).expect(200)).body;
      expect(detail.approvals).toHaveLength(1);
      expect(detail.approvals[0]).toMatchObject({ kind: 'plan', decision: 'approved', comment: 'Looks right', decidedByName: expect.any(String) });
      expect((await q("SELECT 1 FROM audit_events WHERE target_id = $1 AND action = 'production_job.plan_approved'", [j])).length).toBe(1);
    });
    it('creators and viewers cannot decide; a plan is decided once; the wrong stage is refused', async () => {
      const j = await planned();
      await post(creator, `/production/jobs/${j}/decisions`, { kind: 'plan', decision: 'approved' }).expect(403);
      await post(viewer, `/production/jobs/${j}/decisions`, { kind: 'plan', decision: 'approved' }).expect(403);
      await post(manager, `/production/jobs/${j}/decisions`, { kind: 'final', decision: 'approved' }).expect(409);      // not in human review
      await post(manager, `/production/jobs/${j}/decisions`, { kind: 'plan', decision: 'rejected' }).expect(400);        // rejection needs a comment
      await post(manager, `/production/jobs/${j}/decisions`, { kind: 'plan', decision: 'approved' }).expect(200);
      await post(owner_(me), `/production/jobs/${j}/decisions`, { kind: 'plan', decision: 'approved' }).expect(409);
    });
    function owner_(s: Session) { return s; }
    it('separation of duties: a manager cannot approve a job they started; an owner may', async () => {
      const mine = await planned({}, managerId);
      await post(manager, `/production/jobs/${mine}/decisions`, { kind: 'plan', decision: 'approved' }).expect(409);
      await post(me, `/production/jobs/${mine}/decisions`, { kind: 'plan', decision: 'approved' }).expect(200);
    });
    it('a plan whose provider cannot cap spend needs the approver to accept that exposure explicitly', async () => {
      const j = await planned({ exposure: 'unbounded_by_provider', est: 50_000, max: 200_000 });
      const refused = await post(manager, `/production/jobs/${j}/decisions`, { kind: 'plan', decision: 'approved' }).expect(409);
      expect(refused.body.message).toMatch(/cannot cap spending/);
      await post(manager, `/production/jobs/${j}/decisions`, { kind: 'plan', decision: 'approved', acknowledgeUnboundedExposure: true, comment: 'Accepting up to $0.20' }).expect(200);
      expect((await get(viewer, `/production/jobs/${j}`).expect(200)).body.approvals[0].acknowledgedUnbounded).toBe(true);
    });
    it('another workspace cannot decide on this job', async () => {
      const j = await planned();
      await post(rival, `/production/jobs/${j}/decisions`, { kind: 'plan', decision: 'approved' }).expect(404);
    });
  });

  describe('cancelling and selecting', () => {
    it('the creator or an approver may cancel; other creators and viewers may not; a finished job cannot be cancelled again', async () => {
      const j = await fx.job(tenantId, creatorId);
      await post(creator2, `/production/jobs/${j}/cancel`, { reason: 'nope' }).expect(403);
      await post(viewer, `/production/jobs/${j}/cancel`, { reason: 'nope' }).expect(403);
      expect((await post(creator, `/production/jobs/${j}/cancel`, { reason: 'Changed my mind' }).expect(202)).body).toEqual({ status: 'cancelled' });
      expect((await get(viewer, `/production/jobs/${j}`).expect(200)).body.job).toMatchObject({ status: 'cancelled', statusReason: 'Changed my mind' });
      await post(creator, `/production/jobs/${j}/cancel`, { reason: 'again' }).expect(409);
      const k = await fx.job(tenantId, creatorId);
      await post(manager, `/production/jobs/${k}/cancel`, { reason: 'Approver stops it' }).expect(202);
      await post(creator, `/production/jobs/${k}/cancel`, { reason: '' }).expect(400);
    });
    it('selecting a variant needs a person who owns the job or approves, records who chose, and is audited', async () => {
      const j = await fx.job(tenantId, creatorId);
      const p = await fx.plan(tenantId, j, creatorId);
      const r = await fx.request(tenantId, j, p, await fx.spec(tenantId, j, creatorId));
      const at = await fx.attempt(tenantId, r, { status: 'succeeded' });
      const out = await fx.withReplica(async (qq) => {
        const [a] = await qq("INSERT INTO media_assets (tenant_id, name, asset_kind) VALUES ($1, 'v.wav', 'audio') RETURNING id", [tenantId]);
        const [v] = await qq("INSERT INTO media_asset_versions (tenant_id, asset_id, object_key, sha256, size_bytes, declared_mime, status, detected_mime, verified_at) VALUES ($1,$2,$3,decode(repeat('ab',32),'hex'),10,'audio/wav','verified','audio/wav',now()) RETURNING id", [tenantId, a.id, `assets/t/${tenantId}/${randomBytes(4).toString('hex')}`]);
        return (await qq("INSERT INTO generation_outputs (tenant_id, job_id, request_id, attempt_id, output_index, kind, media_asset_version_id, simulated) VALUES ($1,$2,$3,$4,0,'full_mix',$5,true) RETURNING id", [tenantId, j, r, at, v.id]))[0].id as string;
      });
      await post(creator2, `/production/jobs/${j}/outputs/${out}/selection`, { selected: true }).expect(403);
      await post(creator, `/production/jobs/${j}/outputs/${out}/selection`, { selected: true }).expect(200);
      const detail = (await get(viewer, `/production/jobs/${j}`).expect(200)).body;
      expect(detail.outputs[0]).toMatchObject({ id: out, isSelected: true, simulated: true });
      expect((await q<{ selected_by: string }>('SELECT selected_by FROM generation_outputs WHERE id = $1', [out]))[0].selected_by).toBe(creatorId);
      await post(manager, `/production/jobs/${j}/outputs/${out}/selection`, { selected: false }).expect(200);
      await post(creator, `/production/jobs/${j}/outputs/00000000-0000-0000-0000-000000000000/selection`, { selected: true }).expect(404);
      await post(rival, `/production/jobs/${j}/outputs/${out}/selection`, { selected: true }).expect(404);
    });
  });

  describe('the report is deterministic and honest', () => {
    it('labels simulated output, unknown terms and the absence of human approval; it is not a clearance', async () => {
      const j = await fx.job(tenantId, creatorId);
      const p = await fx.plan(tenantId, j, creatorId);
      const r = await fx.request(tenantId, j, p, await fx.spec(tenantId, j, creatorId), { commercial: 'unknown' });
      const at = await fx.attempt(tenantId, r, { status: 'succeeded' });
      await fx.usage(tenantId, j, r, at, { amount: 90_000, estimate: true });
      const report = (await get(manager, `/production/jobs/${j}/report`).expect(200)).body;
      expect(report.labels).toMatchObject({ simulated: true, humanApproved: false, rightsReviewedByHuman: false });
      const text = report.limitations.join('\n');
      expect(text).toMatch(/SIMULATED PROVIDER/);
      expect(text).toMatch(/commercial-use terms are not recorded/);
      expect(text).toMatch(/No audio was generated/);
      expect(text).toMatch(/has not given final approval/);
      expect(text).toMatch(/not a legal clearance/);
      expect(text).toMatch(/Costs are SONIC estimates/);
      expect(report.costs).toMatchObject({ sonicEstimatedMicros: 90_000, providerReportedMicros: 0 });
      expect(JSON.stringify(report)).not.toContain('an uplifting track');
      const withoutCosts = (await get(creator, `/production/jobs/${j}/report`).expect(200)).body;
      expect(withoutCosts.costs).toBeUndefined();
    });
  });

  describe('provider spend joins the monthly budget', () => {
    async function requestFor(est: number) {
      const j = await fx.job(tenantId, creatorId);
      const p = await fx.plan(tenantId, j, creatorId, { est, max: est * 3 });
      const r = await fx.request(tenantId, j, p, await fx.spec(tenantId, j, creatorId), { est });
      return { j, r };
    }
    beforeEach(async () => { await setLimits(25); });

    it('reserves before any provider call; the reservation counts against the monthly limit and shows in the budget view without an agent run', async () => {
      const before = await budgetStatus();
      const { j, r } = await requestFor(200_000);
      const res = await inTx((tx) => budget.reserveProvider(tx, { tenantId, jobId: j, requestId: r, amountMicros: 200_000 }));
      expect(res.alreadyReserved).toBe(false);
      const after = await budgetStatus();
      expect(after.reservedMicros - before.reservedMicros).toBe(200_000);
      expect(after.reservations.find((x) => x.productionJobId === j)).toMatchObject({ runId: null, amountMicros: '200000' });
    });
    it('is idempotent per request (a retried activity reserves once)', async () => {
      const { j, r } = await requestFor(100_000);
      const a = await inTx((tx) => budget.reserveProvider(tx, { tenantId, jobId: j, requestId: r, amountMicros: 100_000 }));
      const b = await inTx((tx) => budget.reserveProvider(tx, { tenantId, jobId: j, requestId: r, amountMicros: 100_000 }));
      expect(b).toEqual({ reservationId: a.reservationId, alreadyReserved: true });
      expect((await q('SELECT 1 FROM budget_reservations WHERE generation_request_id = $1', [r])).length).toBe(1);
    });
    it('is refused when it would exceed the monthly limit, and nothing is reserved', async () => {
      await setLimits(0.1);
      const { j, r } = await requestFor(500_000);
      await expect(inTx((tx) => budget.reserveProvider(tx, { tenantId, jobId: j, requestId: r, amountMicros: 500_000 }))).rejects.toBeInstanceOf(BudgetExceededError);
      expect((await q('SELECT 1 FROM budget_reservations WHERE generation_request_id = $1', [r])).length).toBe(0);
    });
    it('concurrent reservations cannot jointly overspend the limit', async () => {
      // Earlier tests already used part of this month's budget, so set the limit relative to that baseline: room for exactly three.
      const base = await budgetStatus();
      const limitUsd = Math.ceil((base.spentMicros + base.reservedMicros + 300_000) / 10_000) / 100;
      await setLimits(limitUsd);
      const fixtures = await Promise.all(Array.from({ length: 4 }, () => requestFor(100_000)));
      const results = await Promise.allSettled(fixtures.map(({ j, r }) => inTx((tx) => budget.reserveProvider(tx, { tenantId, jobId: j, requestId: r, amountMicros: 100_000 }))));
      expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(3);
      const refused = results.filter((x) => x.status === 'rejected') as PromiseRejectedResult[];
      expect(refused).toHaveLength(1);
      expect(refused[0].reason).toBeInstanceOf(BudgetExceededError);
      const status = await budgetStatus();
      expect(status.spentMicros + status.reservedMicros).toBeLessThanOrEqual(Math.round(limitUsd * 1_000_000));
    });
    it('settles at the provider-reported charge when there is one, otherwise at the SONIC estimate (an unreported charge is never free)', async () => {
      const a = await requestFor(200_000);
      const attA = await fx.attempt(tenantId, a.r, { status: 'succeeded' });
      await inTx((tx) => budget.reserveProvider(tx, { tenantId, jobId: a.j, requestId: a.r, amountMicros: 200_000 }));
      await fx.usage(tenantId, a.j, a.r, attA, { amount: 200_000, estimate: true });
      await fx.usage(tenantId, a.j, a.r, attA, { amount: 150_000, estimate: false });                  // the provider reported less
      expect(await inTx((tx) => budget.settleProvider(tx, a.r))).toEqual({ reservedMicros: 200_000, actualMicros: 150_000, overrunMicros: 0 });

      const b = await requestFor(200_000);
      const attB = await fx.attempt(tenantId, b.r, { status: 'succeeded' });
      await inTx((tx) => budget.reserveProvider(tx, { tenantId, jobId: b.j, requestId: b.r, amountMicros: 200_000 }));
      await fx.usage(tenantId, b.j, b.r, attB, { amount: 200_000, estimate: true });                    // nothing reported: the estimate stands
      expect(await inTx((tx) => budget.settleProvider(tx, b.r))).toMatchObject({ actualMicros: 200_000 });
      expect(await inTx((tx) => budget.settleProvider(tx, b.r))).toBeNull();                            // idempotent
    });
    it('records an OVERRUN (spend above the reservation) instead of hiding it, and it still counts against the limit', async () => {
      const { j, r } = await requestFor(100_000);
      const at = await fx.attempt(tenantId, r, { status: 'succeeded' });
      await inTx((tx) => budget.reserveProvider(tx, { tenantId, jobId: j, requestId: r, amountMicros: 100_000 }));
      await fx.usage(tenantId, j, r, at, { amount: 160_000, estimate: false });
      expect(await inTx((tx) => budget.settleProvider(tx, r))).toEqual({ reservedMicros: 100_000, actualMicros: 160_000, overrunMicros: 60_000 });
      expect((await budgetStatus()).spentMicros).toBeGreaterThanOrEqual(160_000);
    });
    it('provider spend is counted exactly once in the monthly total: actual replaces estimate, estimates alone count, reasoning is excluded', async () => {
      const before = (await budgetStatus()).spentMicros;
      const { j, r } = await requestFor(100_000);
      const at = await fx.attempt(tenantId, r, { status: 'succeeded' });
      await fx.usage(tenantId, j, r, at, { amount: 100_000, estimate: true });                        // estimate only: counts
      expect((await budgetStatus()).spentMicros - before).toBe(100_000);
      await fx.usage(tenantId, j, r, at, { amount: 70_000, estimate: false });                        // actual arrives: replaces the estimate
      expect((await budgetStatus()).spentMicros - before).toBe(70_000);
      await fx.usage(tenantId, j, r, at, { category: 'reasoning', amount: 999_999, estimate: false });  // LLM cost lives in model_usage; never double-counted
      expect((await budgetStatus()).spentMicros - before).toBe(70_000);
    });
    it('a zero-cost reservation is released rather than settled', async () => {
      const { j, r } = await requestFor(1);
      await inTx((tx) => budget.reserveProvider(tx, { tenantId, jobId: j, requestId: r, amountMicros: 0 }));
      await inTx((tx) => budget.settleProvider(tx, r));
      expect((await q<{ status: string }>('SELECT status FROM budget_reservations WHERE generation_request_id = $1', [r]))[0].status).toBe('released');
    });
    it('the database rejects a reservation that belongs to both an agent task and a production request, or to neither', async () => {
      const { j, r } = await requestFor(10_000);
      await expect(q("INSERT INTO budget_reservations (tenant_id, production_job_id, generation_request_id, amount_micros, period_start) VALUES ($1, $2, NULL, 5, now())", [tenantId, j])).rejects.toThrow(/budget_reservation_scope/);
      await expect(q("INSERT INTO budget_reservations (tenant_id, amount_micros, period_start) VALUES ($1, 5, now())", [tenantId])).rejects.toThrow(/budget_reservation_scope/);
      expect(r).toBeDefined();
    });
  });

  describe('the job\'s own exposure cap', () => {
    it('a plan above the job\'s maximum exposure cannot be stored (the cap the creator set is enforced in the database)', async () => {
      const j = await fx.job(tenantId, creatorId, { maxExposureMicros: 50_000 });
      const cn = await owner.connect();
      try {
        const [{ id: brief }] = (await cn.query("INSERT INTO production_briefs (tenant_id, job_id, source, content) VALUES ($1, $2, 'human', '{}') RETURNING id", [tenantId, j])).rows;
        const ins = (max: number) => cn.query("INSERT INTO production_plans (tenant_id, job_id, brief_id, steps, provider_key, model_key, simulated, estimated_cost_micros, max_exposure_micros, exposure_class, provider_limits, author_kind) VALUES ($1,$2,$3,'[]','prov','m',true,1,$4,'bounded','{\"a\":1}','human')", [tenantId, j, brief, max]);
        await expect(ins(60_000)).rejects.toThrow(/exceeds the job's limit/);
        await ins(50_000);
      } finally { cn.release(); }
    });
  });
});
