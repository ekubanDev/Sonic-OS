import { createHash, randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { AppError } from '../src/common/errors';
import { ClientMeta } from '../src/common/request-context';
import { OriginalityService } from '../src/modules/originality/originality.service';
import { authFor } from './support/auth';
import { createTestApp, signUp, TestApp } from './support/app';
import { appPool, asApp, ownerPool } from './support/db';

const client: ClientMeta = { ip: '127.0.0.1', userAgent: 'jest' };
const LYRICS = 'sun rises over the harbour while the drums keep calling us home and the guitar sings of every road we walked together tonight';
const sha = () => createHash('sha256').update(randomBytes(16)).digest();

describe('Originality assessments (integration)', () => {
  let t: TestApp;
  let svc: OriginalityService;
  let owner: Pool;
  let app: Pool;
  let ctx: Awaited<ReturnType<typeof authFor>>;
  let rivalCtx: typeof ctx;

  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);
  const reject = async (p: Promise<unknown>) => (await p.then(() => { throw new Error('expected rejection'); }, (e) => e)) as AppError;

  /** Work + lyrics + subject, created through the owner pool (fixtures only). */
  async function workSubject(tenantId: string, userId: string, title: string, lyrics: string | null) {
    const [w] = await q<{ id: string }>("INSERT INTO musical_works (tenant_id, title, created_by) VALUES ($1, $2, $3) RETURNING id", [tenantId, title, userId]);
    if (lyrics) await q('INSERT INTO composition_versions (tenant_id, work_id, lyrics, created_by) VALUES ($1, $2, $3, $4)', [tenantId, w.id, lyrics, userId]);
    const [s] = await q<{ id: string }>("INSERT INTO rights_subjects (tenant_id, subject_kind, work_id) VALUES ($1, 'work', $2) RETURNING id", [tenantId, w.id]);
    return { workId: w.id, subjectId: s.id };
  }

  beforeAll(async () => {
    t = await createTestApp();
    svc = t.app.get(OriginalityService);
    owner = ownerPool();
    app = appPool();
    const me = await signUp(t, 'origowner', 'Originality Label');
    const rival = await signUp(t, 'origrival', 'Rival Originality');
    ctx = await authFor(t, me);
    rivalCtx = await authFor(t, rival);
  }, 60_000);
  afterAll(async () => {
    await t.close();
    await owner.end();
    await app.end();
  });

  it('runs every check, records method/version/corpus/score per result, and never claims originality', async () => {
    await workSubject(ctx.tenantId!, ctx.userId, 'Existing Song', LYRICS.replace('harbour', 'river'));
    const { subjectId } = await workSubject(ctx.tenantId!, ctx.userId, 'New Song', LYRICS);

    const a = await svc.run(ctx, subjectId, null, client);
    expect(a.status).toBe('completed');
    const by = Object.fromEntries(a.results.map((r) => [r.method, r]));
    expect(Object.keys(by).sort()).toEqual(['audio_fingerprint', 'consent_requirements', 'duplicate_asset', 'exact_hash', 'lyrics_similarity', 'metadata_consistency', 'sample_declarations']);
    expect(['high_similarity', 'moderate_similarity']).toContain(by.lyrics_similarity.finding);
    expect(by.lyrics_similarity).toMatchObject({ methodVersion: 'shingle-jaccard-containment/1', referenceCorpusLabel: expect.stringMatching(/catalogue/) });
    expect(Number(by.lyrics_similarity.score)).toBeGreaterThan(0.5);
    expect(by.audio_fingerprint.finding).toBe('not_run');
    expect(by.exact_hash.finding).toBe('not_run'); // no files attached
    expect(a.summary?.status).toBe('findings_require_review');
    expect(a.summary?.disclaimer).toMatch(/NOT proof of originality/);
    expect(a.stale).toBe(false);
  });

  it('uses authorised corpora only; an unconfigured audio corpus is reported as not run', async () => {
    const { subjectId } = await workSubject(ctx.tenantId!, ctx.userId, 'Corpus Song', LYRICS);
    const [c] = await q<{ id: string }>("INSERT INTO reference_corpora (tenant_id, name, corpus_type, authorization_basis) VALUES ($1, 'Public-domain lyrics', 'lyrics', 'public_domain') RETURNING id", [ctx.tenantId]);
    await q("INSERT INTO reference_corpus_entries (tenant_id, corpus_id, entry_key, title, text_body) VALUES ($1, $2, 'pd1', 'Old Folk Song', $3)", [ctx.tenantId, c.id, LYRICS]);
    const a = await svc.run(ctx, subjectId, null, client);
    const lyric = a.results.filter((r) => r.method === 'lyrics_similarity');
    expect(lyric.map((r) => r.referenceCorpusLabel).join('|')).toMatch(/Public-domain lyrics/);
    expect(lyric.find((r) => r.referenceCorpusId === c.id)).toMatchObject({ finding: 'high_similarity', score: '1.0000' });
    expect(a.results.find((r) => r.method === 'audio_fingerprint')?.finding).toBe('not_run'); // no file and no audio corpus: nothing is claimed
  });

  it('exact-hash detection finds byte-identical files across catalogue items', async () => {
    const digest = sha();
    const mk = async (title: string) => {
      const { workId, subjectId } = await workSubject(ctx.tenantId!, ctx.userId, title, null);
      const [asset] = await q<{ id: string }>("INSERT INTO media_assets (tenant_id, name, asset_kind, work_id) VALUES ($1, 'file.wav', 'audio', $2) RETURNING id", [ctx.tenantId, workId]);
      await q(`INSERT INTO media_asset_versions (tenant_id, asset_id, object_key, sha256, size_bytes, declared_mime, status, detected_mime, verified_at)
               VALUES ($1, $2, $3, $4, 1000, 'audio/wav', 'verified', 'audio/wav', now())`, [ctx.tenantId, asset.id, `assets/t/${ctx.tenantId}/${asset.id}/v1/x`, digest]);
      return subjectId;
    };
    await mk('Original Upload');
    const copySubject = await mk('Suspicious Copy');
    const a = await svc.run(ctx, copySubject, null, client);
    expect(a.results.find((r) => r.method === 'exact_hash')).toMatchObject({ finding: 'match_found', score: '1.0000' });
  });

  it('is tenant-isolated: another tenant cannot assess, read or list a subject, and never sees other tenants\' lyrics', async () => {
    const mine = await workSubject(ctx.tenantId!, ctx.userId, 'Private Song', LYRICS);
    const assessment = await svc.run(ctx, mine.subjectId, null, client);
    expect((await reject(svc.run(rivalCtx, mine.subjectId, null, client))).getStatus()).toBe(404);
    expect((await reject(svc.get(rivalCtx, assessment.id))).getStatus()).toBe(404);
    expect(JSON.stringify(await svc.list(rivalCtx, undefined, 100))).not.toContain(assessment.id);

    const theirs = await workSubject(rivalCtx.tenantId!, rivalCtx.userId, 'Rival Song', LYRICS);
    const rivalRun = await svc.run(rivalCtx, theirs.subjectId, null, client);
    const lyric = rivalRun.results.find((r) => r.method === 'lyrics_similarity')!;
    expect(JSON.stringify(lyric)).not.toMatch(/Private Song/);            // our catalogue is not their corpus
  });

  it('is idempotent per Idempotency-Key and refuses key reuse across subjects', async () => {
    const a = await workSubject(ctx.tenantId!, ctx.userId, 'Idem A', LYRICS);
    const b = await workSubject(ctx.tenantId!, ctx.userId, 'Idem B', LYRICS);
    const key = `idem-${randomBytes(6).toString('hex')}`;
    const first = await svc.run(ctx, a.subjectId, key, client);
    expect((await svc.run(ctx, a.subjectId, key, client)).id).toBe(first.id);
    expect((await reject(svc.run(ctx, b.subjectId, key, client))).getStatus()).toBe(409);
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM originality_assessments WHERE subject_id = $1', [a.subjectId]))[0].n).toBe(1);
  });

  it('an assessment goes stale when rights data changes, and is flagged so', async () => {
    const { subjectId } = await workSubject(ctx.tenantId!, ctx.userId, 'Stale Song', LYRICS);
    const a = await svc.run(ctx, subjectId, null, client);
    expect((await svc.get(ctx, a.id)).stale).toBe(false);
    await asApp(app, { userId: ctx.userId, tenantId: ctx.tenantId! }, (c) => c.query(
      "INSERT INTO sample_declarations (tenant_id, subject_id, declaration_kind, source_title) VALUES ($1, $2, 'sample', 'Funky Break')", [ctx.tenantId, subjectId]), true);
    const after = await svc.get(ctx, a.id);
    expect(after.stale).toBe(true);
    const rerun = await svc.run(ctx, subjectId, null, client);
    expect(rerun.results.find((r) => r.method === 'sample_declarations')).toMatchObject({ finding: 'requirement_unmet' });
    expect(rerun.stale).toBe(false);
  });

  describe('database-enforced rules', () => {
    it('results are insert-only; the strongest negative result cannot be phrased as "original"', async () => {
      const { subjectId } = await workSubject(ctx.tenantId!, ctx.userId, 'Rules Song', LYRICS);
      const a = await svc.run(ctx, subjectId, null, client);
      const asCtx = { userId: ctx.userId, tenantId: ctx.tenantId! };
      await expect(asApp(app, asCtx, (c) => c.query("UPDATE originality_results SET finding = 'ok'"))).rejects.toThrow(/permission denied/);
      await expect(asApp(app, asCtx, (c) => c.query('DELETE FROM originality_results'))).rejects.toThrow(/permission denied/);
      await expect(asApp(app, asCtx, (c) => c.query(
        `INSERT INTO originality_results (tenant_id, assessment_id, method, method_version, reference_corpus_label, finding, summary)
         VALUES ($1, $2, 'exact_hash', '1', 'x', 'original', 'x')`, [ctx.tenantId, a.id]))).rejects.toThrow(/violates check constraint/);
      await expect(asApp(app, asCtx, (c) => c.query("UPDATE originality_assessments SET summary = '{}' WHERE id = $1", [a.id]))).rejects.toThrow(/terminal state/);
    });

    it('an audio-fingerprint result must name an authorised corpus or be not_run', async () => {
      const { subjectId } = await workSubject(ctx.tenantId!, ctx.userId, 'Fingerprint Rules', LYRICS);
      const a = await svc.run(ctx, subjectId, null, client);
      await expect(asApp(app, { userId: ctx.userId, tenantId: ctx.tenantId! }, (c) => c.query(
        `INSERT INTO originality_results (tenant_id, assessment_id, method, method_version, reference_corpus_label, finding, summary)
         VALUES ($1, $2, 'audio_fingerprint', '1', 'Commercial streaming catalogues', 'no_match_found_in_corpus', 'searched everything')`, [ctx.tenantId, a.id])))
        .rejects.toThrow(/fingerprint_needs_authorised_corpus/);
    });

    it('a licensed corpus must cite licence evidence; corpora are tenant-scoped', async () => {
      await expect(q("INSERT INTO reference_corpora (tenant_id, name, corpus_type, authorization_basis) VALUES ($1, 'Licensed lib', 'audio_fingerprint', 'licensed')", [ctx.tenantId]))
        .rejects.toThrow(/licensed_corpus_needs_evidence/);
      await asApp(app, { userId: rivalCtx.userId, tenantId: rivalCtx.tenantId! }, async (c) => {
        expect((await c.query("SELECT 1 FROM reference_corpora WHERE tenant_id = $1", [ctx.tenantId])).rowCount).toBe(0);
      }, false);
    });
  });
});
