/**
 * Module 04 / Stage 4b: the production workflow end to end on REAL Temporal, PostgreSQL, MinIO and ffmpeg, with the
 * deterministic fake agent runtime and the labelled SIMULATED music provider. Nothing here is a real generation.
 */
process.env.PRODUCTION_APPROVAL_TIMEOUT_SECONDS = '3600';
process.env.MUSIC_PROVIDERS = 'simulated,simulated-backup';

import { Pool } from 'pg';
import { SAMPLE_COMPOSITION, SAMPLE_LYRICS, SAMPLE_PRODUCTION_BRIEF, SAMPLE_VOCAL_DIRECTION } from '../src/modules/agents/runtime/creative-samples';
import { TemporalService } from '../src/modules/agents/orchestration/temporal.service';
import { OutboxService } from '../src/modules/outbox/outbox.service';
import { ProductionActivities } from '../src/modules/production/orchestration/production-activities';
import { FakeMusicProvider } from '../src/modules/production/providers/fake-music-provider';
import { MUSIC_PROVIDERS } from '../src/modules/production/providers/music-provider';
import { ProviderRegistry } from '../src/modules/production/providers/provider-registry';
import { agentHarness } from './support/agents';
import { bearer, createTestApp, inviteMember, login, Session, signUp, TestApp } from './support/app';
import { ownerPool } from './support/db';

jest.setTimeout(600_000);
const final = (result: object) => ({ output: { status: 'final', result } });

