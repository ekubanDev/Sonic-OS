/**
 * Database-level guarantees of the rights schema, run as sonic_app: tenant
 * isolation, cross-tenant FK safety, claim/grant/split validation, evidence
 * immutability + hash chain, and the revision counter clearances rely on.
 */
import { createHash, randomBytes } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { appPool, asApp, Fixture, ownerPool, seedTenant } from './support/db';

const RIGHTS_TABLES = [
  'rights_subjects', 'rights_holders', 'evidence_records', 'creative_contributions', 'ownership_claims', 'license_agreements', 'rights_grants',
  'consent_records', 'royalty_split_sets', 'royalty_split_allocations', 'model_license_versions', 'generation_provenance', 'rights_disputes', 'rights_evidence_links',
];
const sha = () => createHash('sha256').update(randomBytes(16)).digest();

describe('rights schema integrity & security (as sonic_app)', () => {
  let app: Pool;
  let owner: Pool;
  let A: Fixture;
  let B: Fixture;
  const ctx = (f: Fixture) => ({ userId: f.userId, tenantId: f.tenantId });
  const run = <T>(f: Fixture, fn: (c: PoolClient) => Promise<T>, commit = true) => asApp(app, ctx(f), fn, commit);

  const holder = async (c: PoolClient, f: Fixture, name = `holder-${randomBytes(3).toString('hex')}`) =>
    (await c.query("INSERT INTO rights_holders (tenant_id, holder_type, legal_name) VALUES ($1, 'person', $2) RETURNING id", [f.tenantId, name])).rows[0].id as string;
  const subject = async (c: PoolClient, f: Fixture) => {
    const w = (await c.query("INSERT INTO musical_works (tenant_id, title) VALUES ($1, 'Song') RETURNING id", [f.tenantId])).rows[0].id;
    return (await c.query("INSERT INTO rights_subjects (tenant_id, subject_kind, work_id) VALUES ($1, 'work', $2) RETURNING id", [f.tenantId, w])).rows[0].id as string;
  };
  const claim = (c: PoolClient, f: Fixture, s: string, h: string, bp: number, status = 'asserted', extra = '', from: string | null = null, to: string | null = null) =>
    c.query(
      `INSERT INTO ownership_claims (tenant_id, subject_id, right_type, holder_id, share_bp, basis, status, effective_from, effective_to, verified_by, verified_at)
       VALUES ($1, $2, 'composition', $3, $4, 'authorship', $5, $6, $7, ${status === 'verified' ? `'${f.userId}', now()` : 'NULL, NULL'}) RETURNING id ${extra}`,
      [f.tenantId, s, h, bp, status, from, to]);
  const evidence = (c: PoolClient, f: Fixture, over: { subject?: string; holder?: string; sha?: Buffer; kind?: string; version?: string } = {}) =>
    c.query(
      `INSERT INTO evidence_records (tenant_id, evidence_kind, subject_id, holder_id, title, content_sha256, media_asset_version_id)
       VALUES ($1, $2, $3, $4, 'Signed agreement', $5, $6) RETURNING id, seq`,
      [f.tenantId, over.kind ?? 'contract', over.subject ?? null, over.holder ?? null, over.sha ?? sha(), over.version ?? null]);
  const revision = async (s: string) => Number((await owner.query('SELECT rights_revision FROM rights_subjects WHERE id = $1', [s])).rows[0].rights_revision);

  beforeAll(async () => {
    app = appPool();
    owner = ownerPool();
    A = await seedTenant(owner, 'rtsa');
    B = await seedTenant(owner, 'rtsb');
  });
  afterAll(async () => {
    await app.end();
    await owner.end();
  });

  describe('tenant isolation', () => {
    it('fails closed with no tenant context on every rights table', async () => {
      await asApp(app, { userId: A.userId }, async (c) => {
        for (const t of RIGHTS_TABLES) expect({ t, n: (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n }).toEqual({ t, n: 0 });
      });
    });

    it('tenants cannot see or alter each other\'s rights data', async () => {
      const hB = await run(B, (c) => holder(c, B));
      await run(A, async (c) => {
        expect((await c.query('SELECT 1 FROM rights_holders WHERE id = $1', [hB])).rowCount).toBe(0);
        expect((await c.query("UPDATE rights_holders SET legal_name = 'pwned' WHERE id = $1", [hB])).rowCount).toBe(0);
      }, false);
    });

    it('composite FKs stop a claim, grant or evidence record referencing another tenant\'s rows', async () => {
      const hB = await run(B, (c) => holder(c, B));
      const sB = await run(B, (c) => subject(c, B));
      const hA = await run(A, (c) => holder(c, A));
      const sA = await run(A, (c) => subject(c, A));
      await expect(run(A, (c) => claim(c, A, sA, hB, 5000), false)).rejects.toThrow(/foreign key/);
      await expect(run(A, (c) => claim(c, A, sB, hA, 5000), false)).rejects.toThrow(/foreign key/);
      await expect(run(A, (c) => evidence(c, A, { subject: sB }), false)).rejects.toThrow(/foreign key/);
      await expect(run(A, (c) => c.query(
        "INSERT INTO rights_grants (tenant_id, subject_id, right_type, licensor_holder_id, usage_scope, valid_from) VALUES ($1, $2, 'recording', $3, '{streaming}', '2026-01-01')",
        [A.tenantId, sA, hB]), false)).rejects.toThrow(/foreign key/);
    });

    it('rights_subjects: one per entity, and the declared kind must match its target', async () => {
      const w = await run(A, async (c) => (await c.query("INSERT INTO musical_works (tenant_id, title) VALUES ($1, 'x') RETURNING id", [A.tenantId])).rows[0].id);
      await run(A, (c) => c.query("INSERT INTO rights_subjects (tenant_id, subject_kind, work_id) VALUES ($1, 'work', $2)", [A.tenantId, w]));
      await expect(run(A, (c) => c.query("INSERT INTO rights_subjects (tenant_id, subject_kind, work_id) VALUES ($1, 'work', $2)", [A.tenantId, w]), false)).rejects.toThrow(/duplicate key/);
      await expect(run(A, (c) => c.query("INSERT INTO rights_subjects (tenant_id, subject_kind, recording_id) VALUES ($1, 'work', NULL)", [A.tenantId]), false)).rejects.toThrow(/violates check constraint/);
    });
  });

  describe('ownership claims', () => {
    it('conflicting ASSERTED claims are recorded (disputes are real) but VERIFIED shares cannot exceed 100%', async () => {
      const [h1, h2, h3] = await run(A, async (c) => [await holder(c, A), await holder(c, A), await holder(c, A)]);
      const s = await run(A, (c) => subject(c, A));
      await run(A, async (c) => { await claim(c, A, s, h1, 10000); await claim(c, A, s, h2, 10000); }); // two people each assert 100%
      await run(A, (c) => claim(c, A, s, h1, 6000, 'verified'));
      await expect(run(A, (c) => claim(c, A, s, h2, 4001, 'verified'), false)).rejects.toThrow(/verified composition shares would total/);
      await run(A, (c) => claim(c, A, s, h2, 4000, 'verified'));       // exactly 100%
      await expect(run(A, (c) => claim(c, A, s, h3, 1, 'verified'), false)).rejects.toThrow(/verified composition shares would total/);
    });

    it('verifying an existing claim re-checks the total; non-overlapping periods are independent', async () => {
      const [h1, h2] = await run(A, async (c) => [await holder(c, A), await holder(c, A)]);
      const s = await run(A, (c) => subject(c, A));
      await run(A, async (c) => { await claim(c, A, s, h1, 7000, 'verified', '', '2026-01-01', '2026-12-31'); });
      const pending = await run(A, async (c) => (await claim(c, A, s, h2, 5000, 'asserted', '', '2026-06-01', '2026-12-31')).rows[0].id);
      await expect(run(A, (c) => c.query("UPDATE ownership_claims SET status = 'verified', verified_by = $2, verified_at = now() WHERE id = $1", [pending, A.userId]), false))
        .rejects.toThrow(/verified composition shares would total/);
      // a reversion of rights in a later period does not conflict
      await run(A, (c) => claim(c, A, s, h2, 10000, 'verified', '', '2030-01-01', '2035-12-31').then(() => c.query('SELECT 1')));
      const early = await run(A, (c) => claim(c, A, s, h2, 3000, 'verified', '', '2024-01-01', '2024-12-31'));
      expect(early.rowCount).toBe(1);
    });

    it('share, holder and right type are immutable (correct by withdrawing and re-asserting)', async () => {
      const h = await run(A, (c) => holder(c, A));
      const s = await run(A, (c) => subject(c, A));
      const id = await run(A, async (c) => (await claim(c, A, s, h, 5000)).rows[0].id);
      await expect(run(A, (c) => c.query('UPDATE ownership_claims SET share_bp = 9999 WHERE id = $1', [id]), false)).rejects.toThrow(/permission denied/);
      await expect(run(A, (c) => c.query('UPDATE ownership_claims SET holder_id = $2 WHERE id = $1', [id, h]), false)).rejects.toThrow(/permission denied/);
      await expect(run(A, (c) => c.query('DELETE FROM ownership_claims WHERE id = $1', [id]), false)).rejects.toThrow(/permission denied/);
      await expect(run(A, (c) => c.query("UPDATE ownership_claims SET status = 'withdrawn' WHERE id = $1", [id]))).resolves.toBeDefined();
    });
  });

  describe('exclusive grants', () => {
    const grant = (c: PoolClient, f: Fixture, s: string, lic: string, o: { excl: boolean; scope?: string; terr?: string; from?: string; to?: string | null }) =>
      c.query(
        `INSERT INTO rights_grants (tenant_id, subject_id, right_type, licensor_holder_id, usage_scope, territories, valid_from, valid_to, exclusive)
         VALUES ($1, $2, 'recording', $3, $4::text[], $5::text[], $6, $7, $8)`,
        [f.tenantId, s, lic, `{${o.scope ?? 'streaming'}}`, `{${o.terr ?? 'WORLD'}}`, o.from ?? '2026-01-01', o.to ?? null, o.excl]);

    it('refuses overlapping active exclusive grants; allows disjoint scope, territory or time', async () => {
      const lic = await run(A, (c) => holder(c, A));
      const s = await run(A, (c) => subject(c, A));
      await run(A, (c) => grant(c, A, s, lic, { excl: true, terr: 'GH', from: '2026-01-01', to: '2026-12-31' }));
      await expect(run(A, (c) => grant(c, A, s, lic, { excl: true, terr: 'GH', from: '2026-06-01' }), false)).rejects.toThrow(/overlapping exclusive grant/);
      await expect(run(A, (c) => grant(c, A, s, lic, { excl: true, terr: 'WORLD', from: '2026-06-01' }), false)).rejects.toThrow(/overlapping exclusive grant/);
      await run(A, (c) => grant(c, A, s, lic, { excl: true, terr: 'GH', scope: 'sync', from: '2026-06-01' }));      // different usage
      await run(A, (c) => grant(c, A, s, lic, { excl: true, terr: 'NG', from: '2026-06-01' }));                      // different territory
      await run(A, (c) => grant(c, A, s, lic, { excl: true, terr: 'GH', from: '2027-01-01' }));                      // later period
      await run(A, (c) => grant(c, A, s, lic, { excl: false, terr: 'GH', from: '2026-06-01' }));                     // non-exclusive never conflicts
    });
  });

  describe('royalty splits', () => {
    const newSet = async (c: PoolClient, f: Fixture, s: string, from = '2026-01-01', to: string | null = null) =>
      (await c.query("INSERT INTO royalty_split_sets (tenant_id, subject_id, split_kind, effective_from, effective_to) VALUES ($1, $2, 'master_recording', $3, $4) RETURNING id, version", [f.tenantId, s, from, to])).rows[0] as { id: string; version: number };
    const alloc = (c: PoolClient, f: Fixture, set: string, h: string, bp: number, group = 'default') =>
      c.query('INSERT INTO royalty_split_allocations (tenant_id, split_set_id, holder_id, allocation_group, share_bp) VALUES ($1, $2, $3, $4, $5)', [f.tenantId, set, h, group, bp]);
    const activate = (c: PoolClient, id: string) => c.query("UPDATE royalty_split_sets SET status = 'active' WHERE id = $1", [id]);

    it('activation requires every allocation group to total exactly 100% (10000 bp)', async () => {
      const [h1, h2, h3] = await run(A, async (c) => [await holder(c, A), await holder(c, A), await holder(c, A)]);
      const s = await run(A, (c) => subject(c, A));
      const empty = await run(A, (c) => newSet(c, A, s, '2020-01-01', '2021-01-01'));
      await expect(run(A, (c) => activate(c, empty.id), false)).rejects.toThrow(/needs at least one allocation/);

      const under = await run(A, async (c) => { const set = await newSet(c, A, s, '2021-01-01', '2022-01-01'); await alloc(c, A, set.id, h1, 5000); await alloc(c, A, set.id, h2, 4999); return set; });
      await expect(run(A, (c) => activate(c, under.id), false)).rejects.toThrow(/totals 9999 bp/);

      // publishing-style: two groups, each its own 100% pool
      const two = await run(A, async (c) => {
        const set = await newSet(c, A, s, '2022-01-01', '2023-01-01');
        await alloc(c, A, set.id, h1, 6000, 'writer'); await alloc(c, A, set.id, h2, 4000, 'writer');
        await alloc(c, A, set.id, h3, 10000, 'publisher');
        return set;
      });
      await run(A, (c) => activate(c, two.id));
      const bad = await run(A, async (c) => { const set = await newSet(c, A, s, '2023-01-01', '2024-01-01'); await alloc(c, A, set.id, h1, 10000, 'writer'); await alloc(c, A, set.id, h2, 9000, 'publisher'); return set; });
      await expect(run(A, (c) => activate(c, bad.id), false)).rejects.toThrow(/group "publisher" totals 9000/);
    });

    it('active sets are frozen; time periods may not overlap; a superseded period can be followed', async () => {
      const [h1] = await run(A, async (c) => [await holder(c, A)]);
      const s = await run(A, (c) => subject(c, A));
      const first = await run(A, async (c) => { const set = await newSet(c, A, s, '2026-01-01'); await alloc(c, A, set.id, h1, 10000); await activate(c, set.id); return set; });
      await expect(run(A, (c) => alloc(c, A, first.id, h1, 1, 'extra'), false)).rejects.toThrow(/allocations are frozen/);
      await expect(run(A, (c) => c.query('DELETE FROM royalty_split_allocations WHERE split_set_id = $1', [first.id]), false)).rejects.toThrow(/allocations are frozen/);
      await expect(run(A, (c) => c.query("UPDATE royalty_split_sets SET status = 'draft' WHERE id = $1", [first.id]), false)).rejects.toThrow(/split set status cannot change/);

      const overlapping = await run(A, async (c) => { const set = await newSet(c, A, s, '2026-06-01'); await alloc(c, A, set.id, h1, 10000); return set; });
      await expect(run(A, (c) => activate(c, overlapping.id), false)).rejects.toThrow(/split_sets_no_overlap|conflicting key value/);
      await run(A, (c) => c.query("UPDATE royalty_split_sets SET status = 'superseded', effective_to = '2026-06-01' WHERE id = $1", [first.id]));
      await run(A, (c) => activate(c, overlapping.id)); // now there is no overlap
      expect(overlapping.version).toBeGreaterThan(first.version);
    });
  });

  describe('evidence', () => {
    it('is insert-only and gets a per-tenant gapless hash chain, even under concurrency', async () => {
      const f = await seedTenant(owner, 'rtsc');
      const results = await Promise.all(Array.from({ length: 6 }, () => run(f, (c) => evidence(c, f))));
      expect(results.map((r) => Number(r.rows[0].seq)).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
      await expect(run(f, (c) => c.query("UPDATE evidence_records SET title = 'x'"), false)).rejects.toThrow(/permission denied/);
      await expect(run(f, (c) => c.query('DELETE FROM evidence_records'), false)).rejects.toThrow(/permission denied/);

      const verify = () => run(f, async (c) => (await c.query('SELECT * FROM verify_rights_evidence()')).rows[0], false);
      expect(await verify()).toEqual({ rows_checked: '6', valid: true, first_invalid_seq: null });
      await owner.query("UPDATE evidence_records SET title = 'forged' WHERE tenant_id = $1 AND seq = 3", [f.tenantId]); // privileged tampering
      expect(await verify()).toMatchObject({ valid: false, first_invalid_seq: '3' });
    });

    it('client-supplied chain values are ignored; the hash does not depend on the session time zone', async () => {
      const f = await seedTenant(owner, 'rtsd');
      await run(f, (c) => c.query("INSERT INTO evidence_records (tenant_id, evidence_kind, title, content_sha256, seq, hash, created_at) VALUES ($1, 'other', 't', $2, 99, '\\x00', '2000-01-01')", [f.tenantId, sha()]));
      const tz = await run(f, async (c) => { await c.query("SET LOCAL TimeZone = 'Pacific/Kiritimati'"); return (await c.query('SELECT * FROM verify_rights_evidence()')).rows[0]; }, false);
      expect(tz).toEqual({ rows_checked: '1', valid: true, first_invalid_seq: null });
      expect((await owner.query('SELECT seq, created_at > now() - interval \'1 minute\' AS fresh FROM evidence_records WHERE tenant_id = $1', [f.tenantId])).rows[0]).toEqual({ seq: '1', fresh: true });
    });

    it('duplicate evidence (same document, kind, subject, holder) is refused; different subject is fine', async () => {
      const s1 = await run(A, (c) => subject(c, A));
      const s2 = await run(A, (c) => subject(c, A));
      const digest = sha();
      await run(A, (c) => evidence(c, A, { subject: s1, sha: digest }));
      await expect(run(A, (c) => evidence(c, A, { subject: s1, sha: digest }), false)).rejects.toThrow(/evidence_not_duplicated|duplicate key/);
      await run(A, (c) => evidence(c, A, { subject: s2, sha: digest }));
    });

    it('a document that is not a verified upload cannot back evidence', async () => {
      const { versionId } = await run(A, async (c) => {
        const asset = (await c.query("INSERT INTO media_assets (tenant_id, name, asset_kind) VALUES ($1, 'contract.pdf', 'document') RETURNING id", [A.tenantId])).rows[0].id;
        const v = (await c.query(
          "INSERT INTO media_asset_versions (tenant_id, asset_id, object_key, sha256, size_bytes, declared_mime) VALUES ($1, $2, $3, $4, 10, 'application/pdf') RETURNING id",
          [A.tenantId, asset, `quarantine/t/${A.tenantId}/${randomBytes(4).toString('hex')}`, sha()])).rows[0].id;
        return { versionId: v as string };
      });
      await expect(run(A, (c) => evidence(c, A, { version: versionId }), false)).rejects.toThrow(/is not a verified upload/);
    });
  });

  describe('revision counter (what clearances invalidate on)', () => {
    it('any rights change bumps the subject revision; the app role cannot touch the counter', async () => {
      const [h] = await run(A, async (c) => [await holder(c, A)]);
      const s = await run(A, (c) => subject(c, A));
      const r0 = await revision(s);
      const id = await run(A, async (c) => (await claim(c, A, s, h, 5000)).rows[0].id);
      const r1 = await revision(s);
      await run(A, (c) => c.query("UPDATE ownership_claims SET status = 'withdrawn' WHERE id = $1", [id]));
      const r2 = await revision(s);
      await run(A, (c) => evidence(c, A, { subject: s }));
      const r3 = await revision(s);
      expect([r1 > r0, r2 > r1, r3 > r2]).toEqual([true, true, true]);
      await expect(run(A, (c) => c.query('UPDATE rights_subjects SET rights_revision = 0 WHERE id = $1', [s]), false)).rejects.toThrow(/permission denied/);
    });

    it('opening a dispute and recording consent both bump the revision', async () => {
      const h = await run(A, (c) => holder(c, A));
      const s = await run(A, (c) => subject(c, A));
      const before = await revision(s);
      await run(A, (c) => c.query("INSERT INTO rights_disputes (tenant_id, subject_id, reason) VALUES ($1, $2, 'contested authorship')", [A.tenantId, s]));
      const afterDispute = await revision(s);
      const ev = await run(A, async (c) => (await evidence(c, A)).rows[0].id);
      await run(A, (c) => c.query(
        "INSERT INTO consent_records (tenant_id, holder_id, subject_id, consent_kind, valid_from, evidence_record_id) VALUES ($1, $2, $3, 'voice', '2026-01-01', $4)", [A.tenantId, h, s, ev]));
      expect([afterDispute > before, (await revision(s)) > afterDispute]).toEqual([true, true]);
    });
  });

  describe('consent, provenance and disputes', () => {
    it('a consent must cite evidence; revocation needs a timestamp', async () => {
      const h = await run(A, (c) => holder(c, A));
      await expect(run(A, (c) => c.query("INSERT INTO consent_records (tenant_id, holder_id, consent_kind, valid_from) VALUES ($1, $2, 'voice', '2026-01-01')", [A.tenantId, h]), false)).rejects.toThrow(/null value|violates not-null/);
      const ev = await run(A, async (c) => (await evidence(c, A)).rows[0].id);
      const id = await run(A, async (c) => (await c.query(
        "INSERT INTO consent_records (tenant_id, holder_id, consent_kind, valid_from, evidence_record_id) VALUES ($1, $2, 'voice', '2026-01-01', $3) RETURNING id", [A.tenantId, h, ev])).rows[0].id);
      await expect(run(A, (c) => c.query("UPDATE consent_records SET status = 'revoked' WHERE id = $1", [id]), false)).rejects.toThrow(/violates check constraint/);
      await run(A, (c) => c.query("UPDATE consent_records SET status = 'revoked', revoked_at = now() WHERE id = $1", [id]));
      await expect(run(A, (c) => c.query("UPDATE consent_records SET ai_synthesis_permitted = true WHERE id = $1", [id]), false)).rejects.toThrow(/permission denied/);
    });

    it('provenance is immutable with a database-computed fingerprint; commercial use and ownership are separate facts', async () => {
      const s = await run(A, (c) => subject(c, A));
      const lic = await run(A, async (c) => (await c.query(
        `INSERT INTO model_license_versions (tenant_id, provider, model_name, model_version, license_name, commercial_use, output_ownership, valid_from)
         VALUES ($1, 'acme-ai', 'melody-1', '1.2', 'Acme Terms', 'permitted', 'unclear', '2026-01-01') RETURNING id, commercial_use, output_ownership`, [A.tenantId])).rows[0]);
      expect([lic.commercial_use, lic.output_ownership]).toEqual(['permitted', 'unclear']); // permission != ownership
      const p = await run(A, async (c) => (await c.query(
        `INSERT INTO generation_provenance (tenant_id, subject_id, provider, model_name, model_version, model_license_version_id, source_inputs, parameters, generated_at, fingerprint)
         VALUES ($1, $2, 'acme-ai', 'melody-1', '1.2', $3, '{"prompt_sha256":"ab"}', '{"seed":7}', now(), '\\x00') RETURNING id, fingerprint`, [A.tenantId, s, lic.id])).rows[0]);
      expect(p.fingerprint.toString('hex')).not.toBe('00');            // client value replaced
      expect(p.fingerprint).toHaveLength(32);
      await expect(run(A, (c) => c.query("UPDATE generation_provenance SET model_version = '9' WHERE id = $1", [p.id]), false)).rejects.toThrow(/permission denied/);
    });

    it('a resolved dispute must record its resolution, resolver and time', async () => {
      const s = await run(A, (c) => subject(c, A));
      const id = await run(A, async (c) => (await c.query("INSERT INTO rights_disputes (tenant_id, subject_id, reason) VALUES ($1, $2, 'x') RETURNING id", [A.tenantId, s])).rows[0].id);
      await expect(run(A, (c) => c.query("UPDATE rights_disputes SET status = 'resolved' WHERE id = $1", [id]), false)).rejects.toThrow(/violates check constraint/);
      await run(A, (c) => c.query("UPDATE rights_disputes SET status = 'resolved', resolution = 'settled', resolved_by = $2, resolved_at = now() WHERE id = $1", [id, A.userId]));
    });
  });

  it('role permissions: creators/viewers have no rights:read; release authorisation is owner/manager only', async () => {
    const { rows } = await owner.query(
      `SELECT r.key, array_agg(rp.permission_key ORDER BY rp.permission_key) AS perms FROM roles r JOIN role_permissions rp ON rp.role_id = r.id
        WHERE r.tenant_id IS NULL AND rp.permission_key ~ '^(rights|consent|originality|releases):' GROUP BY r.key`);
    const by = Object.fromEntries(rows.map((r) => [r.key, r.perms as string[]]));
    expect(by.creator).toEqual(['originality:read', 'originality:run']);
    expect(by.viewer ?? []).not.toContain('rights:read');
    expect(by.admin).not.toContain('releases:authorize');
    expect(by.admin).not.toContain('rights:review');
    expect(by.manager).toEqual(expect.arrayContaining(['rights:review', 'releases:authorize']));
  });
});
