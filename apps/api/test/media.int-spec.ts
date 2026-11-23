/**
 * Media storage integration tests against REAL MinIO (bucket sonic-media-test)
 * and real PostgreSQL. External failures are injected by patching the store.
 */
import { GetBucketLifecycleConfigurationCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash, randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { AppError } from '../src/common/errors';
import { ClientMeta } from '../src/common/request-context';
import { MediaService } from '../src/modules/storage/media.service';
import { OBJECT_STORE, StorageError } from '../src/modules/storage/object-store';
import { S3ObjectStore } from '../src/modules/storage/s3-object-store';
import { authFor } from './support/auth';
import { createTestApp, inviteMember, Session, signUp, TestApp } from './support/app';
import { ownerPool } from './support/db';

const client: ClientMeta = { ip: '127.0.0.1', userAgent: 'jest' };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const wav = (n = 2048) => Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0x08, 0, 0]), Buffer.from('WAVEfmt '), randomBytes(n)]);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

describe('Media storage (real MinIO)', () => {
  let t: TestApp;
  let media: MediaService;
  let store: S3ObjectStore;
  let owner: Pool;
  let me: Session;
  let rival: Session;
  let ctx: Awaited<ReturnType<typeof authFor>>;
  let rivalCtx: typeof ctx;

  beforeAll(async () => {
    t = await createTestApp();
    media = t.app.get(MediaService);
    store = t.app.get(OBJECT_STORE) as S3ObjectStore;
    owner = ownerPool();
    me = await signUp(t, 'mediaowner', 'Media Label');
    rival = await signUp(t, 'mediarival', 'Rival Media');
    ctx = await authFor(t, me);
    rivalCtx = await authFor(t, rival);
  }, 60_000);
  afterAll(async () => {
    await t.close();
    await owner.end();
  });
  afterEach(() => jest.restoreAllMocks());

  const newAsset = (kind: 'audio' | 'image' | 'lyrics' = 'audio') => media.createAsset(ctx, { name: `asset-${randomBytes(3).toString('hex')}`, assetKind: kind }, client);
  const put = (up: { url: string; headers: Record<string, string> }, body: Buffer) =>
    fetch(up.url, { method: 'PUT', headers: up.headers, body });
  const authorize = (assetId: string, body: Buffer, mime = 'audio/wav', key?: string, declaredSha = sha(body)) =>
    media.authorizeUpload(ctx, assetId, { filename: 'master.wav', mimeType: mime, sizeBytes: body.length, sha256: declaredSha }, key ?? null, client);
  const reject = async (p: Promise<unknown>): Promise<AppError> => (await p.then(() => { throw new Error('expected rejection'); }, (e) => e)) as AppError;

  it('happy path: authorize → client PUT → server verifies → verified version at a tenant-scoped key → signed download', async () => {
    const asset = await newAsset();
    const body = wav();
    const auth = await authorize(asset.id, body);
    expect(auth.version).toBe(1);

    const res = await put(auth.upload, body);
    expect(res.status).toBe(200);
    const view = await media.completeUpload(ctx, auth.uploadId, client);
    expect(view.versions[0]).toMatchObject({ version: 1, status: 'verified', mimeType: 'audio/wav', sha256: sha(body), sizeBytes: String(body.length) });

    const { rows: [v] } = await owner.query('SELECT object_key FROM media_asset_versions WHERE id = $1', [auth.versionId]);
    expect(v.object_key).toBe(`assets/t/${ctx.tenantId}/${asset.id}/v1/${sha(body)}`);
    expect(await store.head(`quarantine/t/${ctx.tenantId}/${auth.uploadId}`)).toBeNull(); // quarantine copy removed

    const dl = await media.downloadUrl(ctx, asset.id, 'latest', client);
    const got = await fetch(dl.url);
    expect(got.status).toBe(200);
    expect(got.headers.get('content-disposition')).toMatch(/^attachment; filename="master.wav"/);
    expect(got.headers.get('content-type')).toBe('audio/wav');
    expect(Buffer.from(await got.arrayBuffer()).equals(body)).toBe(true);

    const { rows } = await owner.query("SELECT action FROM audit_events WHERE tenant_id = $1 AND action LIKE 'media%' ORDER BY id", [ctx.tenantId]);
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['media_asset.created', 'media_upload.authorized', 'media_upload.verified', 'media.download_url_issued']));
  });

  describe('declaration validation', () => {
    it('rejects disallowed types and oversize declarations before issuing any URL', async () => {
      const a = await newAsset('image');
      expect((await reject(media.authorizeUpload(ctx, a.id, { filename: 'x.svg', mimeType: 'image/svg+xml', sizeBytes: 10, sha256: sha(Buffer.from('x')) }, null, client))).getStatus()).toBe(422);
      expect((await reject(media.authorizeUpload(ctx, a.id, { filename: 'x.png', mimeType: 'image/png', sizeBytes: 60 * 1024 ** 2, sha256: sha(PNG) }, null, client))).getStatus()).toBe(422);
      expect((await media.getAsset(ctx, a.id)).versions).toHaveLength(0); // nothing was reserved
    });
  });

  describe('server-side verification (never trust "upload complete")', () => {
    const quarantineKey = (uploadId: string) => `quarantine/t/${ctx.tenantId}/${uploadId}`;

    it('checksum mismatch → rejected, object deleted, version terminal', async () => {
      const asset = await newAsset();
      const promised = wav();
      const auth = await authorize(asset.id, promised);
      await store.putObject(quarantineKey(auth.uploadId), Buffer.concat([promised.subarray(0, promised.length - 1), Buffer.from([0x7f])]), 'audio/wav'); // same size, different bytes
      const err = await reject(media.completeUpload(ctx, auth.uploadId, client));
      expect(err.getStatus()).toBe(422);
      expect(err.message).toMatch(/checksum mismatch/);
      expect(await store.head(quarantineKey(auth.uploadId))).toBeNull();
      const view = await media.getAsset(ctx, asset.id);
      expect(view.versions[0]).toMatchObject({ status: 'rejected', rejectionReason: 'SHA-256 checksum mismatch' });
      expect((await reject(media.completeUpload(ctx, auth.uploadId, client))).getStatus()).toBe(409); // terminal
    });

    it('size mismatch is detected before the object is read', async () => {
      const asset = await newAsset();
      const promised = wav(1000);
      const auth = await authorize(asset.id, promised);
      await store.putObject(quarantineKey(auth.uploadId), wav(5000), 'audio/wav');
      const read = jest.spyOn(store, 'read');
      expect((await reject(media.completeUpload(ctx, auth.uploadId, client))).message).toMatch(/does not match declared size/);
      expect(read).not.toHaveBeenCalled();
    });

    it('content-type spoofing: a PNG declared as audio/wav is rejected even though its checksum matches', async () => {
      const asset = await newAsset();
      const auth = await authorize(asset.id, PNG, 'audio/wav');
      await store.putObject(quarantineKey(auth.uploadId), PNG, 'audio/wav');
      expect((await reject(media.completeUpload(ctx, auth.uploadId, client))).message).toMatch(/Content is image\/png but audio\/wav was declared/);
    });

    it('binary data declared as lyrics text is rejected; real UTF-8 lyrics are accepted', async () => {
      const bad = await newAsset('lyrics');
      const binary = Buffer.from([0x68, 0x00, 0x69, 0x00, 0x01, 0x02]);
      const a1 = await authorize(bad.id, binary, 'text/plain');
      await store.putObject(quarantineKey(a1.uploadId), binary, 'text/plain');
      expect((await reject(media.completeUpload(ctx, a1.uploadId, client))).message).toMatch(/not valid UTF-8 text/);

      const good = await newAsset('lyrics');
      const text = Buffer.from('Verse 1\nSòlá, wake the sun ♪\n');
      const a2 = await authorize(good.id, text, 'text/plain');
      expect((await put(a2.upload, text)).status).toBe(200);
      expect((await media.completeUpload(ctx, a2.uploadId, client)).versions[0].status).toBe('verified');
    });

    it('completing before uploading is a retryable conflict that changes nothing', async () => {
      const asset = await newAsset();
      const body = wav();
      const auth = await authorize(asset.id, body);
      expect((await reject(media.completeUpload(ctx, auth.uploadId, client))).getStatus()).toBe(409);
      expect((await put(auth.upload, body)).status).toBe(200);
      expect((await media.completeUpload(ctx, auth.uploadId, client)).versions[0].status).toBe('verified');
    });
  });

  describe('presigned URL scope and expiry (real S3 signature checks)', () => {
    it('a presigned PUT is bound to its exact body: wrong length, type or checksum is refused by the store', async () => {
      const asset = await newAsset();
      const body = wav();
      const auth = await authorize(asset.id, body);
      // Wrong length: the HTTP client itself refuses to send a body that disagrees with content-length,
      // so an attacker would omit/alter the header; the store then rejects it because the length is signed.
      const { 'content-length': _len, ...withoutLength } = auth.upload.headers;
      expect((await put({ ...auth.upload, headers: withoutLength }, wav(100))).status).toBeGreaterThanOrEqual(400);
      expect((await put({ ...auth.upload, headers: { ...auth.upload.headers, 'content-type': 'text/html' } }, body)).status).toBeGreaterThanOrEqual(400);
      expect((await put({ ...auth.upload, headers: { ...auth.upload.headers, 'x-amz-checksum-sha256': Buffer.alloc(32).toString('base64') } }, body)).status).toBeGreaterThanOrEqual(400);
      expect((await put(auth.upload, body)).status).toBe(200);
    });

    it('a presigned URL cannot be repointed at another key', async () => {
      const a = await newAsset();
      const body = wav();
      const auth = await authorize(a.id, body);
      const forged = new URL(auth.upload.url);
      forged.pathname = forged.pathname.replace(auth.uploadId, randomBytes(16).toString('hex'));
      expect((await put({ ...auth.upload, url: forged.toString() }, body)).status).toBe(403);
      const rivalKey = `quarantine/t/${rivalCtx.tenantId}/${randomBytes(8).toString('hex')}`;
      const hijack = new URL(auth.upload.url);
      hijack.pathname = hijack.pathname.replace(`quarantine/t/${ctx.tenantId}/${auth.uploadId}`, rivalKey);
      expect((await put({ ...auth.upload, url: hijack.toString() }, body)).status).toBe(403);
    });

    it('presigned URLs expire', async () => {
      const key = `quarantine/t/${ctx.tenantId}/expiry-${randomBytes(4).toString('hex')}`;
      const body = Buffer.from('expiry test');
      const putUrl = await store.presignPut({ key, contentType: 'text/plain', contentLength: body.length, sha256Hex: sha(body), expiresInSeconds: 1 });
      await store.putObject(`${key}-get`, body, 'text/plain');
      const getUrl = await store.presignGet({ key: `${key}-get`, expiresInSeconds: 1, downloadFilename: 'a.txt', contentType: 'text/plain' });
      await new Promise((r) => setTimeout(r, 2500));
      expect((await put(putUrl, body)).status).toBe(403);
      expect((await fetch(getUrl.url)).status).toBe(403);
      await store.delete(`${key}-get`);
    });

    it('a presigned GET for one object cannot fetch another', async () => {
      const a = await newAsset();
      const b1 = wav();
      const up1 = await authorize(a.id, b1);
      await put(up1.upload, b1);
      await media.completeUpload(ctx, up1.uploadId, client);
      const dl = await media.downloadUrl(ctx, a.id, 'latest', client);
      const forged = new URL(dl.url);
      forged.pathname = forged.pathname.replace(`/v1/`, `/v2/`);
      expect((await fetch(forged.toString())).status).toBe(403);
    });

    it('the bucket is private: unsigned requests are denied', async () => {
      const a = await newAsset();
      const body = wav();
      const auth = await authorize(a.id, body);
      await put(auth.upload, body);
      await media.completeUpload(ctx, auth.uploadId, client);
      const { rows: [v] } = await owner.query('SELECT object_key FROM media_asset_versions WHERE id = $1', [auth.versionId]);
      const bare = `${process.env.S3_ENDPOINT}/${process.env.S3_BUCKET}/${v.object_key}`;
      expect((await fetch(bare)).status).toBeGreaterThanOrEqual(400);
    });

    it('lifecycle rule expiring quarantine/ is applied to the bucket', async () => {
      await media.ensureReady();
      const s3 = new S3Client({ region: 'us-east-1', endpoint: process.env.S3_ENDPOINT, forcePathStyle: true, credentials: { accessKeyId: process.env.S3_ACCESS_KEY!, secretAccessKey: process.env.S3_SECRET_KEY! } });
      const cfg = await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket: process.env.S3_BUCKET }));
      expect(cfg.Rules?.some((r) => r.Filter?.Prefix === 'quarantine/' && r.Expiration?.Days === 1 && r.Status === 'Enabled')).toBe(true);
      s3.destroy();
    });
  });

  describe('tenant isolation and authorisation', () => {
    it('another tenant cannot see, upload to, complete, or download an asset', async () => {
      const a = await newAsset();
      const body = wav();
      const auth = await authorize(a.id, body);
      await put(auth.upload, body);
      expect((await reject(media.getAsset(rivalCtx, a.id))).getStatus()).toBe(404);
      expect((await reject(media.authorizeUpload(rivalCtx, a.id, { filename: 'x.wav', mimeType: 'audio/wav', sizeBytes: 10, sha256: sha(Buffer.from('y')) }, null, client))).getStatus()).toBe(404);
      expect((await reject(media.completeUpload(rivalCtx, auth.uploadId, client))).getStatus()).toBe(404);
      await media.completeUpload(ctx, auth.uploadId, client);
      expect((await reject(media.downloadUrl(rivalCtx, a.id, 'latest', client))).getStatus()).toBe(404);
    });

    it('only the uploader (or an archive-capable manager) may complete an upload', async () => {
      const creator = await inviteMember(t, me, 'creator', 'mediacreator');
      const creatorCtx = await authFor(t, creator);
      const a = await newAsset();
      const body = wav();
      const auth = await authorize(a.id, body);
      await put(auth.upload, body);
      expect((await reject(media.completeUpload(creatorCtx, auth.uploadId, client))).getStatus()).toBe(403);
      expect((await media.completeUpload(ctx, auth.uploadId, client)).versions[0].status).toBe('verified'); // the owner may
    });

    it('unverified / rejected versions are never downloadable', async () => {
      const a = await newAsset();
      await authorize(a.id, wav());
      expect((await reject(media.downloadUrl(ctx, a.id, 'latest', client))).getStatus()).toBe(404);
    });

    it('an asset cannot be linked to another tenant\'s catalogue item', async () => {
      const { rows: [w] } = await owner.query("INSERT INTO musical_works (tenant_id, title) VALUES ($1, 'Rival Song') RETURNING id", [rivalCtx.tenantId]);
      expect((await reject(media.createAsset(ctx, { name: 'x', assetKind: 'audio', workId: w.id }, client))).getStatus()).toBe(404);
    });
  });

  describe('concurrency and idempotency', () => {
    it('concurrent uploads of one asset get distinct, gapless versions', async () => {
      const a = await newAsset();
      const results = await Promise.all(Array.from({ length: 6 }, () => authorize(a.id, wav())));
      expect(results.map((r) => r.version).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('Idempotency-Key replays the same upload; a different payload under the same key conflicts', async () => {
      const a = await newAsset();
      const body = wav();
      const key = `idem-${randomBytes(6).toString('hex')}`;
      const first = await authorize(a.id, body, 'audio/wav', key);
      const replay = await authorize(a.id, body, 'audio/wav', key);
      expect(replay).toMatchObject({ uploadId: first.uploadId, versionId: first.versionId, replayed: true });
      expect((await reject(authorize(a.id, wav(), 'audio/wav', key))).getStatus()).toBe(409);
      expect((await media.getAsset(ctx, a.id)).versions).toHaveLength(1);
    });

    it('completing is idempotent, including concurrent completions', async () => {
      const a = await newAsset();
      const body = wav();
      const auth = await authorize(a.id, body);
      await put(auth.upload, body);
      const results = await Promise.all([1, 2, 3].map(() => media.completeUpload(ctx, auth.uploadId, client).then((v) => v.versions[0].status, (e: AppError) => e.getStatus())));
      expect(results.filter((r) => r === 'verified').length).toBeGreaterThanOrEqual(1);
      expect(results.every((r) => r === 'verified' || r === 409)).toBe(true);
      expect((await media.completeUpload(ctx, auth.uploadId, client)).versions[0].status).toBe('verified');
      const { rows } = await owner.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'media_upload.verified' AND target_id = $1", [a.id]);
      expect(rows[0].n).toBe(1); // exactly one verification recorded
    });
  });

  describe('storage-provider failure', () => {
    it('an outage while verifying returns 503 and leaves the upload retryable', async () => {
      const a = await newAsset();
      const body = wav();
      const auth = await authorize(a.id, body);
      await put(auth.upload, body);
      jest.spyOn(store, 'head').mockRejectedValueOnce(new StorageError('down', 'unavailable', true));
      expect((await reject(media.completeUpload(ctx, auth.uploadId, client))).getStatus()).toBe(503);
      expect((await media.getAsset(ctx, a.id)).versions[0].status).toBe('quarantined');
      expect((await media.completeUpload(ctx, auth.uploadId, client)).versions[0].status).toBe('verified');
    });

    it('a failed copy never produces a verified version', async () => {
      const a = await newAsset();
      const body = wav();
      const auth = await authorize(a.id, body);
      await put(auth.upload, body);
      jest.spyOn(store, 'copy').mockRejectedValueOnce(new StorageError('down', 'unavailable', true));
      expect((await reject(media.completeUpload(ctx, auth.uploadId, client))).getStatus()).toBe(503);
      expect((await media.getAsset(ctx, a.id)).versions[0].status).toBe('quarantined');
      expect(await store.head(`quarantine/t/${ctx.tenantId}/${auth.uploadId}`)).not.toBeNull(); // evidence kept for retry
    });

    it('a failed quarantine delete after verification does not undo the verified version', async () => {
      const a = await newAsset();
      const body = wav();
      const auth = await authorize(a.id, body);
      await put(auth.upload, body);
      jest.spyOn(store, 'delete').mockRejectedValueOnce(new StorageError('down', 'unavailable', true));
      expect((await media.completeUpload(ctx, auth.uploadId, client)).versions[0].status).toBe('verified'); // lifecycle reaps the leftover
    });

    it('presign failure surfaces as 503, not a 500', async () => {
      const a = await newAsset();
      jest.spyOn(store, 'presignPut').mockRejectedValueOnce(new StorageError('down', 'unavailable', true));
      expect((await reject(authorize(a.id, wav()))).getStatus()).toBe(503);
    });
  });

  describe('orphan cleanup', () => {
    it('abandoned uploads are expired, their versions rejected and objects deleted; live uploads are untouched', async () => {
      const a = await newAsset();
      const abandoned = await authorize(a.id, wav());
      await put(abandoned.upload, wav().length === 0 ? Buffer.alloc(0) : Buffer.alloc(0)).catch(() => undefined);
      await store.putObject(`quarantine/t/${ctx.tenantId}/${abandoned.uploadId}`, Buffer.from('left behind'), 'audio/wav');
      const live = await authorize(a.id, wav());
      await owner.query("UPDATE media_uploads SET expires_at = now() - interval '3 hours' WHERE id = $1", [abandoned.uploadId]);

      const result = await media.cleanupAbandoned(500);
      expect(result.expired).toBeGreaterThanOrEqual(1);
      const view = await media.getAsset(ctx, a.id);
      expect(view.versions.find((v) => v.id === abandoned.versionId)).toMatchObject({ status: 'rejected', rejectionReason: 'upload expired' });
      expect(view.versions.find((v) => v.id === live.versionId)?.status).toBe('quarantined');
      expect(await store.head(`quarantine/t/${ctx.tenantId}/${abandoned.uploadId}`)).toBeNull();
      expect((await reject(media.completeUpload(ctx, abandoned.uploadId, client))).getStatus()).toBe(409);
    });

    it('the cleanup entry point exposes no more than open, expired uploads', async () => {
      const { rows } = await owner.query(
        `SELECT p.prosecdef, has_function_privilege('public', p.oid, 'EXECUTE') AS pub FROM pg_proc p WHERE p.proname = 'media_list_abandoned_uploads'`);
      expect(rows[0]).toEqual({ prosecdef: true, pub: false });
    });
  });
});
