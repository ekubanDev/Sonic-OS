/**
 * Database-level security of the Module 03 catalogue schema, run as the
 * runtime role (sonic_app). Proves isolation, cross-tenant FK safety,
 * immutability and concurrency guarantees independent of application code.
 */
import { createHash, randomBytes } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { appPool, asApp, Fixture, ownerPool, seedTenant } from './support/db';

const CATALOGUE_TABLES = [
  'artists', 'artist_personas', 'musical_works', 'composition_versions', 'recordings', 'audiovisual_works', 'media_assets',
  'media_asset_versions', 'recording_versions', 'artist_persona_references', 'releases', 'release_tracks',
];
const sha = () => createHash('sha256').update(randomBytes(16)).digest();

describe('catalogue schema security (as sonic_app)', () => {
  let app: Pool;
  let owner: Pool;
  let A: Fixture;
  let B: Fixture;
  const ctx = (f: Fixture) => ({ userId: f.userId, tenantId: f.tenantId });

  const artist = async (c: PoolClient, f: Fixture, name = `artist-${randomBytes(4).toString('hex')}`, type = 'virtual') =>
    (await c.query('INSERT INTO artists (tenant_id, name, artist_type) VALUES ($1, $2, $3) RETURNING id', [f.tenantId, name, type])).rows[0].id as string;
  const work = async (c: PoolClient, f: Fixture) =>
    (await c.query("INSERT INTO musical_works (tenant_id, title) VALUES ($1, 'Song') RETURNING id", [f.tenantId])).rows[0].id as string;
  const recording = async (c: PoolClient, f: Fixture, workId?: string) =>
    (await c.query("INSERT INTO recordings (tenant_id, title, work_id) VALUES ($1, 'Take', $2) RETURNING id", [f.tenantId, workId ?? null])).rows[0].id as string;
  const mediaAsset = async (c: PoolClient, f: Fixture, recordingId?: string) =>
    (await c.query("INSERT INTO media_assets (tenant_id, name, asset_kind, recording_id) VALUES ($1, 'master.wav', 'audio', $2) RETURNING id", [f.tenantId, recordingId ?? null])).rows[0].id as string;
  const version = async (c: PoolClient, f: Fixture, assetId: string, key?: string) =>
    (await c.query(
      `INSERT INTO media_asset_versions (tenant_id, asset_id, object_key, sha256, size_bytes, declared_mime)
       VALUES ($1, $2, $3, $4, 1000, 'audio/wav') RETURNING id, version`,
      [f.tenantId, assetId, key ?? `quarantine/t/${f.tenantId}/${randomBytes(6).toString('hex')}`, sha()],
    )).rows[0] as { id: string; version: number };
  const verify = (c: PoolClient, id: string) =>
    c.query("UPDATE media_asset_versions SET status = 'verified', detected_mime = 'audio/wav', verified_at = now() WHERE id = $1", [id]);

  beforeAll(async () => {
    app = appPool();
    owner = ownerPool();
    A = await seedTenant(owner, 'cata');
    B = await seedTenant(owner, 'catb');
  });
  afterAll(async () => {
    await app.end();
    await owner.end();
  });

  it('fails closed without tenant context on every catalogue table', async () => {
    await asApp(app, { userId: A.userId }, async (c) => {
      for (const t of CATALOGUE_TABLES) {
        expect({ t, n: (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n }).toEqual({ t, n: 0 });
      }
    });
  });

  it('a tenant sees only its own catalogue, even with unscoped queries', async () => {
    const [artistA, artistB] = [
      await asApp(app, ctx(A), (c) => artist(c, A, 'Shared Name'), true),
      await asApp(app, ctx(B), (c) => artist(c, B, 'Shared Name'), true), // same name is fine across tenants
    ];
    await asApp(app, ctx(A), async (c) => {
      const ids = (await c.query('SELECT id FROM artists')).rows.map((r) => r.id);
      expect(ids).toContain(artistA);
      expect(ids).not.toContain(artistB);
      expect((await c.query('SELECT 1 FROM artists WHERE id = $1', [artistB])).rowCount).toBe(0);
      expect((await c.query("UPDATE artists SET bio = 'pwned' WHERE id = $1", [artistB])).rowCount).toBe(0);
    });
  });

  it('cannot insert into another tenant', async () => {
    await expect(asApp(app, ctx(A), (c) => c.query("INSERT INTO artists (tenant_id, name, artist_type) VALUES ($1, 'x', 'human')", [B.tenantId])))
      .rejects.toThrow(/row-level security/);
  });

  it('composite FKs stop cross-tenant links (FKs bypass RLS, so this must be structural)', async () => {
    const artistB = await asApp(app, ctx(B), (c) => artist(c, B), true);
    const workB = await asApp(app, ctx(B), (c) => work(c, B), true);
    const recB = await asApp(app, ctx(B), (c) => recording(c, B), true);
    // Tenant A writes its own tenant_id but references tenant B's parent rows.
    await expect(asApp(app, ctx(A), (c) => c.query("INSERT INTO recordings (tenant_id, title, artist_id) VALUES ($1, 'x', $2)", [A.tenantId, artistB]))).rejects.toThrow(/foreign key/);
    await expect(asApp(app, ctx(A), (c) => c.query("INSERT INTO recordings (tenant_id, title, work_id) VALUES ($1, 'x', $2)", [A.tenantId, workB]))).rejects.toThrow(/foreign key/);
    await expect(asApp(app, ctx(A), (c) => c.query("INSERT INTO media_assets (tenant_id, name, asset_kind, recording_id) VALUES ($1, 'x', 'audio', $2)", [A.tenantId, recB]))).rejects.toThrow(/foreign key/);
    await expect(asApp(app, ctx(A), (c) => c.query("INSERT INTO projects (tenant_id, title, artist_id) VALUES ($1, 'x', $2)", [A.tenantId, artistB]))).rejects.toThrow(/foreign key/);
  });

  it('a media asset points at no more than one subject', async () => {
    await expect(asApp(app, ctx(A), async (c) => {
      const w = await work(c, A);
      const r = await recording(c, A);
      await c.query("INSERT INTO media_assets (tenant_id, name, asset_kind, work_id, recording_id) VALUES ($1, 'x', 'audio', $2, $3)", [A.tenantId, w, r]);
    })).rejects.toThrow(/violates check constraint/);
  });

  describe('media asset versions', () => {
    it('object keys must live under the tenant prefix', async () => {
      await expect(asApp(app, ctx(A), async (c) => {
        const id = await mediaAsset(c, A);
        await version(c, A, id, `quarantine/t/${B.tenantId}/stolen`);
      })).rejects.toThrow(/media_version_key_in_tenant/);
      await expect(asApp(app, ctx(A), async (c) => {
        const id = await mediaAsset(c, A);
        await version(c, A, id, 'assets/shared/object');
      })).rejects.toThrow(/media_version_key_in_tenant/);
    });

    it('version numbers are assigned by the database, ignoring client values', async () => {
      await asApp(app, ctx(A), async (c) => {
        const id = await mediaAsset(c, A);
        const v1 = await version(c, A, id);
        const forged = (await c.query(
          `INSERT INTO media_asset_versions (tenant_id, asset_id, version, object_key, sha256, size_bytes, declared_mime)
           VALUES ($1, $2, 99, $3, $4, 10, 'audio/wav') RETURNING version`,
          [A.tenantId, id, `quarantine/t/${A.tenantId}/${randomBytes(4).toString('hex')}`, sha()],
        )).rows[0];
        expect([v1.version, forged.version]).toEqual([1, 2]);
      });
    });

    it('concurrent version creation yields a gapless, collision-free sequence', async () => {
      const assetId = await asApp(app, ctx(A), (c) => mediaAsset(c, A), true);
      const created = await Promise.all(Array.from({ length: 8 }, () => asApp(app, ctx(A), (c) => version(c, A, assetId), true)));
      expect(created.map((v) => v.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    it('content identity is immutable; lifecycle is one-way and terminal', async () => {
      const { id } = await asApp(app, ctx(A), async (c) => version(c, A, await mediaAsset(c, A)), true);
      await expect(asApp(app, ctx(A), (c) => c.query('UPDATE media_asset_versions SET sha256 = $2 WHERE id = $1', [id, sha()]))).rejects.toThrow(/permission denied/);
      await expect(asApp(app, ctx(A), (c) => c.query('UPDATE media_asset_versions SET size_bytes = 1 WHERE id = $1', [id]))).rejects.toThrow(/permission denied/);
      await expect(asApp(app, ctx(A), (c) => c.query("UPDATE media_asset_versions SET status = 'verified' WHERE id = $1", [id]))).rejects.toThrow(/media_version_verified_complete/);
      await asApp(app, ctx(A), (c) => verify(c, id), true);
      await expect(asApp(app, ctx(A), (c) => c.query("UPDATE media_asset_versions SET status = 'rejected' WHERE id = $1", [id]))).rejects.toThrow(/terminal state/);
      await expect(asApp(app, ctx(A), (c) => c.query('DELETE FROM media_asset_versions WHERE id = $1', [id]))).rejects.toThrow(/permission denied/);
    });

    it('only a VERIFIED file may back a recording version', async () => {
      await asApp(app, ctx(A), async (c) => {
        const rec = await recording(c, A);
        const v = await version(c, A, await mediaAsset(c, A, rec));
        const insert = () => c.query(
          "INSERT INTO recording_versions (tenant_id, recording_id, version_kind, media_asset_version_id) VALUES ($1, $2, 'master', $3)", [A.tenantId, rec, v.id]);
        await c.query('SAVEPOINT s');
        await expect(insert()).rejects.toThrow(/not verified/);
        await c.query('ROLLBACK TO SAVEPOINT s');
        await verify(c, v.id);
        await expect(insert()).resolves.toBeDefined();
      });
    });
  });

  it('persona guidelines are versioned and immutable', async () => {
    await asApp(app, ctx(A), async (c) => {
      const a = await artist(c, A, undefined, 'virtual');
      const ins = (summary: string) => c.query(
        "INSERT INTO artist_personas (tenant_id, artist_id, display_name, persona_summary) VALUES ($1, $2, 'Persona', $3) RETURNING id, version", [A.tenantId, a, summary]);
      const v1 = (await ins('first')).rows[0];
      const v2 = (await ins('second')).rows[0];
      expect([v1.version, v2.version]).toEqual([1, 2]);
      await c.query('SAVEPOINT s');
      await expect(c.query("UPDATE artist_personas SET persona_summary = 'rewritten' WHERE id = $1", [v1.id])).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT s');
      await expect(c.query("UPDATE artist_personas SET status = 'active' WHERE id = $1", [v1.id])).resolves.toBeDefined();
    });
  });

  it('release authorisation is unreachable for the app role; track lists freeze once not draft', async () => {
    await asApp(app, ctx(A), async (c) => {
      const rec = await recording(c, A);
      const rel = (await c.query("INSERT INTO releases (tenant_id, title, release_type) VALUES ($1, 'EP', 'ep') RETURNING id", [A.tenantId])).rows[0].id;
      await c.query('INSERT INTO release_tracks (tenant_id, release_id, position, recording_id) VALUES ($1, $2, 1, $3)', [A.tenantId, rel, rec]);
      await c.query('SAVEPOINT s1');
      // Refused twice over: the transition guard (019) and the CHECK that requires an authorization record.
      await expect(c.query("UPDATE releases SET status = 'authorized' WHERE id = $1", [rel])).rejects.toThrow(/violates check constraint|cannot move from draft to authorized/);
      await c.query('ROLLBACK TO SAVEPOINT s1');
      await c.query('SAVEPOINT s2');
      await expect(c.query('UPDATE releases SET authorized_by = $2 WHERE id = $1', [rel, A.userId])).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT s2');
      await c.query("UPDATE releases SET status = 'in_review' WHERE id = $1", [rel]);
      await expect(c.query('DELETE FROM release_tracks WHERE release_id = $1', [rel])).rejects.toThrow(/track list is frozen/);
    });
  });

  it('catalogue rows cannot be deleted by the app role (archive instead)', async () => {
    for (const t of ['artists', 'musical_works', 'recordings', 'media_assets', 'releases']) {
      await expect(asApp(app, ctx(A), (c) => c.query(`DELETE FROM ${t}`))).rejects.toThrow(/permission denied/);
    }
  });

  it('role permissions seeded: viewers read only; creators write but cannot archive', async () => {
    const { rows } = await owner.query(
      `SELECT r.key, array_agg(rp.permission_key ORDER BY rp.permission_key) AS perms FROM roles r
         JOIN role_permissions rp ON rp.role_id = r.id WHERE r.tenant_id IS NULL AND rp.permission_key ~ '^(catalogue|media|releases):' GROUP BY r.key`);
    const by = Object.fromEntries(rows.map((r) => [r.key, r.perms]));
    expect(by.viewer).toEqual(['catalogue:read']);
    expect(by.creator).not.toContain('catalogue:archive');
    expect(by.creator).toContain('media:upload');
    expect(by.manager).toContain('releases:manage');
  });
});
