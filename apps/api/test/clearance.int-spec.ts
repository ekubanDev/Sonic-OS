import { createHash, randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { AppError } from '../src/common/errors';
import { ClientMeta } from '../src/common/request-context';
import { ClearanceService } from '../src/modules/clearance/clearance.service';
import { IntendedUse } from '../src/modules/clearance/policy';
import { OriginalityService } from '../src/modules/originality/originality.service';
import { authFor } from './support/auth';
import { createTestApp, inviteMember, signUp, TestApp } from './support/app';
import { appPool, asApp, ownerPool } from './support/db';

const client: ClientMeta = { ip: '127.0.0.1', userAgent: 'jest' };
const USE: IntendedUse = { uses: ['streaming'], territories: ['WORLD'], from: '2026-12-01', to: null, commercial: true };
const sha = () => createHash('sha256').update(randomBytes(16)).digest();

describe('Rights clearance (integration)', () => {
  let t: TestApp;
  let owner: Pool;
  let app: Pool;
  let svc: ClearanceService;
  let orig: OriginalityService;
  let ctx: Awaited<ReturnType<typeof authFor>>;        // workspace owner (rights:review + releases:authorize)
  let creatorCtx: typeof ctx;                          // no rights:review, no releases:authorize
  let rivalCtx: typeof ctx;
  let selfHolder: string;

  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);
  const reject = async (p: Promise<unknown>) => (await p.then(() => { throw new Error('expected rejection'); }, (e) => e)) as AppError;
  const asApplication = <T>(c: typeof ctx, fn: Parameters<typeof asApp<T>>[2]) => asApp(app, { userId: c.userId, tenantId: c.tenantId! }, fn, true);

  /** A recording (linked to a work) with every rights subject fully evidenced. Returns ids. */
  async function evidencedRecording(c: typeof ctx, title: string) {
    const [w] = await q<{ id: string }>('INSERT INTO musical_works (tenant_id, title) VALUES ($1, $2) RETURNING id', [c.tenantId, `${title} (work)`]);
    const [r] = await q<{ id: string }>('INSERT INTO recordings (tenant_id, title, work_id) VALUES ($1, $2, $3) RETURNING id', [c.tenantId, title, w.id]);
    const [ws] = await q<{ id: string }>("INSERT INTO rights_subjects (tenant_id, subject_kind, work_id) VALUES ($1, 'work', $2) RETURNING id", [c.tenantId, w.id]);
    const [rs] = await q<{ id: string }>("INSERT INTO rights_subjects (tenant_id, subject_kind, recording_id) VALUES ($1, 'recording', $2) RETURNING id", [c.tenantId, r.id]);
    for (const [subject, right] of [[ws.id, 'composition'], [rs.id, 'recording']]) {
      await q(`INSERT INTO ownership_claims (tenant_id, subject_id, right_type, holder_id, share_bp, basis, status, verified_by, verified_at)
               VALUES ($1, $2, $3, $4, 10000, 'authorship', 'verified', $5, now())`, [c.tenantId, subject, right, selfHolder, c.userId]);
      await q("INSERT INTO evidence_records (tenant_id, evidence_kind, subject_id, title, content_sha256) VALUES ($1, 'contract', $2, 'Assignment', $3)", [c.tenantId, subject, sha()]);
      await orig.run(c, subject, null, client);
    }
    return { recordingId: r.id, workId: w.id, recordingSubject: rs.id, workSubject: ws.id };
  }
  const clearBoth = async (x: Awaited<ReturnType<typeof evidencedRecording>>) => {
    for (const s of [x.workSubject, x.recordingSubject]) {
      const c = await svc.evaluate(ctx, s, USE, client);
      expect(c.outcome).toBe('ELIGIBLE');
      await svc.review(ctx, c.id, 'approve', null, client);
    }
  };
  const release = async (recordingIds: string[], status = 'in_review') => {
    const [rel] = await q<{ id: string }>("INSERT INTO releases (tenant_id, title, release_type) VALUES ($1, 'EP', 'ep') RETURNING id", [ctx.tenantId]);
    for (const [i, id] of recordingIds.entries()) await q('INSERT INTO release_tracks (tenant_id, release_id, position, recording_id) VALUES ($1, $2, $3, $4)', [ctx.tenantId, rel.id, i + 1, id]);
    if (status !== 'draft') await q('UPDATE releases SET status = $2 WHERE id = $1', [rel.id, status]);
    return rel.id;
  };

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
    app = appPool();
    svc = t.app.get(ClearanceService);
    orig = t.app.get(OriginalityService);
    const me = await signUp(t, 'clrowner', 'Clearance Label');
    ctx = await authFor(t, me);
    creatorCtx = await authFor(t, await inviteMember(t, me, 'creator', 'clrcreator'));
    rivalCtx = await authFor(t, await signUp(t, 'clrrival', 'Rival Clearance'));
    [{ id: selfHolder }] = await q<{ id: string }>("INSERT INTO rights_holders (tenant_id, holder_type, legal_name, is_self) VALUES ($1, 'company', 'Clearance Label Ltd', true) RETURNING id", [ctx.tenantId]);
  }, 60_000);
  afterAll(async () => {
    await t.close();
    await owner.end();
    await app.end();
  });

  it('evaluates deterministically against the current revision, citing policy version and an evidence fingerprint; re-running is idempotent', async () => {
    const x = await evidencedRecording(ctx, 'Clean Recording');
    const c = await svc.evaluate(ctx, x.recordingSubject, USE, client);
    expect(c).toMatchObject({ outcome: 'ELIGIBLE', policyVersion: 'clearance-policy/1.0.0', status: 'current', humanApproved: false, findings: [] });
    expect(c.evidenceFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(c.explanation).toMatch(/not a legal opinion/);
    const [{ rights_revision }] = await q<{ rights_revision: string }>('SELECT rights_revision FROM rights_subjects WHERE id = $1', [x.recordingSubject]);
    expect(c.subjectRevision).toBe(rights_revision);
    expect((await svc.evaluate(ctx, x.recordingSubject, USE, client)).id).toBe(c.id); // unchanged evidence → same clearance
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM rights_clearances WHERE subject_id = $1', [x.recordingSubject]))[0].n).toBe(1);
  });

  it('a BLOCKED outcome lists its blocking findings with the records relied on', async () => {
    const x = await evidencedRecording(ctx, 'Disputed Recording');
    await asApplication(ctx, (c) => c.query("INSERT INTO rights_disputes (tenant_id, subject_id, reason) VALUES ($1, $2, 'A co-writer disputes authorship')", [ctx.tenantId, x.recordingSubject]));
    const c = await svc.evaluate(ctx, x.recordingSubject, USE, client);
    expect(c.outcome).toBe('BLOCKED');
    expect(c.findings[0]).toMatchObject({ code: 'open_dispute', severity: 'BLOCK', refs: [expect.any(String)] });
    expect(c.explanation).toMatch(/Blocked by 1 finding/);
  });

  describe('human review', () => {
    it('only a human decision makes a clearance "approved"; the engine never does', async () => {
      const x = await evidencedRecording(ctx, 'Reviewed Recording');
      const c = await svc.evaluate(ctx, x.recordingSubject, USE, client);
      expect(c.humanApproved).toBe(false);
      expect((await svc.queue(ctx, 100)).map((i) => i.id)).toContain(c.id);
      const approved = await svc.review(ctx, c.id, 'approve', 'Reviewed contract and claims', client);
      expect(approved).toMatchObject({ humanApproved: true, latestReview: { decision: 'approve', reviewedBy: ctx.userId } });
      expect((await svc.queue(ctx, 100)).map((i) => i.id)).not.toContain(c.id);
    });

    it('a BLOCKED clearance can never be approved; rejecting needs a reason', async () => {
      const x = await evidencedRecording(ctx, 'Blocked For Review');
      await asApplication(ctx, (c) => c.query("INSERT INTO rights_disputes (tenant_id, subject_id, reason) VALUES ($1, $2, 'dispute')", [ctx.tenantId, x.recordingSubject]));
      const c = await svc.evaluate(ctx, x.recordingSubject, USE, client);
      const err = await reject(svc.review(ctx, c.id, 'approve', 'looks fine to me', client));
      expect(err.getStatus()).toBe(409);
      expect(err.message).toMatch(/BLOCKED clearance cannot be approved/);
      expect((await reject(svc.review(ctx, c.id, 'reject', null, client))).getStatus()).toBe(400);
      expect((await svc.review(ctx, c.id, 'reject', 'Confirmed: do not release', client)).latestReview?.decision).toBe('reject');
    });

    it('is tenant-isolated: another workspace cannot evaluate, read, review or queue it', async () => {
      const x = await evidencedRecording(ctx, 'Private Clearance');
      const c = await svc.evaluate(ctx, x.recordingSubject, USE, client);
      expect((await reject(svc.evaluate(rivalCtx, x.recordingSubject, USE, client))).getStatus()).toBe(404);
      expect((await reject(svc.get(rivalCtx, c.id))).getStatus()).toBe(404);
      expect((await reject(svc.review(rivalCtx, c.id, 'approve', null, client))).getStatus()).toBe(404);
      expect(JSON.stringify(await svc.queue(rivalCtx, 100))).not.toContain(c.id);
    });
  });

  describe('invalidation when material evidence changes', () => {
    it('any rights change marks the current clearance stale in the database; the approval no longer counts; re-review is refused', async () => {
      const x = await evidencedRecording(ctx, 'Soon Stale');
      const c = await svc.review(ctx, (await svc.evaluate(ctx, x.recordingSubject, USE, client)).id, 'approve', null, client);
      expect(c.humanApproved).toBe(true);

      await asApplication(ctx, (cl) => cl.query("INSERT INTO sample_declarations (tenant_id, subject_id, declaration_kind, source_title) VALUES ($1, $2, 'sample', 'Uncleared Break')", [ctx.tenantId, x.recordingSubject]));
      const after = await svc.get(ctx, c.id);
      expect(after).toMatchObject({ status: 'stale', humanApproved: false });
      expect((await reject(svc.review(ctx, c.id, 'approve', null, client))).message).toMatch(/only a current clearance can be reviewed/);
      expect((await svc.forSubject(ctx, x.recordingSubject)).current).toBeNull();
      expect((await svc.queue(ctx, 100)).find((i) => i.id === c.id)?.status).toBe('stale');

      const fresh = await svc.evaluate(ctx, x.recordingSubject, USE, client);
      expect(fresh).toMatchObject({ outcome: 'BLOCKED', status: 'current' });
      expect(fresh.findings.map((f) => f.code)).toContain('unlicensed_sample');
      expect(fresh.latestReview).toBeNull(); // approvals do not carry over
    });

    it.each([
      ['an ownership claim', "INSERT INTO ownership_claims (tenant_id, subject_id, right_type, holder_id, share_bp, basis) VALUES ($1, $2, 'recording', $3, 100, 'other')"],
      ['a contribution', "INSERT INTO creative_contributions (tenant_id, subject_id, holder_id, contribution_role) VALUES ($1, $2, $3, 'producer')"],
      ['a grant', "INSERT INTO rights_grants (tenant_id, subject_id, right_type, licensor_holder_id, usage_scope, valid_from) VALUES ($1, $2, 'recording', $3, '{streaming}', '2026-01-01')"],
    ])('%s invalidates the clearance', async (_label, sql) => {
      const x = await evidencedRecording(ctx, `Invalidate ${_label}`);
      const c = await svc.evaluate(ctx, x.recordingSubject, USE, client);
      await asApplication(ctx, (cl) => cl.query(sql, [ctx.tenantId, x.recordingSubject, selfHolder]));
      expect((await svc.get(ctx, c.id)).status).toBe('stale');
    });

    it('evidence, agreement and consent changes invalidate too (via holder links)', async () => {
      const x = await evidencedRecording(ctx, 'Holder Linked');
      const c = await svc.evaluate(ctx, x.recordingSubject, USE, client);
      await asApplication(ctx, (cl) => cl.query(
        `INSERT INTO license_agreements (tenant_id, agreement_type, title, counterparty_holder_id, effective_from) VALUES ($1, 'publishing', 'Deal', $2, '2026-01-01')`, [ctx.tenantId, selfHolder]));
      expect((await svc.get(ctx, c.id)).status).toBe('stale'); // the self holder owns claims on this subject
    });

    it('reevaluateStale recomputes invalidated clearances with their original intended use', async () => {
      const x = await evidencedRecording(ctx, 'Auto Reevaluate');
      const c = await svc.evaluate(ctx, x.recordingSubject, { ...USE, territories: ['GH'] }, client);
      await asApplication(ctx, (cl) => cl.query("INSERT INTO rights_disputes (tenant_id, subject_id, reason) VALUES ($1, $2, 'x')", [ctx.tenantId, x.recordingSubject]));
      expect((await svc.reevaluateStale(ctx, client)).reevaluated).toBeGreaterThanOrEqual(1);
      const now = (await svc.forSubject(ctx, x.recordingSubject)).current!;
      expect(now.id).not.toBe(c.id);
      expect(now).toMatchObject({ outcome: 'BLOCKED', intendedUse: { territories: ['GH'] } });
    });

    it('the database refuses to store a decision computed against an out-of-date revision', async () => {
      const x = await evidencedRecording(ctx, 'Race');
      await expect(asApplication(ctx, (cl) => cl.query(
        `INSERT INTO rights_clearances (tenant_id, subject_id, intended_use, outcome, policy_version, subject_revision, evidence_fingerprint, findings, explanation)
         VALUES ($1, $2, '{}', 'ELIGIBLE', 'x', 0, $3, '[]', 'forged')`, [ctx.tenantId, x.recordingSubject, sha()]))).rejects.toThrow(/rights data changed during evaluation/);
    });

    it('clearances and reviews are insert-only for the application role', async () => {
      const x = await evidencedRecording(ctx, 'Immutable');
      const c = await svc.evaluate(ctx, x.recordingSubject, USE, client);
      await expect(asApplication(ctx, (cl) => cl.query("UPDATE rights_clearances SET outcome = 'ELIGIBLE' WHERE id = $1", [c.id]))).rejects.toThrow(/permission denied/);
      await expect(asApplication(ctx, (cl) => cl.query('DELETE FROM rights_clearances WHERE id = $1', [c.id]))).rejects.toThrow(/permission denied/);
      await expect(asApplication(ctx, (cl) => cl.query("UPDATE rights_clearances SET status = 'current' WHERE id = $1", [c.id]))).resolves.toBeDefined(); // no-op on a current row
      await svc.review(ctx, c.id, 'approve', null, client);
      await expect(asApplication(ctx, (cl) => cl.query("UPDATE clearance_reviews SET decision = 'approve'"))).rejects.toThrow(/permission denied/);
    });
  });

  describe('release authorisation (separate, human, guarded in the database)', () => {
    it('refuses a release whose recording or work lacks a current, human-approved, non-blocked clearance', async () => {
      const x = await evidencedRecording(ctx, 'Not Ready');
      const rel = await release([x.recordingId]);
      expect((await reject(svc.authorizeRelease(ctx, rel, client))).message).toMatch(/has no current clearance/);

      const rc = await svc.evaluate(ctx, x.recordingSubject, USE, client);
      expect((await reject(svc.authorizeRelease(ctx, rel, client))).message).toMatch(/no human approval/);   // engine ELIGIBLE is not enough
      await svc.review(ctx, rc.id, 'approve', null, client);
      expect((await reject(svc.authorizeRelease(ctx, rel, client))).message).toMatch(/"Not Ready \(work\)"|work|has no current clearance/); // the work is not cleared yet
    });

    it('authorises when the recording and its work are each cleared and approved; records who and when', async () => {
      const x = await evidencedRecording(ctx, 'Ready');
      await clearBoth(x);
      const rel = await release([x.recordingId]);
      expect(await svc.authorizeRelease(ctx, rel, client)).toEqual({ status: 'authorized' });
      const [row] = await q<{ status: string; authorized_by: string; authorized_at: Date }>('SELECT status, authorized_by, authorized_at FROM releases WHERE id = $1', [rel]);
      expect(row).toMatchObject({ status: 'authorized', authorized_by: ctx.userId });
      expect(row.authorized_at).toBeInstanceOf(Date);
      expect((await q<{ action: string }>("SELECT action FROM audit_events WHERE target_id = $1 AND action = 'release.authorized'", [rel])).length).toBe(1);
      expect((await reject(svc.authorizeRelease(ctx, rel, client))).getStatus()).toBe(409); // not in review any more
    });

    it('the permission is re-checked INSIDE the database: a creator cannot authorise even if the API layer forgot to check', async () => {
      const x = await evidencedRecording(ctx, 'Creator Attempt');
      await clearBoth(x);
      const rel = await release([x.recordingId]);
      const err = await reject(svc.authorizeRelease(creatorCtx, rel, client));
      expect(err.getStatus()).toBe(403);
      expect(err.message).toMatch(/releases:authorize is required/);
      expect((await q<{ status: string }>('SELECT status FROM releases WHERE id = $1', [rel]))[0].status).toBe('in_review');
    });

    it('a later rights change, a later rejection, a BLOCKED outcome, a draft release or an empty release all stop authorisation', async () => {
      const stale = await evidencedRecording(ctx, 'Went Stale');
      await clearBoth(stale);
      const relStale = await release([stale.recordingId]);
      await asApplication(ctx, (cl) => cl.query("INSERT INTO rights_disputes (tenant_id, subject_id, reason) VALUES ($1, $2, 'late dispute')", [ctx.tenantId, stale.recordingSubject]));
      expect((await reject(svc.authorizeRelease(ctx, relStale, client))).message).toMatch(/no current clearance/);

      const rejected = await evidencedRecording(ctx, 'Rejected Later');
      await clearBoth(rejected);
      const rc = (await svc.forSubject(ctx, rejected.recordingSubject)).current!;
      await svc.review(ctx, rc.id, 'reject', 'Second thoughts', client);   // LATEST review wins
      expect((await reject(svc.authorizeRelease(ctx, await release([rejected.recordingId]), client))).message).toMatch(/no human approval/);

      const draft = await evidencedRecording(ctx, 'Draft Release');
      await clearBoth(draft);
      expect((await reject(svc.authorizeRelease(ctx, await release([draft.recordingId], 'draft'), client))).message).toMatch(/only releases in review/);
      expect((await reject(svc.authorizeRelease(ctx, await release([]), client))).message).toMatch(/at least one track/);
    });

    it('another workspace cannot authorise this release', async () => {
      const x = await evidencedRecording(ctx, 'Cross Tenant Release');
      await clearBoth(x);
      expect((await reject(svc.authorizeRelease(rivalCtx, await release([x.recordingId]), client))).getStatus()).toBe(404);
    });

    it('release_authorize is the only route: the app role cannot set the status itself', async () => {
      const rel = await release([]);
      await expect(asApplication(ctx, (cl) => cl.query("UPDATE releases SET status = 'authorized', authorized_by = $2, authorized_at = now() WHERE id = $1", [rel, ctx.userId]))).rejects.toThrow(/permission denied/);
      const { rows } = await owner.query("SELECT has_function_privilege('public', 'release_assert_cleared(uuid,text,uuid,text)', 'EXECUTE') AS pub, has_function_privilege('sonic_app', 'release_assert_cleared(uuid,text,uuid,text)', 'EXECUTE') AS app");
      expect(rows[0]).toEqual({ pub: false, app: false });
    });
  });
});