describe('Production workflow (Temporal, Postgres, MinIO, ffmpeg; simulated provider)', () => {
  let t: TestApp;
  let owner: Pool;
  const h = agentHarness(() => t);
  let me: Session; let mgr: Session; let creator: Session; let viewer: Session; let rival: Session;
  let tenantId: string; let mgrId: string;
  let primary: FakeMusicProvider; let backup: FakeMusicProvider;
  let activities: ProductionActivities;

  const get = (s: Session, path: string) => t.http.get(`/api/v1${path}`).set(...bearer(s));
  const post = (s: Session, path: string, body: object = {}) => t.http.post(`/api/v1${path}`).set(...bearer(s)).send(body);
  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);
  const who = async (s: Session) => (await get(s, '/auth/me').expect(200)).body as { user: { id: string }; tenant: { id: string } };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Calls that could cost money. (Late polls of a previous test's cancelled job can still land after a reset, so do not assert on ALL calls.) */
  const submits = (...ps: FakeMusicProvider[]) => ps.flatMap((p) => p.calls.filter((c) => c.op === 'submit'));
  const setBudget = (monthlyUsd = 25) => t.http.put('/api/v1/agent-budget').set(...bearer(me)).send({ monthlyLimitUsd: monthlyUsd, perRunLimitUsd: 3, approvalThresholdUsd: 2 }).expect(200);

  async function until<T>(desc: string, fn: () => Promise<T | false | null | undefined>, timeoutMs = 300_000): Promise<T> {
    const end = Date.now() + timeoutMs;
    let last: unknown;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      last = v;
      await sleep(250);
    }
    throw new Error(`Timed out waiting for: ${desc} (last: ${JSON.stringify(last)})`);
  }
  const statusOf = async (id: string) => (await q<{ status: string; status_reason: string | null }>('SELECT status, status_reason FROM production_jobs WHERE id = $1', [id]))[0];
  const waitStatus = async (id: string, ...want: string[]) => {
    try {
      return await until(`job ${id.slice(0, 8)} to be ${want.join('/')}`, async () => { const j = await statusOf(id); return want.includes(j.status) ? j : false; });
    } catch (e) {
      const j = await statusOf(id);
      const events = (await q<{ to_status: string }>('SELECT to_status FROM production_job_events WHERE job_id = $1 ORDER BY created_at', [id])).map((x) => x.to_status).join(' > ');
      throw new Error(`${(e as Error).message}\n  job is "${j.status}" (${j.status_reason ?? 'no reason'}); history: ${events}`);
    }
  };
  const detail = async (s: Session, id: string) => (await get(s, `/production/jobs/${id}`).expect(200)).body;

  /** A job with a human-written brief (so the A&R Director is not needed) started by `mgr`. */
  async function startJob(over: { maxExposureUsd?: number; starter?: Session; revisionNotes?: string; jobId?: string } = {}) {
    const starter = over.starter ?? mgr;
    let id = over.jobId;
    if (!id) {
      const res = await post(starter, '/production/jobs', { title: 'Golden Hour', objective: 'Create an original contemporary Afro-fusion song concept with Ghanaian rhythmic influences and an uplifting message', maxExposureUsd: over.maxExposureUsd ?? 1, brief: SAMPLE_PRODUCTION_BRIEF }).expect(201);
      id = res.body.job.id as string;
    }
    await post(starter, `/production/jobs/${id}/start`, over.revisionNotes ? { revisionNotes: over.revisionNotes } : {}).expect(202);
    return id;
  }
  const approvePlan = (id: string, body: object = {}) => post(me, `/production/jobs/${id}/decisions`, { kind: 'plan', decision: 'approved', ...body });
  const cancelJob = async (id: string) => {
    const j = await statusOf(id);
    if (['completed', 'failed', 'cancelled', 'needs_revision'].includes(j.status) && (await q('SELECT 1 FROM production_jobs WHERE id = $1 AND run_seq > 0', [id])).length) {
      // needs_revision / draft jobs have no running workflow; nothing to stop
      if (j.status !== 'needs_revision') return;
    }
    await post(mgr, `/production/jobs/${id}/cancel`, { reason: 'test cleanup' });
    await until('cancellation to finish', async () => ['cancelled', 'completed', 'failed', 'needs_revision', 'draft'].includes((await statusOf(id)).status));
  };
  const jobsCreatedInTest: string[] = [];

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
    await h.startWorker();
    me = await signUp(t, 'pwowner', 'Production Workflow Label');
    mgr = await inviteMember(t, me, 'manager', 'pwmgr');
    creator = await inviteMember(t, me, 'creator', 'pwcreator');
    viewer = await inviteMember(t, me, 'viewer', 'pwviewer');
    rival = await signUp(t, 'pwrival', 'Rival Workflow Label');
    tenantId = (await who(me)).tenant.id; mgrId = (await who(mgr)).user.id;
    const registry = t.app.get<ProviderRegistry>(MUSIC_PROVIDERS);
    primary = registry.get('simulated') as FakeMusicProvider;
    backup = registry.get('simulated-backup') as FakeMusicProvider;
    activities = t.app.get(ProductionActivities);
  }, 90_000);
  afterAll(async () => {
    await h.stopWorker();
    await t.close();
    await owner.end();
    await h.shutdownRuntime();
  });
  // Access tokens last 15 minutes and this file runs longer, so sign in again when they are getting old.
  let signedInAt = Date.now();
  const refreshSessions = async () => {
    if (Date.now() - signedInAt < 6 * 60_000) return;
    [me, mgr, creator, viewer, rival] = await Promise.all([me, mgr, creator, viewer, rival].map((s) => login(t, s.email)));
    signedInAt = Date.now();
  };
  beforeEach(async () => {
    await refreshSessions();
    h.fake.reset(); primary.reset(); backup.reset();
    activities.hooks.afterProviderSubmit = undefined; activities.hooks.afterIngest = undefined;
    await setBudget(25);
  });
  afterEach(async () => {
    const open = await q<{ id: string }>("SELECT id FROM production_jobs WHERE tenant_id = $1 AND status NOT IN ('completed','failed','cancelled') AND run_seq > 0", [tenantId]);
    for (const j of open) await cancelJob(j.id).catch(() => undefined);
    // Let every workflow of this test finish draining its activities before the next test resets the fakes.
    const temporal = t.app.get(TemporalService);
    const all = await q<{ id: string; run_seq: number }>('SELECT id, run_seq FROM production_jobs WHERE tenant_id = $1 AND run_seq > 0', [tenantId]);
    for (const j of all) {
      for (let i = 0; i < 160 && (await temporal.productionRunning(j.id, j.run_seq).catch(() => false)); i++) await sleep(250);
    }
    // ...and until the provider fakes stop being called (activities that were cancelled may still be finishing one last call).
    let seen = -1;
    for (let i = 0; i < 20; i++) {
      const n = primary.calls.length + backup.calls.length;
      if (n === seen) break;
      seen = n;
      await sleep(700);
    }
  });

  describe('starting', () => {
    it('needs every permission the pipeline will use, because every step runs AS the person who starts it', async () => {
      const id = (await post(creator, '/production/jobs', { title: 'x', objective: 'y', maxExposureUsd: 1 }).expect(201)).body.job.id as string;
      const r = await post(creator, `/production/jobs/${id}/start`).expect(403);
      expect(r.body.message).toMatch(/rights:read/);
      await post(viewer, `/production/jobs/${id}/start`).expect(403);
      await post(rival, `/production/jobs/${id}/start`).expect(404);
      expect((await statusOf(id)).status).toBe('draft');
    });
    it('refuses to start twice while a run is active', async () => {
      const id = await startJob();
      await post(mgr, `/production/jobs/${id}/start`).expect(409);
      await waitStatus(id, 'planned');
    });
  });

  describe('the whole pipeline, with two human decisions', () => {
    it('brief -> agents -> plan -> approval -> generation -> processing -> quality -> provenance -> rights review -> final approval -> catalogue', async () => {
      const id = await startJob();
      // --- the planning half: agents wrote the drafts, SONIC built the plan, and NOTHING is spent yet
      await waitStatus(id, 'planned');
      const planned = await detail(me, id);
      expect(planned.lyricVersions.length).toBe(2);                                        // the primary draft and one alternate
      expect(planned.lyrics.title).toBe(SAMPLE_LYRICS.title);
      expect(planned.compositionSpec.spec.generationPrompt).toBe(SAMPLE_COMPOSITION.generationPrompt);
      expect(planned.compositionSpec.spec.vocalDirection.voiceIdentity.mode).toBe(SAMPLE_VOCAL_DIRECTION.voiceIdentity.mode);
      expect(planned.plan).toMatchObject({ providerKey: 'simulated', simulated: true, exposureClass: 'bounded', authorKind: 'agent' });
      expect(planned.plan.steps.map((s: { key: string }) => s.key)).toEqual(['brief', 'lyrics', 'composition', 'vocal_direction', 'audio_plan', 'generate', 'process', 'quality_checks', 'artistic_opinion', 'provenance', 'rights_review', 'human_review', 'catalogue_registration']);
      expect(planned.requests).toHaveLength(0);
      expect(submits(primary, backup)).toHaveLength(0);                                               // no provider call before a human approves
      expect((await q('SELECT 1 FROM budget_reservations WHERE production_job_id = $1', [id])).length).toBe(0);
      await new Promise((r) => setTimeout(r, 1500));
      expect((await statusOf(id)).status).toBe('planned');                                 // and it WAITS
      // the plan's maximum exposure covers every variant, every allowed attempt, and the failover provider
      expect(Number(planned.plan.maxExposureMicros)).toBe(Number(planned.plan.estimatedCostMicros) * 2 * 2);

      await post(mgr, `/production/jobs/${id}/decisions`, { kind: 'plan', decision: 'approved' }).expect(409);          // separation of duties: the manager who started it cannot approve it (only an owner may)
      await post(creator, `/production/jobs/${id}/decisions`, { kind: 'plan', decision: 'approved' }).expect(403);      // and a creator holds no approval right at all
      await approvePlan(id, { comment: 'Looks right' }).expect(200);

      // --- generation, processing, checks, rights review
      await waitStatus(id, 'human_review');
      const d = await detail(me, id);
      expect(d.requests).toHaveLength(2);
      expect(d.requests.every((r: { status: string; simulated: boolean; providerKey: string }) => r.status === 'succeeded' && r.simulated && r.providerKey === 'simulated')).toBe(true);
      expect(d.outputs).toHaveLength(2);
      expect(d.outputs.every((o: { simulated: boolean; isSelected: boolean }) => o.simulated && !o.isSelected)).toBe(true);
      expect(d.processing.mixes.every((m: { status: string }) => m.status === 'completed')).toBe(true);
      expect(d.processing.masters.filter((m: { profileKey: string }) => m.profileKey === 'streaming_standard').every((m: { status: string; integrityVerified: boolean }) => m.status === 'completed' && m.integrityVerified)).toBe(true);
      expect(d.processing.masters.filter((m: { profileKey: string }) => m.profileKey.startsWith('convert_')).length).toBe(4);            // wav16 + mp3 for each of 2 outputs
      expect(d.analyses.filter((a: { purpose: string }) => a.purpose === 'processed').length).toBeGreaterThanOrEqual(2);
      const technical = d.quality.filter((x: { kind: string }) => x.kind === 'technical');
      expect(technical).toHaveLength(2);
      // The AI artistic assessment is a SEPARATE kind: labelled with its model, never pass/fail, and it states it did not listen.
      const ai = d.quality.filter((x: { kind: string }) => x.kind === 'ai_artistic');
      expect(ai).toHaveLength(1);
      expect(ai[0]).toMatchObject({ outcome: 'mixed', method: 'document-based-review', modelName: 'fake-model', modelProvider: 'fake' });
      expect(ai[0].evidence.listenedToAudio).toBe(false);
      expect(ai[0].evidence.dimensions.find((x: { dimension: string }) => x.dimension === 'vocal_intelligibility')).toMatchObject({ outcome: 'not_assessed', basis: 'none' });
      expect(technical.every((x: { outcome: string }) => ['pass', 'warn', 'fail'].includes(x.outcome))).toBe(true);
      expect(ai.every((x: { outcome: string }) => !['pass', 'fail'].includes(x.outcome))).toBe(true);
      expect(d.reviews).toHaveLength(1);
      expect(d.reviews[0]).toMatchObject({ reviewKind: 'rights', reviewerType: 'agent', outcome: 'concerns' });   // simulated output can NEVER pass a rights review
      expect(d.reviews[0].summary).toMatch(/SIMULATED/);
      expect((await q('SELECT 1 FROM generation_provenance gp JOIN generation_outputs o ON o.media_asset_version_id = gp.media_asset_version_id WHERE o.job_id = $1', [id])).length).toBe(2);
      expect((await q<{ human_involvement: string }>('SELECT human_involvement FROM generation_provenance gp JOIN generation_outputs o ON o.media_asset_version_id = gp.media_asset_version_id WHERE o.job_id = $1 LIMIT 1', [id]))[0].human_involvement).toMatch(/SYNTHETIC TEST AUDIO/);

      // --- spend: reserved before the call, settled after, estimates labelled
      expect(d.costs.reservations).toHaveLength(2);
      expect(d.costs.reservations.every((r: { status: string }) => r.status === 'settled')).toBe(true);
      expect(d.costs.usage.some((u: { category: string; isEstimate: boolean }) => u.category === 'generation' && !u.isEstimate)).toBe(true);   // the simulated provider reports cost

      // --- the final approval needs a selected variant; the workflow is waiting for a person
      await post(me, `/production/jobs/${id}/decisions`, { kind: 'final', decision: 'approved' }).expect(409);
      await post(mgr, `/production/jobs/${id}/outputs/${d.outputs[1].id}/selection`, { selected: true }).expect(200);
      await post(me, `/production/jobs/${id}/decisions`, { kind: 'final', decision: 'approved', comment: 'Choose variant 2' }).expect(200);
      await waitStatus(id, 'completed');

      // --- registered in the catalogue as a DRAFT with no clearance
      const done = await detail(me, id);
      expect(done.job.workId).toBeTruthy();
      expect(done.job.recordingId).toBeTruthy();
      const [rec] = await q<{ status: string; work_id: string }>('SELECT status, work_id FROM recordings WHERE id = $1', [done.job.recordingId]);
      expect(rec).toMatchObject({ status: 'draft', work_id: done.job.workId });
      expect((await q('SELECT 1 FROM recording_versions WHERE recording_id = $1 AND version_kind = \'master\'', [done.job.recordingId])).length).toBe(1);
      expect((await q('SELECT 1 FROM rights_clearances c JOIN rights_subjects s ON s.id = c.subject_id WHERE s.recording_id = $1 OR s.work_id = $2', [done.job.recordingId, done.job.workId])).length).toBe(0);
      expect((await q('SELECT 1 FROM rights_subjects WHERE recording_id = $1', [done.job.recordingId])).length).toBe(1);

      // --- the transition log and the deterministic report
      expect(done.events.map((e: { to: string }) => e.to)).toEqual(['draft', 'planned', 'approved', 'generating', 'processing', 'quality_review', 'rights_review', 'human_review', 'completed']);
      const report = (await get(me, `/production/jobs/${id}/report`).expect(200)).body;
      expect(report.labels).toMatchObject({ simulated: true, generated: true, processed: true, humanApproved: true });
      expect(report.limitations.join('\n')).toMatch(/SIMULATED PROVIDER/);
      expect(report.limitations.join('\n')).toMatch(/No person has completed a rights review/);
      expect(report.limitations.join('\n')).toMatch(/not a legal clearance/);

      // --- the cost breakdown keeps reported charges, estimates and model-reasoning cost apart
      const costs = (await get(me, `/production/jobs/${id}/costs`).expect(200)).body;
      expect(costs.reasoning.agentRuns).toBe(6);                                                // lyricist, composer, vocal director, audio producer, quality reviewer, rights verifier
      expect(costs.provider.reportedMicros).toBeGreaterThan(0);
      expect(costs.provider.totalMicros).toBe(costs.provider.reportedMicros + costs.provider.countedEstimateMicros);
      expect(costs.processing.costMicros).toBe(0);
      expect(costs.notes.join(' ')).toMatch(/provider is simulated/);
      expect(costs.exposure).toMatchObject({ simulated: true, exposureClass: 'bounded' });
      await get(mgr, `/production/jobs/${id}/costs`).expect(200);
      await get(creator, `/production/jobs/${id}/costs`).expect(403);
      await get(rival, `/production/jobs/${id}/costs`).expect(404);

      // --- people were told at the right moments (outbox), and approvals are attributed
      await t.app.get(OutboxService).dispatch(200);
      const kinds = (await q<{ event_type: string }>("SELECT event_type FROM outbox_events WHERE aggregate_id = $1 AND event_type LIKE 'production.%' ORDER BY created_at", [id])).map((e) => e.event_type);
      expect(kinds).toEqual(expect.arrayContaining(['production.plan_awaiting_approval', 'production.awaiting_final_approval', 'production.completed']));
      expect(done.approvals.map((a: { kind: string; decision: string }) => `${a.kind}:${a.decision}`)).toEqual(['plan:approved', 'final:approved']);
    });
  });

  describe('human decisions steer the workflow', () => {
    it('a rejected plan sends the job back for revision; restarting with notes re-runs the agents and needs a NEW approval', async () => {
      const id = await startJob();
      await waitStatus(id, 'planned');
      await post(me, `/production/jobs/${id}/decisions`, { kind: 'plan', decision: 'rejected', comment: 'Too long; shorten it' }).expect(200);
      const j = await waitStatus(id, 'needs_revision');
      expect(j.status_reason).toBe('The plan was rejected');
      expect(submits(primary, backup)).toHaveLength(0);                                              // nothing was ever spent

      await startJob({ jobId: id, revisionNotes: 'Make the chorus shorter and brighter' });
      await until('plan v2', async () => (await detail(me, id)).plan?.version === 2);
      expect(h.fake.calls.some((c) => c.input.includes('Make the chorus shorter and brighter'))).toBe(true);
      const d = await detail(me, id);
      expect(d.job.status).toBe('planned');
      expect(d.job.runSeq).toBe(2);
      expect(d.approvals.map((a: { kind: string; decision: string }) => `${a.kind}:${a.decision}`)).toEqual(['plan:rejected']);       // the old decision does not carry over
      expect(submits(primary, backup)).toHaveLength(0);
    });

    it('a plan whose provider cannot cap spend needs the approver to accept the exposure explicitly', async () => {
      primary.configure({ enforcesCostCap: false });
      const id = await startJob();
      await waitStatus(id, 'planned');
      expect((await detail(me, id)).plan.exposureClass).toBe('unbounded_by_provider');
      const refused = await approvePlan(id).expect(409);
      expect(refused.body.message).toMatch(/cannot cap spending/);
      expect((await statusOf(id)).status).toBe('planned');
      await approvePlan(id, { acknowledgeUnboundedExposure: true, comment: 'Accepting the exposure' }).expect(200);
      await waitStatus(id, 'generating', 'processing', 'quality_review', 'rights_review', 'human_review');
    });
  });

  describe('spend is guarded before any provider call', () => {
    it('a request that would exceed the monthly budget is refused WITHOUT calling the provider, and the job fails with the reason', async () => {
      primary.configure({ costPerSecondMicros: 1_000_000 });                               // $1 per generated second
      backup.configure({ costPerSecondMicros: 1_000_000 });
      const id = await startJob({ maxExposureUsd: 5000 });
      await waitStatus(id, 'planned');
      await approvePlan(id).expect(200);
      const j = await waitStatus(id, 'failed');
      expect(j.status_reason).toMatch(/monthly budget would be exceeded/);
      expect(primary.calls.filter((c) => c.op === 'submit')).toHaveLength(0);
      expect(backup.calls.filter((c) => c.op === 'submit')).toHaveLength(0);
      expect((await q('SELECT 1 FROM budget_reservations WHERE production_job_id = $1', [id])).length).toBe(0);
    });

    it('a plan above the job\'s own maximum exposure is refused before anything is approved (needs revision, with the numbers)', async () => {
      primary.configure({ costPerSecondMicros: 5_000_000 });
      const id = await startJob({ maxExposureUsd: 1 });
      const j = await waitStatus(id, 'draft');                                              // never left draft: no plan was stored
      await until('reason to be recorded', async () => (await statusOf(id)).status_reason);
      expect((await statusOf(id)).status_reason).toMatch(/limit of 1000000/);
      expect((await detail(me, id)).plan).toBeNull();
      expect(j.status).toBe('draft');
    });
  });

  describe('provider trouble', () => {
    it('retries a retryable failure once, and the failed submit costs nothing', async () => {
      primary.failNext('retryable', 'submit');
      const id = await startJob();
      await waitStatus(id, 'planned');
      await approvePlan(id).expect(200);
      await waitStatus(id, 'human_review');
      const attempts = await q<{ attempt_number: number; status: string; error_class: string | null }>(
        'SELECT a.attempt_number, a.status, a.error_class FROM generation_attempts a JOIN generation_requests r ON r.id = a.request_id WHERE r.job_id = $1 ORDER BY r.variant_index, a.attempt_number', [id]);
      expect(attempts.filter((a) => a.status === 'failed')).toEqual([{ attempt_number: 1, status: 'failed', error_class: 'retryable' }]);
      expect(attempts.filter((a) => a.status === 'succeeded')).toHaveLength(2);
      const usage = await q<{ cost_category: string }>('SELECT cost_category FROM provider_usage_records WHERE job_id = $1', [id]);
      expect(usage.map((u) => u.cost_category).sort()).toEqual(['generation', 'retry']);   // the retry is a separate, labelled cost; the rejected submit created none
    });

    it('fails over to the alternate provider named in the approved plan when the primary is out of quota', async () => {
      primary.failNext('quota_exhausted', 'submit');
      primary.failNext('quota_exhausted', 'submit');
      const id = await startJob();
      await waitStatus(id, 'planned');
      expect((await detail(me, id)).plan.providerLimits.failover).toEqual(['simulated-backup']);
      await approvePlan(id).expect(200);
      await waitStatus(id, 'human_review');
      const reqs = await q<{ provider_key: string; status: string }>('SELECT provider_key, status FROM generation_requests WHERE job_id = $1 ORDER BY provider_key, variant_index', [id]);
      expect(reqs).toEqual([{ provider_key: 'simulated', status: 'failed' }, { provider_key: 'simulated', status: 'failed' }, { provider_key: 'simulated-backup', status: 'succeeded' }, { provider_key: 'simulated-backup', status: 'succeeded' }]);
      expect(backup.calls.filter((c) => c.op === 'submit')).toHaveLength(2);
      const res = await q<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM budget_reservations WHERE production_job_id = $1 GROUP BY status ORDER BY status', [id]);
      expect(res).toEqual([{ status: 'released', n: 2 }, { status: 'settled', n: 2 }]);          // the failed primary requests gave their reservation back
    });

    it('a content-policy refusal is NOT retried and NOT tried elsewhere; with every variant refused the job fails with the reason', async () => {
      for (let i = 0; i < 2; i++) primary.failNext('content_policy', 'submit');
      const id = await startJob();
      await waitStatus(id, 'planned');
      await approvePlan(id).expect(200);
      const j = await waitStatus(id, 'failed');
      expect(j.status_reason).toMatch(/content policy/);
      expect(submits(backup)).toHaveLength(0);
      expect(primary.calls.filter((c) => c.op === 'submit')).toHaveLength(2);
    });
  });

  describe('worker crashes', () => {
    it('provider WITHOUT idempotency: a crash after the provider accepted the job is recorded as an UNKNOWN outcome with a conservative estimated charge, and is NOT resubmitted', async () => {
      primary.configure({ idempotency: 'none', reportsCost: false });
      let crashed = false;
      activities.hooks.afterProviderSubmit = () => { if (!crashed) { crashed = true; throw new Error('simulated worker crash'); } };
      const id = await startJob();
      await waitStatus(id, 'planned');
      await approvePlan(id).expect(200);
      await waitStatus(id, 'human_review');
      const unknown = await q<{ error_class: string; status: string }>("SELECT a.error_class, a.status FROM generation_attempts a JOIN generation_requests r ON r.id = a.request_id WHERE r.job_id = $1 AND a.error_class = 'unknown'", [id]);
      expect(unknown).toEqual([{ error_class: 'unknown', status: 'failed' }]);
      expect(primary.calls.filter((c) => c.op === 'submit')).toHaveLength(2);                   // exactly one submit per variant: no double charge
      const usage = await q<{ cost_category: string; is_estimate: boolean }>("SELECT cost_category, is_estimate FROM provider_usage_records WHERE job_id = $1 AND cost_category = 'failed_attempt'", [id]);
      expect(usage).toEqual([{ cost_category: 'failed_attempt', is_estimate: true }]);          // possible charge, labelled as an estimate
      expect((await detail(me, id)).outputs).toHaveLength(1);                                    // the other variant carried on
    });

    it('provider WITH idempotency: the crashed attempt is resumed safely (same job, one charge)', async () => {
      let crashed = false;
      activities.hooks.afterProviderSubmit = () => { if (!crashed) { crashed = true; throw new Error('simulated worker crash'); } };
      const id = await startJob();
      await waitStatus(id, 'planned');
      await approvePlan(id).expect(200);
      await waitStatus(id, 'human_review');
      const d = await detail(me, id);
      expect(d.outputs).toHaveLength(2);
      expect(d.requests.every((r: { attempts: { status: string }[] }) => r.attempts.length === 1 && r.attempts[0].status === 'succeeded')).toBe(true);   // no extra attempt
      const charges = await q('SELECT 1 FROM provider_usage_records WHERE job_id = $1 AND cost_category = \'generation\'', [id]);
      expect(charges).toHaveLength(2);                                                          // one charge per variant, none doubled
    });

    it('a crash AFTER the audio was stored but before the attempt was marked done does not duplicate outputs or assets', async () => {
      let crashed = false;
      activities.hooks.afterIngest = () => { if (!crashed) { crashed = true; throw new Error('simulated worker crash'); } };
      const id = await startJob();
      await waitStatus(id, 'planned');
      await approvePlan(id).expect(200);
      await waitStatus(id, 'human_review');
      expect((await detail(me, id)).outputs).toHaveLength(2);
      expect((await q("SELECT 1 FROM media_assets WHERE tenant_id = $1 AND name LIKE 'Golden Hour — variant%' AND asset_kind = 'audio'", [tenantId])).length).toBeGreaterThanOrEqual(2);
      expect((await q('SELECT output_index, count(*)::int AS n FROM generation_outputs WHERE job_id = $1 GROUP BY attempt_id, output_index HAVING count(*) > 1', [id]))).toEqual([]);
    });

    it('a worker restart in the middle of generation resumes the same provider jobs', async () => {
      primary.configure({ pollsBeforeDone: 40 });                                               // ~4 s of polling at 100 ms
      const id = await startJob();
      await waitStatus(id, 'planned');
      await approvePlan(id).expect(200);
      await until('generation to be polling', async () => primary.calls.filter((c) => c.op === 'poll').length >= 3);
      await h.stopWorker();
      await h.startWorker();
      await waitStatus(id, 'human_review');
      expect(primary.calls.filter((c) => c.op === 'submit')).toHaveLength(2);                   // the restart did not resubmit
      expect((await detail(me, id)).outputs).toHaveLength(2);
    });
  });

  describe('cancellation', () => {
    it('stops the provider jobs, releases unspent budget, and ends in cancelled with the reason', async () => {
      primary.configure({ pollsBeforeDone: 100_000 });                                          // never finishes
      const id = await startJob();
      await waitStatus(id, 'planned');
      await approvePlan(id).expect(200);
      await until('both attempts to be submitted', async () => (await q("SELECT 1 FROM generation_attempts a JOIN generation_requests r ON r.id = a.request_id WHERE r.job_id = $1 AND a.status = 'submitted'", [id])).length === 2);
      expect((await post(mgr, `/production/jobs/${id}/cancel`, { reason: 'Direction changed' }).expect(202)).body).toEqual({ status: 'cancelling' });
      const j = await waitStatus(id, 'cancelled');
      expect(j.status_reason).toMatch(/Direction changed/);
      expect(primary.calls.filter((c) => c.op === 'cancel')).toHaveLength(2);
      const attempts = await q<{ status: string }>('SELECT a.status FROM generation_attempts a JOIN generation_requests r ON r.id = a.request_id WHERE r.job_id = $1', [id]);
      expect(attempts.every((a) => a.status === 'cancelled')).toBe(true);
      expect((await q("SELECT 1 FROM budget_reservations WHERE production_job_id = $1 AND status = 'active'", [id])).length).toBe(0);
      expect((await q("SELECT 1 FROM provider_usage_records WHERE job_id = $1 AND cost_category = 'failed_attempt'", [id])).length).toBe(0);     // the provider confirmed the cancellation: no charge assumed
    });

    it('when the provider cannot cancel, a conservative estimated charge is recorded', async () => {
      primary.configure({ pollsBeforeDone: 100_000, cancellation: false });
      const id = await startJob();
      await waitStatus(id, 'planned');
      await approvePlan(id).expect(200);
      await until('attempts to be submitted', async () => (await q("SELECT 1 FROM generation_attempts a JOIN generation_requests r ON r.id = a.request_id WHERE r.job_id = $1 AND a.status = 'submitted'", [id])).length === 2);
      await post(mgr, `/production/jobs/${id}/cancel`, { reason: 'stop' }).expect(202);
      await waitStatus(id, 'cancelled');
      const usage = await q<{ is_estimate: boolean }>("SELECT is_estimate FROM provider_usage_records WHERE job_id = $1 AND cost_category = 'failed_attempt'", [id]);
      expect(usage).toEqual([{ is_estimate: true }, { is_estimate: true }]);
    });

    it('cancelling while waiting for plan approval ends the job without ever contacting the provider', async () => {
      const id = await startJob();
      await waitStatus(id, 'planned');
      await post(mgr, `/production/jobs/${id}/cancel`, { reason: 'No longer needed' }).expect(202);
      await waitStatus(id, 'cancelled');
      expect(submits(primary, backup)).toHaveLength(0);
    });
  });

  describe('voice and consent', () => {
    it('a persona voice the provider cannot supply, or without a valid consent, is refused at planning: nothing is spent', async () => {
      const persona = { ...SAMPLE_VOCAL_DIRECTION, voiceIdentity: { mode: 'persona_voice', consentRecordId: '11111111-1111-4111-8111-111111111111', rationale: 'The artist persona voice' } };
      h.fake.setScript((req) => (req.metadata.agentKey === 'vocal_director' ? final(persona) : (require('../src/modules/agents/runtime/fake-runtime') as { defaultFakeScript: (r: unknown) => object }).defaultFakeScript(req)) as never);
      const id = await startJob();
      await until('the refusal to be recorded', async () => (await statusOf(id)).status_reason);
      expect((await statusOf(id)).status_reason).toMatch(/persona/i);
      expect((await detail(me, id)).plan).toBeNull();
      expect(submits(primary, backup)).toHaveLength(0);
    });

    it('an agent that insists on cloning a voice fails the production; nothing is generated', async () => {
      const cloned = { ...SAMPLE_VOCAL_DIRECTION, voiceIdentity: { mode: 'cloned_voice', consentRecordId: '11111111-1111-4111-8111-111111111111', rationale: 'match the singer' } };
      h.fake.setScript((req) => (req.metadata.agentKey === 'vocal_director' ? final(cloned) : (require('../src/modules/agents/runtime/fake-runtime') as { defaultFakeScript: (r: unknown) => object }).defaultFakeScript(req)) as never);
      const id = await startJob();
      const j = await waitStatus(id, 'failed');
      expect(j.status_reason).toMatch(/vocal_director/);
      expect(submits(primary, backup)).toHaveLength(0);
    });
  });

  describe('authority', () => {
    it('if the person who started the production is removed mid-run, the job fails cleanly instead of acting with stale authority', async () => {
      const id = await startJob();
      await waitStatus(id, 'planned');
      await q("UPDATE memberships SET status = 'suspended' WHERE user_id = $1 AND tenant_id = $2", [mgrId, tenantId]);
      try {
        await approvePlan(id).expect(200);                                                       // the approval itself is a person's valid act
        const j = await waitStatus(id, 'failed');
        expect(j.status_reason).toMatch(/no longer an active member/);
        expect(submits(primary, backup)).toHaveLength(0);
      } finally {
        await q("UPDATE memberships SET status = 'active' WHERE user_id = $1 AND tenant_id = $2", [mgrId, tenantId]);
      }
    });

    it('another workspace can neither see nor steer the job', async () => {
      const id = await startJob();
      await waitStatus(id, 'planned');
      await get(rival, `/production/jobs/${id}`).expect(404);
      await post(rival, `/production/jobs/${id}/decisions`, { kind: 'plan', decision: 'approved' }).expect(404);
      await post(rival, `/production/jobs/${id}/cancel`, { reason: 'x' }).expect(404);
      expect((await statusOf(id)).status).toBe('planned');
    });
  });
});
