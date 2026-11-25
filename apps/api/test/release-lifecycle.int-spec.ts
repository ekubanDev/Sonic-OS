/**
 * Module 04 / Step 0: release authorization lifecycle, rights dependency tracking, the commercial
 * gate, remediation and the transactional outbox. Real PostgreSQL; nothing is mocked except where
 * a failure has to be injected into the outbox consumer.
 */
import { createHash, randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { AppError } from '../src/common/errors';
import { ClientMeta } from '../src/common/request-context';
import { ClearanceService } from '../src/modules/clearance/clearance.service';
import { IntendedUse } from '../src/modules/clearance/policy';
import { OriginalityService } from '../src/modules/originality/originality.service';
import { OutboxService } from '../src/modules/outbox/outbox.service';
import { authFor } from './support/auth';
import { bearer, createTestApp, inviteMember, Session, signUp, TestApp } from './support/app';
import { appPool, asApp, ownerPool } from './support/db';

const client: ClientMeta = { ip: '127.0.0.1', userAgent: 'jest' };
const USE: IntendedUse = { uses: ['streaming'], territories: ['WORLD'], from: '2026-12-01', to: null, commercial: true };
const sha = () => createHash('sha256').update(randomBytes(16)).digest();

type Ctx = Awaited<ReturnType<typeof authFor>>;
type Item = { recordingId: string; workId: string; recordingSubject: string; workSubject: string };

describe('Release authorization lifecycle (integration)', () => {
  let t: TestApp;
  let owner: Pool;
  let app: Pool;
  let svc: ClearanceService;
  let orig: OriginalityService;
  let outbox: OutboxService;
  let me: Session;
  let ctx: Ctx;          // owner: rights:review + releases:authorize
  let creatorCtx: Ctx;   // no releases:authorize
  let viewer: Session;
  let rivalMe: Session;
  let rivalCtx: Ctx;
  let selfHolder: string;

  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);
  const fail = async (p: Promise<unknown>) => (await p.then(() => { throw new Error('expected rejection'); }, (e) => e)) as AppError;
  const asUser = <T>(c: Ctx, fn: Parameters<typeof asApp<T>>[2]) => asApp(app, { userId: c.userId, tenantId: c.tenantId! }, fn, true);

  async function evidencedRecording(title: string): Promise<Item> {
    const [w] = await q<{ id: string }>('INSERT INTO musical_works (tenant_id, title) VALUES ($1, $2) RETURNING id', [ctx.tenantId, `${title} (work)`]);
    const [r] = await q<{ id: string }>('INSERT INTO recordings (tenant_id, title, work_id) VALUES ($1, $2, $3) RETURNING id', [ctx.tenantId, title, w.id]);
    const [ws] = await q<{ id: string }>("INSERT INTO rights_subjects (tenant_id, subject_kind, work_id) VALUES ($1, 'work', $2) RETURNING id", [ctx.tenantId, w.id]);
    const [rs] = await q<{ id: string }>("INSERT INTO rights_subjects (tenant_id, subject_kind, recording_id) VALUES ($1, 'recording', $2) RETURNING id", [ctx.tenantId, r.id]);
    for (const [subject, right] of [[ws.id, 'composition'], [rs.id, 'recording']]) {
      await q(`INSERT INTO ownership_claims (tenant_id, subject_id, right_type, holder_id, share_bp, basis, status, verified_by, verified_at)
               VALUES ($1, $2, $3, $4, 10000, 'authorship', 'verified', $5, now())`, [ctx.tenantId, subject, right, selfHolder, ctx.userId]);
      await q("INSERT INTO evidence_records (tenant_id, evidence_kind, subject_id, title, content_sha256) VALUES ($1, 'contract', $2, 'Assignment', $3)", [ctx.tenantId, subject, sha()]);
      await orig.run(ctx, subject, null, client);
    }
    return { recordingId: r.id, workId: w.id, recordingSubject: rs.id, workSubject: ws.id };
  }
  /** Assessments record the rights revision they ran at; re-run after fixtures change rights data. */
  const reassess = async (x: Item) => { for (const s of [x.workSubject, x.recordingSubject]) await orig.run(ctx, s, null, client); };
  const clear = async (x: Item, use: IntendedUse = USE) => {
    for (const s of [x.workSubject, x.recordingSubject]) {
      const c = await svc.evaluate(ctx, s, use, client);
      expect({ outcome: c.outcome, findings: c.findings.map((f) => f.code) }).toEqual({ outcome: 'ELIGIBLE', findings: [] });
      await svc.review(ctx, c.id, 'approve', null, client);
    }
  };
  const release = async (recordingIds: string[], status = 'in_review') => {
    const [rel] = await q<{ id: string }>("INSERT INTO releases (tenant_id, title, release_type) VALUES ($1, 'Lifecycle EP', 'ep') RETURNING id", [ctx.tenantId]);
    for (const [i, id] of recordingIds.entries()) await q('INSERT INTO release_tracks (tenant_id, release_id, position, recording_id) VALUES ($1, $2, $3, $4)', [ctx.tenantId, rel.id, i + 1, id]);
    if (status !== 'draft') await q('UPDATE releases SET status = $2 WHERE id = $1', [rel.id, status]);
    return rel.id;
  };
  /** A fully cleared recording on an AUTHORIZED release. */
  async function authorizedRelease(title: string) {
    const x = await evidencedRecording(title);
    await clear(x);
    const rel = await release([x.recordingId]);
    await svc.authorizeRelease(ctx, rel, client);
    return { x, rel };
  }
  const relRow = async (rel: string) => (await q<{ status: string; authorization_id: string | null; distribution_status: string }>('SELECT status, authorization_id, distribution_status FROM releases WHERE id = $1', [rel]))[0];
  const auths = (rel: string) => q<{ id: string; status: string; invalidation_reason: string | null }>('SELECT id, status, invalidation_reason FROM release_authorizations WHERE release_id = $1 ORDER BY authorized_at', [rel]);
  const events = (rel: string, type?: string) => q<{ event_type: string; payload: Record<string, unknown>; status: string }>(
    'SELECT event_type, payload, status FROM outbox_events WHERE aggregate_id = $1 AND ($2::text IS NULL OR event_type = $2) ORDER BY created_at', [rel, type ?? null]);
  const requestOp = (c: Ctx, rel: string, kind = 'distribution') => asUser(c, async (cl) => (await cl.query('SELECT release_request_commercial_operation($1, $2) AS id', [rel, kind])).rows[0].id as string);
  const completeOp = (c: Ctx, op: string) => asUser(c, async (cl) => (await cl.query('SELECT release_complete_commercial_operation($1) AS r', [op])).rows[0].r as string);

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
    app = appPool();
    svc = t.app.get(ClearanceService);
    orig = t.app.get(OriginalityService);
    outbox = t.app.get(OutboxService);
    me = await signUp(t, 'lcowner', 'Lifecycle Label');
    ctx = await authFor(t, me);
    creatorCtx = await authFor(t, await inviteMember(t, me, 'creator', 'lccreator'));
    viewer = await inviteMember(t, me, 'viewer', 'lcviewer');
    rivalMe = await signUp(t, 'lcrival', 'Rival Lifecycle');
    rivalCtx = await authFor(t, rivalMe);
    [{ id: selfHolder }] = await q<{ id: string }>("INSERT INTO rights_holders (tenant_id, holder_type, legal_name, is_self) VALUES ($1, 'company', 'Lifecycle Label Ltd', true) RETURNING id", [ctx.tenantId]);
  }, 60_000);
  afterAll(async () => {
    await t.close();
    await owner.end();
    await app.end();
  });

  describe('authorization history', () => {
    it('records who authorized, when, and the exact clearances (recording AND work) the decision relied on', async () => {
      const { x, rel } = await authorizedRelease('History One');
      const [a] = await auths(rel);
      expect(a.status).toBe('active');
      const row = await relRow(rel);
      expect(row).toMatchObject({ status: 'authorized', authorization_id: a.id });
      const basis = await q<{ subject_id: string; clearance_id: string }>('SELECT subject_id, clearance_id FROM release_authorization_basis WHERE authorization_id = $1', [a.id]);
      expect(basis.map((b) => b.subject_id).sort()).toEqual([x.recordingSubject, x.workSubject].sort());
      for (const b of basis) expect((await q<{ status: string }>('SELECT status FROM rights_clearances WHERE id = $1', [b.clearance_id]))[0].status).toBe('current');
      expect((await events(rel, 'release.authorized')).length).toBe(1);

      const api = (await t.http.get(`/api/v1/catalogue/releases/${rel}/authorizations`).set(...bearer(me)).expect(200)).body;
      expect(api).toHaveLength(1);
      expect(api[0]).toMatchObject({ id: a.id, status: 'active', authorizedBy: ctx.userId });
      expect(api[0].basis).toHaveLength(2);
      expect((await t.http.get(`/api/v1/catalogue/releases/${rel}`).set(...bearer(me)).expect(200)).body).toMatchObject({ status: 'authorized', authorizationId: a.id, distributionStatus: 'not_distributed', remediationOpen: false });
    });
  });

  describe('every rights or catalogue change that affects eligibility invalidates the authorization', () => {
    interface Case { name: string; reason: string; prepare?: (x: Item) => Promise<unknown>; cause: (x: Item, prep: unknown) => Promise<unknown> }
    const cases: Case[] = [
      { name: 'an unresolved dispute is opened', reason: 'rights_changed',
        cause: (x) => q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'Producer contests the split', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]) },
      { name: 'an ownership claim is withdrawn', reason: 'rights_changed',
        cause: (x) => q("UPDATE ownership_claims SET status = 'withdrawn' WHERE subject_id = $1", [x.workSubject]) },
      { name: 'a rights holder tied to the item is archived', reason: 'rights_changed',
        prepare: async (x) => {
          const [h] = await q<{ id: string }>("INSERT INTO rights_holders (tenant_id, holder_type, legal_name) VALUES ($1, 'person', $2) RETURNING id", [ctx.tenantId, `Contributor ${randomBytes(3).toString('hex')}`]);
          await q("INSERT INTO ownership_claims (tenant_id, subject_id, right_type, holder_id, share_bp, basis, status) VALUES ($1, $2, 'recording', $3, 100, 'other', 'withdrawn')", [ctx.tenantId, x.recordingSubject, h.id]);
          return h.id;
        },
        cause: (_x, h) => q("UPDATE rights_holders SET status = 'archived' WHERE id = $1", [h]) },
      { name: 'the lyrics change (new composition version)', reason: 'rights_changed',
        cause: (x) => q("INSERT INTO composition_versions (tenant_id, work_id, lyrics) VALUES ($1, $2, 'A brand new verse')", [ctx.tenantId, x.workId]) },
      { name: 'the recording is re-pointed at a different composition', reason: 'rights_changed',
        cause: async (x) => {
          const [w2] = await q<{ id: string }>("INSERT INTO musical_works (tenant_id, title) VALUES ($1, 'Another work') RETURNING id", [ctx.tenantId]);
          await q('UPDATE recordings SET work_id = $2 WHERE id = $1', [x.recordingId, w2.id]);
        } },
      { name: 'a new recording version (different audio) is added', reason: 'rights_changed',
        prepare: async (x) => {
          const [a] = await q<{ id: string }>("INSERT INTO media_assets (tenant_id, name, asset_kind, recording_id) VALUES ($1, 'master.wav', 'audio', $2) RETURNING id", [ctx.tenantId, x.recordingId]);
          const [v] = await q<{ id: string }>(`INSERT INTO media_asset_versions (tenant_id, asset_id, object_key, sha256, size_bytes, declared_mime, status, detected_mime, verified_at)
              VALUES ($1, $2, $3, $4, 10, 'audio/wav', 'verified', 'audio/wav', now()) RETURNING id`, [ctx.tenantId, a.id, `assets/t/${ctx.tenantId}/${randomBytes(6).toString('hex')}`, sha()]);
          return v.id;
        },
        cause: (x, v) => q("INSERT INTO recording_versions (tenant_id, recording_id, version_kind, media_asset_version_id) VALUES ($1, $2, 'master', $3)", [ctx.tenantId, x.recordingId, v]) },
      { name: 'a media file for the recording becomes verified', reason: 'rights_changed',
        prepare: async (x) => {
          const [a] = await q<{ id: string }>("INSERT INTO media_assets (tenant_id, name, asset_kind, recording_id) VALUES ($1, 'late.wav', 'audio', $2) RETURNING id", [ctx.tenantId, x.recordingId]);
          const [v] = await q<{ id: string }>(`INSERT INTO media_asset_versions (tenant_id, asset_id, object_key, sha256, size_bytes, declared_mime) VALUES ($1, $2, $3, $4, 10, 'audio/wav') RETURNING id`,
            [ctx.tenantId, a.id, `quarantine/t/${ctx.tenantId}/${randomBytes(6).toString('hex')}`, sha()]);
          return v.id;
        },
        cause: (_x, v) => q("UPDATE media_asset_versions SET status = 'verified', detected_mime = 'audio/wav', verified_at = now() WHERE id = $1", [v]) },
      { name: 'the clearance is re-evaluated with a different intended use', reason: 'clearance_superseded',
        cause: (x) => svc.evaluate(ctx, x.recordingSubject, { ...USE, territories: ['GH'] }, client) },
      { name: 'a reviewer rejects a clearance they (or someone) approved before', reason: 'approval_withdrawn',
        cause: async (x) => {
          const [c] = await q<{ id: string }>("SELECT id FROM rights_clearances WHERE subject_id = $1 AND status = 'current'", [x.recordingSubject]);
          await svc.review(ctx, c.id, 'reject', 'Found a problem after approval', client);
        } },
      { name: 'an originality assessment returns an adverse finding after clearance', reason: 'rights_changed',
        cause: async (x) => {
          const [rev] = await q<{ r: string }>('SELECT rights_revision AS r FROM rights_subjects WHERE id = $1', [x.recordingSubject]);
          const [a] = await q<{ id: string }>("INSERT INTO originality_assessments (tenant_id, subject_id, status, subject_revision, completed_at) VALUES ($1, $2, 'completed', $3, now()) RETURNING id", [ctx.tenantId, x.recordingSubject, rev.r]);
          await q("INSERT INTO originality_results (tenant_id, assessment_id, method, method_version, reference_corpus_label, finding, summary) VALUES ($1, $2, 'lyrics_similarity', '1', 'test corpus', 'high_similarity', 'Overlaps an existing work')", [ctx.tenantId, a.id]);
        } },
    ];

    it.each(cases)('$name', async ({ name, prepare, cause, reason }) => {
      const x = await evidencedRecording(`Dep ${name.slice(0, 20)}`);
      const prep = await prepare?.(x);
      if (prepare) await reassess(x);
      await clear(x);
      const rel = await release([x.recordingId]);
      await svc.authorizeRelease(ctx, rel, client);
      expect((await relRow(rel)).status).toBe('authorized');

      await cause(x, prep);

      expect(await relRow(rel)).toMatchObject({ status: 'suspended', authorization_id: null });
      const [a] = await auths(rel);
      expect(a).toMatchObject({ status: 'invalidated', invalidation_reason: reason });   // history preserved, never deleted
      const ev = await events(rel, 'release.authorization_invalidated');
      expect(ev).toHaveLength(1);
      expect(ev[0].payload).toMatchObject({ reason, newStatus: 'suspended', remediation: false });
    });

    it('control: a NON-adverse originality finding does not invalidate', async () => {
      const { x, rel } = await authorizedRelease('Benign Finding');
      const [rev] = await q<{ r: string }>('SELECT rights_revision AS r FROM rights_subjects WHERE id = $1', [x.recordingSubject]);
      const [a] = await q<{ id: string }>("INSERT INTO originality_assessments (tenant_id, subject_id, status, subject_revision, completed_at) VALUES ($1, $2, 'completed', $3, now()) RETURNING id", [ctx.tenantId, x.recordingSubject, rev.r]);
      await q("INSERT INTO originality_results (tenant_id, assessment_id, method, method_version, reference_corpus_label, finding, summary) VALUES ($1, $2, 'lyrics_similarity', '1', 'test corpus', 'no_match_found_in_corpus', 'No match')", [ctx.tenantId, a.id]);
      expect((await relRow(rel)).status).toBe('authorized');
    });

    it('only releases that depend on the changed item are affected', async () => {
      const a = await authorizedRelease('Affected');
      const b = await authorizedRelease('Unaffected');
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, a.x.workSubject, ctx.userId]);
      expect((await relRow(a.rel)).status).toBe('suspended');
      expect((await relRow(b.rel)).status).toBe('authorized');
    });

    it('a release that includes the changed item among several tracks is suspended as a whole', async () => {
      const a = await evidencedRecording('Track A');
      const b = await evidencedRecording('Track B');
      await clear(a); await clear(b);
      const rel = await release([a.recordingId, b.recordingId]);
      await svc.authorizeRelease(ctx, rel, client);
      await q("UPDATE ownership_claims SET status = 'withdrawn' WHERE subject_id = $1", [b.recordingSubject]);
      expect((await relRow(rel)).status).toBe('suspended');
    });
  });

  describe('commercial gate: a stale or invalid authorization can never justify a commercial action', () => {
    it('allows a clean, authorized release and records the operation under that authorization', async () => {
      const { rel } = await authorizedRelease('Gate Clean');
      expect((await t.http.get(`/api/v1/catalogue/releases/${rel}/commercial-gate`).set(...bearer(me)).expect(200)).body).toEqual({ allowed: true, reasons: [] });
      const op = await requestOp(ctx, rel, 'licensing');
      const [o] = await q<{ authorization_id: string; status: string }>('SELECT authorization_id, status FROM release_commercial_operations WHERE id = $1', [op]);
      expect(o).toMatchObject({ authorization_id: (await relRow(rel)).authorization_id, status: 'requested' });
    });

    it('blocks suspended releases, with reasons, at the API and in the database', async () => {
      const { x, rel } = await authorizedRelease('Gate Suspended');
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]);
      const gate = (await t.http.get(`/api/v1/catalogue/releases/${rel}/commercial-gate`).set(...bearer(me)).expect(200)).body;
      expect(gate.allowed).toBe(false);
      expect(gate.reasons.join(' ')).toMatch(/not authorized/);
      const err = await requestOp(ctx, rel).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/commercial operation blocked/);
    });

    it('is defence in depth: even if the invalidation trigger were missing, the gate re-checks every clearance live', async () => {
      const { x, rel } = await authorizedRelease('Gate Live Check');
      await q('ALTER TABLE rights_clearances DISABLE TRIGGER rights_clearances_invalidate_releases');
      try {
        await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]);
      } finally {
        await q('ALTER TABLE rights_clearances ENABLE TRIGGER rights_clearances_invalidate_releases');
      }
      expect((await relRow(rel)).status).toBe('authorized');   // the trigger was off: the release still LOOKS authorized
      const gate = (await t.http.get(`/api/v1/catalogue/releases/${rel}/commercial-gate`).set(...bearer(me)).expect(200)).body;
      expect(gate.allowed).toBe(false);
      expect(gate.reasons.join(' ')).toMatch(/no current clearance/);
      expect((await requestOp(ctx, rel).then(() => null, (e: Error) => e))?.message).toMatch(/commercial operation blocked/);
    });

    it('a pending operation is blocked when the authorization is invalidated, and cannot complete later', async () => {
      const { x, rel } = await authorizedRelease('Gate Pending');
      const op = await requestOp(ctx, rel);
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, x.workSubject, ctx.userId]);
      expect((await q<{ status: string; blocked_reason: string }>('SELECT status, blocked_reason FROM release_commercial_operations WHERE id = $1', [op]))[0]).toMatchObject({ status: 'blocked', blocked_reason: expect.stringMatching(/authorization invalidated/) });
      expect(await completeOp(ctx, op)).toBe('blocked');
      expect((await relRow(rel)).distribution_status).toBe('not_distributed');
    });

    it('completion re-runs the gate: rights that changed between request and execution block it', async () => {
      const { x, rel } = await authorizedRelease('Gate At Completion');
      const op = await requestOp(ctx, rel);
      await q('ALTER TABLE rights_clearances DISABLE TRIGGER rights_clearances_invalidate_releases');
      try { await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]); }
      finally { await q('ALTER TABLE rights_clearances ENABLE TRIGGER rights_clearances_invalidate_releases'); }
      expect(await completeOp(ctx, op)).toBe('blocked');
      expect((await relRow(rel)).distribution_status).toBe('not_distributed');
    });

    it('requires releases:authorize', async () => {
      const { rel } = await authorizedRelease('Gate Permission');
      expect((await requestOp(creatorCtx, rel).then(() => null, (e: Error) => e))?.message).toMatch(/releases:authorize is required/);
    });

    it('the application role cannot write the ledger, the history or the lifecycle columns directly', async () => {
      const { rel } = await authorizedRelease('Gate Direct Writes');
      const [{ id: auth }] = await auths(rel);
      const attempts: [string, unknown[]][] = [
        ["INSERT INTO release_commercial_operations (tenant_id, release_id, authorization_id, kind) VALUES ($1, $2, $3, 'distribution')", [ctx.tenantId, rel, auth]],
        ["INSERT INTO release_authorizations (tenant_id, release_id, authorized_by) VALUES ($1, $2, $3)", [ctx.tenantId, rel, ctx.userId]],
        ["UPDATE release_authorizations SET status = 'invalidated' WHERE id = $1", [auth]],
        ["UPDATE releases SET distribution_status = 'distributed' WHERE id = $1", [rel]],
        ["UPDATE releases SET authorization_id = NULL WHERE id = $1", [rel]],
        ["DELETE FROM release_authorizations WHERE id = $1", [auth]],
      ];
      for (const [sql, params] of attempts) await expect(asUser(ctx, (cl) => cl.query(sql, params))).rejects.toThrow(/permission denied/);
    });

    it('the application role cannot move a release along lifecycle edges that belong to the database', async () => {
      const { rel } = await authorizedRelease('Edge Guard');
      await expect(asUser(ctx, (cl) => cl.query("UPDATE releases SET status = 'draft' WHERE id = $1", [rel]))).rejects.toThrow(/cannot move from authorized to draft/);
      const sus = await authorizedRelease('Edge Guard 2');
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, sus.x.workSubject, ctx.userId]);
      await expect(asUser(ctx, (cl) => cl.query("UPDATE releases SET status = 'authorized' WHERE id = $1", [sus.rel]))).rejects.toThrow(/permission denied|cannot move/);
      await expect(q("UPDATE releases SET status = 'authorized' WHERE id = $1", [sus.rel])).rejects.toThrow(/violates check constraint|authorization record/);   // even the owner needs an active authorization
    });
  });

  describe('previously distributed releases enter remediation', () => {
    async function distributedRelease(title: string) {
      const r = await authorizedRelease(title);
      const op = await requestOp(ctx, r.rel);
      expect(await completeOp(ctx, op)).toBe('completed');
      expect((await relRow(r.rel)).distribution_status).toBe('distributed');
      return { ...r, op };
    }

    it('a rights change after distribution opens a remediation instead of silently continuing', async () => {
      const { x, rel } = await distributedRelease('Remediate Me');
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'Takedown notice', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]);
      expect(await relRow(rel)).toMatchObject({ status: 'remediation', authorization_id: null, distribution_status: 'distributed' });
      const open = await q<{ status: string; reason: string }>("SELECT status, reason FROM release_remediations WHERE release_id = $1", [rel]);
      expect(open).toEqual([{ status: 'open', reason: 'rights_changed' }]);
      expect((await events(rel, 'release.authorization_invalidated'))[0].payload).toMatchObject({ newStatus: 'remediation', remediation: true });
      expect((await t.http.get(`/api/v1/catalogue/releases/${rel}`).set(...bearer(me)).expect(200)).body).toMatchObject({ status: 'remediation', remediationOpen: true, lastInvalidationReason: 'rights_changed' });
      expect((await t.http.get(`/api/v1/catalogue/releases/${rel}/commercial-gate`).set(...bearer(me)).expect(200)).body.allowed).toBe(false);
      await t.http.patch(`/api/v1/catalogue/releases/${rel}`).set(...bearer(me)).send({ title: 'sneaky edit' }).expect(409);
    });

    it('a licensing operation that completed also puts the release into remediation', async () => {
      const { x, rel } = await authorizedRelease('Licensed Then Disputed');
      expect(await completeOp(ctx, await requestOp(ctx, rel, 'licensing'))).toBe('completed');
      await q("UPDATE ownership_claims SET status = 'withdrawn' WHERE subject_id = $1", [x.workSubject]);
      expect((await relRow(rel)).status).toBe('remediation');
    });

    it('resuming requires a NEW clearance and a NEW human authorization; re-authorizing closes the remediation', async () => {
      const { x, rel } = await distributedRelease('Resume Me');
      const [{ id: first }] = await auths(rel);
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3) ", [ctx.tenantId, x.recordingSubject, ctx.userId]);
      await t.http.post(`/api/v1/catalogue/releases/${rel}/submit`).set(...bearer(me)).expect(200);
      expect((await relRow(rel)).status).toBe('in_review');
      // resubmission alone grants nothing
      expect((await fail(svc.authorizeRelease(ctx, rel, client))).message).toMatch(/no current clearance|BLOCKED|unresolved rights dispute/);
      // resolve the dispute, then a NEW clearance must be evaluated and approved
      await q("UPDATE rights_disputes SET status = 'resolved', resolution = 'Settled', resolved_by = $2, resolved_at = now() WHERE subject_id = $1", [x.recordingSubject, ctx.userId]);
      expect((await fail(svc.authorizeRelease(ctx, rel, client))).message).toMatch(/no current clearance/);
      await reassess(x);
      await clear(x);
      await svc.authorizeRelease(ctx, rel, client);
      const all = await auths(rel);
      expect(all.map((a) => a.status)).toEqual(['invalidated', 'active']);
      expect(all[0].id).toBe(first);                       // the old record is kept, untouched
      expect(all[1].id).not.toBe(first);
      expect((await q<{ status: string; resolution: string }>('SELECT status, resolution FROM release_remediations WHERE release_id = $1', [rel]))[0]).toEqual({ status: 'resolved', resolution: 'reauthorized' });
      expect((await t.http.get(`/api/v1/catalogue/releases/${rel}/commercial-gate`).set(...bearer(me)).expect(200)).body.allowed).toBe(true);
      // the old operation, requested under the old authorization, is not revived
      const [op] = await q<{ status: string }>("SELECT status FROM release_commercial_operations WHERE release_id = $1 ORDER BY requested_at LIMIT 1", [rel]);
      expect(op.status).toBe('completed');
    });

    it('a person can attest downstream withdrawal: needs permission and a real note, and the release stays suspended', async () => {
      const { x, rel } = await distributedRelease('Withdraw Me');
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]);
      const [{ id: rem }] = await q<{ id: string }>('SELECT id FROM release_remediations WHERE release_id = $1', [rel]);
      await t.http.post(`/api/v1/catalogue/remediations/${rem}/resolve`).set(...bearer(viewer)).send({ note: 'Taken down from the store' }).expect(403);
      await t.http.post(`/api/v1/catalogue/remediations/${rem}/resolve`).set(...bearer(me)).send({ note: 'short' }).expect(400);
      await t.http.post(`/api/v1/catalogue/remediations/${rem}/resolve`).set(...bearer(rivalMe)).send({ note: 'Taken down from the store' }).expect(404);   // another workspace
      await t.http.post(`/api/v1/catalogue/remediations/${rem}/resolve`).set(...bearer(me)).send({ note: 'Taken down from the store on request' }).expect(200);
      expect(await relRow(rel)).toMatchObject({ status: 'suspended', distribution_status: 'withdrawn' });
      await t.http.post(`/api/v1/catalogue/remediations/${rem}/resolve`).set(...bearer(me)).send({ note: 'Taken down from the store on request' }).expect(409);
      expect((await t.http.get(`/api/v1/catalogue/releases/${rel}/remediations`).set(...bearer(me)).expect(200)).body[0]).toMatchObject({ status: 'resolved', resolution: 'withdrawn_downstream' });
      expect((await events(rel, 'release.remediation_resolved')).length).toBe(1);
    });
  });

  describe('resuming a suspended (never distributed) release', () => {
    it('is possible only through resubmission, fresh clearance and a new authorization', async () => {
      const { x, rel } = await authorizedRelease('Suspended Resume');
      await q("UPDATE ownership_claims SET status = 'withdrawn' WHERE subject_id = $1", [x.workSubject]);
      expect((await relRow(rel)).status).toBe('suspended');
      await t.http.post(`/api/v1/catalogue/releases/${rel}/submit`).set(...bearer(me)).expect(200);
      expect((await fail(svc.authorizeRelease(ctx, rel, client))).getStatus()).toBe(409);
      await q(`INSERT INTO ownership_claims (tenant_id, subject_id, right_type, holder_id, share_bp, basis, status, verified_by, verified_at)
               VALUES ($1, $2, 'composition', $3, 10000, 'authorship', 'verified', $4, now())`, [ctx.tenantId, x.workSubject, selfHolder, ctx.userId]);
      await q("INSERT INTO evidence_records (tenant_id, evidence_kind, subject_id, title, content_sha256) VALUES ($1, 'contract', $2, 'New assignment', $3)", [ctx.tenantId, x.workSubject, sha()]);
      await orig.run(ctx, x.workSubject, null, client);
      await orig.run(ctx, x.recordingSubject, null, client);
      await clear(x);
      await svc.authorizeRelease(ctx, rel, client);
      expect((await auths(rel)).map((a) => a.status)).toEqual(['invalidated', 'active']);
    });
  });

  describe('concurrency: a rights change racing an authorization never leaves a stale authorization standing', () => {
    it('holds the invariant over repeated races and never deadlocks', async () => {
      for (let i = 0; i < 6; i++) {
        const x = await evidencedRecording(`Race ${i}`);
        await clear(x);
        const rel = await release([x.recordingId]);
        const results = await Promise.allSettled([
          svc.authorizeRelease(ctx, rel, client),
          q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'race', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]),
        ]);
        for (const r of results) if (r.status === 'rejected') expect((r.reason as { code?: string }).code).not.toBe('40P01');
        const bad = await q(`SELECT 1 FROM releases r JOIN release_authorization_basis b ON b.authorization_id = r.authorization_id
                              JOIN rights_clearances c ON c.id = b.clearance_id WHERE r.id = $1 AND r.status = 'authorized' AND c.status <> 'current'`, [rel]);
        expect(bad).toHaveLength(0);
        expect((await q("SELECT 1 FROM rights_disputes WHERE subject_id = $1 AND status = 'open'", [x.recordingSubject])).length).toBe(1);
        expect((await relRow(rel)).status).not.toBe('authorized');   // an open dispute exists: it must not end up authorized
      }
    }, 120_000);
  });

  describe('tenant isolation', () => {
    it('another workspace sees none of the history, remediations or operations', async () => {
      const { rel } = await authorizedRelease('Isolated');
      await requestOp(ctx, rel);
      for (const table of ['release_authorizations', 'release_authorization_basis', 'release_remediations', 'release_commercial_operations', 'outbox_events', 'notifications']) {
        const n = await asApp(app, { userId: rivalCtx.userId, tenantId: rivalCtx.tenantId! }, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
        expect({ table, n }).toEqual({ table, n: 0 });
      }
      await t.http.get(`/api/v1/catalogue/releases/${rel}/authorizations`).set(...bearer(rivalMe)).expect(404);
      await t.http.get(`/api/v1/catalogue/releases/${rel}/commercial-gate`).set(...bearer(rivalMe)).expect(404);
      await t.http.get(`/api/v1/catalogue/releases/${rel}/remediations`).set(...bearer(rivalMe)).expect(404);
      expect((await requestOp(rivalCtx, rel).then(() => null, (e: Error) => e))?.message).toMatch(/release not found/);
    });
  });

  describe('transactional outbox and notifications', () => {
    it('events commit with the change that caused them and become notifications exactly once, even if dispatched twice', async () => {
      const { x, rel } = await authorizedRelease('Outbox Once');
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]);
      await Promise.all([outbox.dispatch(200), outbox.dispatch(200)]);   // concurrent dispatchers must not double-deliver
      await outbox.dispatch(200);
      const [{ n }] = await q<{ n: number }>("SELECT count(*)::int AS n FROM notifications n JOIN outbox_events e ON e.id = n.outbox_event_id WHERE e.aggregate_id = $1 AND e.event_type = 'release.authorization_invalidated'", [rel]);
      expect(n).toBe(1);
      expect((await events(rel)).every((e) => e.status === 'delivered')).toBe(true);
      const list = (await t.http.get('/api/v1/notifications?unread=true').set(...bearer(me)).expect(200)).body as { id: string; severity: string; title: string; body: string }[];
      const mine = list.find((n) => n.title.includes('Release suspended'));
      expect(mine).toMatchObject({ severity: 'warning' });
      expect(mine!.body).toMatch(/cannot be used commercially until it is cleared again and re-authorized by a person/);
      await t.http.post(`/api/v1/notifications/${mine!.id}/read`).set(...bearer(me)).expect(200);
      expect(((await t.http.get('/api/v1/notifications?unread=true').set(...bearer(me)).expect(200)).body as { id: string }[]).some((n) => n.id === mine!.id)).toBe(false);
    });

    it('a remediation raises a CRITICAL notification', async () => {
      const { x, rel } = await authorizedRelease('Outbox Critical');
      await completeOp(ctx, await requestOp(ctx, rel));
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]);
      await outbox.dispatch(200);
      const list = (await t.http.get('/api/v1/notifications').set(...bearer(me)).expect(200)).body as { severity: string; title: string }[];
      expect(list.some((n) => n.severity === 'critical' && n.title.startsWith('Remediation needed'))).toBe(true);
    });

    it('a failing consumer retries with backoff, keeps the event, then delivers; a crashed claim is re-claimable after its lease', async () => {
      const { x, rel } = await authorizedRelease('Outbox Retry');
      await q("INSERT INTO rights_disputes (tenant_id, subject_id, reason, opened_by) VALUES ($1, $2, 'x', $3)", [ctx.tenantId, x.recordingSubject, ctx.userId]);
      await outbox.dispatch(200);   // drain everything else first
      // a fresh event for THIS release only
      await q("INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, payload, dedupe_key) VALUES ($1, 'release.authorized', 'release', $2, '{}', $3)", [ctx.tenantId, rel, `retry-${randomBytes(4).toString('hex')}`]);
      const spy = jest.spyOn(outbox as unknown as { deliver: () => Promise<void> }, 'deliver').mockRejectedValueOnce(new Error('downstream unavailable'));
      try {
        expect(await outbox.dispatch(200)).toMatchObject({ failed: 1 });
      } finally {
        spy.mockRestore();
      }
      const [pending] = await q<{ status: string; attempts: number; last_error: string; delayed: boolean }>(
        "SELECT status, attempts, last_error, available_at > now() AS delayed FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'release.authorized' AND dedupe_key LIKE 'retry-%'", [rel]);
      expect(pending).toMatchObject({ status: 'pending', attempts: 1, last_error: 'downstream unavailable', delayed: true });
      expect((await outbox.dispatch(200)).delivered).toBe(0);                       // backoff: not retried immediately
      await q("UPDATE outbox_events SET available_at = now() WHERE aggregate_id = $1 AND dedupe_key LIKE 'retry-%'", [rel]);
      // simulate a worker that claimed the event and crashed (lease still held, then expired)
      await asUser(ctx, (cl) => cl.query('SELECT * FROM outbox_claim(1, 60)'));
      await q("UPDATE outbox_events SET locked_until = now() - interval '1 second' WHERE aggregate_id = $1 AND dedupe_key LIKE 'retry-%'", [rel]);
      expect((await outbox.dispatch(200)).delivered).toBeGreaterThanOrEqual(1);
      expect((await q<{ status: string }>("SELECT status FROM outbox_events WHERE aggregate_id = $1 AND dedupe_key LIKE 'retry-%'", [rel]))[0].status).toBe('delivered');
    });

    it('an event that keeps failing becomes "dead" and stays visible', async () => {
      const { rel } = await authorizedRelease('Outbox Dead');
      await outbox.dispatch(200);
      const key = `dead-${randomBytes(4).toString('hex')}`;
      await q("INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, payload, dedupe_key, attempts) VALUES ($1, 'release.authorized', 'release', $2, '{}', $3, 7)", [ctx.tenantId, rel, key]);
      const spy = jest.spyOn(outbox as unknown as { deliver: () => Promise<void> }, 'deliver').mockRejectedValue(new Error('still down'));
      try { await outbox.dispatch(200); } finally { spy.mockRestore(); }
      expect((await q<{ status: string; attempts: number }>('SELECT status, attempts FROM outbox_events WHERE dedupe_key = $1', [key]))[0]).toEqual({ status: 'dead', attempts: 8 });
    });

    it('producers cannot enqueue the same event twice, and notifications are tenant-private and permission-gated', async () => {
      const { rel } = await authorizedRelease('Outbox Dedupe');
      const key = `once-${randomBytes(4).toString('hex')}`;
      const ins = () => asUser(ctx, (cl) => cl.query("INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, payload, dedupe_key) VALUES ($1, 'release.authorized', 'release', $2, '{}', $3)", [ctx.tenantId, rel, key]));
      await ins();
      await expect(ins()).rejects.toThrow(/duplicate key/);
      await expect(asUser(ctx, (cl) => cl.query("UPDATE outbox_events SET status = 'delivered' WHERE dedupe_key = $1", [key]))).rejects.toThrow(/permission denied/);
      await t.http.get('/api/v1/notifications').set(...bearer(viewer)).expect(403);
      expect((await t.http.get('/api/v1/notifications').set(...bearer(rivalMe)).expect(200)).body).toEqual([]);
    });
  });
});
