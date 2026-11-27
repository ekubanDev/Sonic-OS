/**
 * Module 04 / Stage 6: rights and provenance of produced audio, end to end on REAL Temporal, PostgreSQL, MinIO and ffmpeg, with the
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

describe('Production rights and provenance (Temporal, Postgres, MinIO; simulated provider)', () => {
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

  const intended = { uses: ['streaming'], territories: ['WORLD'], from: '2026-12-01', commercial: true };

  it('records unknown provider terms and a processing history, and keeps output assets private', async () => {
    const id = await startJob();
    await waitStatus(id, 'planned');
    await approvePlan(id).expect(200);
    await waitStatus(id, 'human_review');

    // provenance names the provider and carries the processing history; the licence record says "unknown", never "permitted"
    const prov = await q<{ provider: string; parameters: { simulated: boolean; processing: { step: string; resultSha256: string }[] }; model_license_version_id: string }>(
      `SELECT gp.provider, gp.parameters, gp.model_license_version_id FROM generation_provenance gp JOIN generation_outputs o ON o.media_asset_version_id = gp.media_asset_version_id WHERE o.job_id = $1`, [id]);
    expect(prov.length).toBe(2);
    expect(prov.every((p) => p.parameters.simulated && p.model_license_version_id)).toBe(true);
    expect(prov[0].parameters.processing.map((s) => s.step)).toEqual(expect.arrayContaining(['master']));
    expect(prov[0].parameters.processing.every((s) => /^[0-9a-f]{64}$/.test(s.resultSha256))).toBe(true);
    const [lic] = await q<{ commercial_use: string; output_ownership: string }>('SELECT commercial_use, output_ownership FROM model_license_versions WHERE id = $1', [prov[0].model_license_version_id]);
    expect(lic.commercial_use).toBe('unknown');
    expect(lic.output_ownership).toBe('unclear');
    // processed copies are new assets with their own derived provenance
    expect((await q("SELECT 1 FROM generation_provenance WHERE provider = 'sonic-audio-pipeline' AND source_inputs ->> 'productionJobId' = $1", [id])).length).toBeGreaterThan(0);

    const d = await detail(me, id);
    expect(d.rights.outputs).toHaveLength(2);
    expect(d.rights.outputs.every((o: { provenanceRecords: number; providerCommercialUse: string; openDisputes: number }) => o.provenanceRecords >= 1 && o.providerCommercialUse === 'unknown' && o.openDisputes === 0)).toBe(true);

    // asset access: another workspace sees nothing; a role without media:download is refused
    const [{ asset_id }] = await q<{ asset_id: string }>('SELECT v.asset_id FROM generation_outputs o JOIN media_asset_versions v ON v.id = o.media_asset_version_id WHERE o.job_id = $1 LIMIT 1', [id]);
    await get(rival, `/catalogue/assets/${asset_id}/download-url`).expect(404);
    await get(viewer, `/catalogue/assets/${asset_id}/download-url`).expect(403);
    await get(rival, `/production/jobs/${id}`).expect(404);
  });

  it('a rights dispute raised after review sends the job back for revision instead of registering it', async () => {
    const id = await startJob();
    await waitStatus(id, 'planned');
    await approvePlan(id).expect(200);
    await waitStatus(id, 'human_review');
    const d = await detail(me, id);
    await post(mgr, `/production/jobs/${id}/outputs/${d.outputs[0].id}/selection`, { selected: true }).expect(200);
    const [{ asset_id }] = await q<{ asset_id: string }>('SELECT v.asset_id FROM generation_outputs o JOIN media_asset_versions v ON v.id = o.media_asset_version_id WHERE o.id = $1', [d.outputs[0].id]);
    const subject = (await post(me, '/rights/subjects', { kind: 'asset', entityId: asset_id }).expect(201)).body;
    await post(me, '/rights/disputes', { subjectId: subject.id, reason: 'A sample owner objects to this output' }).expect(201);
    expect((await detail(me, id)).rights.outputs.find((o: { outputId: string }) => o.outputId === d.outputs[0].id).openDisputes).toBe(1);
    await post(me, `/production/jobs/${id}/decisions`, { kind: 'final', decision: 'approved' }).expect(200);
    const j = await waitStatus(id, 'needs_revision');
    expect(j.status_reason).toMatch(/Rights changed after review/);
    expect((await detail(me, id)).job.recordingId).toBeNull();
  });

  it('a completed simulated production can never be cleared: the policy blocks it and nobody can approve a BLOCKED result', async () => {
    const id = await startJob();
    await waitStatus(id, 'planned');
    await approvePlan(id).expect(200);
    await waitStatus(id, 'human_review');
    const d = await detail(me, id);
    await post(mgr, `/production/jobs/${id}/outputs/${d.outputs[0].id}/selection`, { selected: true }).expect(200);
    await post(me, `/production/jobs/${id}/decisions`, { kind: 'final', decision: 'approved' }).expect(200);
    await waitStatus(id, 'completed');
    const done = await detail(me, id);

    // the catalogue records now carry provenance and AI contributions (when the workspace has its own rights holder)
    expect((await q('SELECT 1 FROM generation_provenance gp JOIN rights_subjects s ON s.id = gp.subject_id WHERE s.recording_id = $1', [done.job.recordingId])).length).toBe(1);
    expect((await q('SELECT 1 FROM generation_provenance gp JOIN rights_subjects s ON s.id = gp.subject_id WHERE s.work_id = $1', [done.job.workId])).length).toBeGreaterThanOrEqual(1);
    expect((await q("SELECT 1 FROM creative_contributions c JOIN rights_subjects s ON s.id = c.subject_id WHERE s.recording_id = $1 AND c.creation_mode <> 'ai_generated'", [done.job.recordingId])).length).toBe(0);

    const recSubject = (await q<{ id: string }>('SELECT id FROM rights_subjects WHERE recording_id = $1', [done.job.recordingId]))[0].id;
    const c = (await post(mgr, '/rights/clearances', { subjectId: recSubject, intendedUse: intended }).expect(200)).body;
    expect(c.outcome).toBe('BLOCKED');
    const codes = c.findings.map((f: { code: string }) => f.code);
    expect(codes).toEqual(expect.arrayContaining(['simulated_output', 'provider_commercial_use_unconfirmed']));
    await post(me, `/rights/clearances/${c.id}/review`, { decision: 'approve', comment: 'trying anyway' }).expect(409);
    const after = (await detail(me, id)).rights.catalogue;
    expect(after.every((x: { humanApproved: boolean }) => !x.humanApproved)).toBe(true);
  });
});
