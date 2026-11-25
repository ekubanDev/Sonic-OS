import { HttpStatus, Injectable, Inject, Logger } from '@nestjs/common';
import { fromBuffer } from 'file-type';
import { createHash, randomUUID } from 'node:crypto';
import { AppError, Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { AppConfigService } from '../../config/app-config.service';
import { DatabaseService, PgError } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { CANONICAL_MIME, AssetKind, canonicalOf, checkDeclaration, judgeContent } from './media-policy';
import { LifecycleRule, OBJECT_STORE, ObjectStore, PresignedRequest, StorageError } from './object-store';

/** Quarantine objects that never get finalised are removed by the bucket itself after this many days. */
export const LIFECYCLE_RULES: LifecycleRule[] = [{ id: 'expire-quarantine', prefix: 'quarantine/', expireAfterDays: 1 }];
const SNIFF_BYTES = 4100;

export interface AssetView {
  id: string;
  name: string;
  assetKind: AssetKind;
  status: string;
  workId: string | null;
  recordingId: string | null;
  audiovisualWorkId: string | null;
  artistId: string | null;
  createdAt: Date;
  versions: { id: string; version: number; status: string; sizeBytes: string; sha256: string; mimeType: string | null; originalFilename: string | null; verifiedAt: Date | null; rejectionReason: string | null; createdAt: Date }[];
}

export interface UploadAuthorization {
  uploadId: string;
  versionId: string;
  version: number;
  upload: PresignedRequest;
  replayed: boolean;
}

interface AssetRow {
  id: string; name: string; asset_kind: AssetKind; status: string; work_id: string | null; recording_id: string | null;
  audiovisual_work_id: string | null; artist_id: string | null; created_at: Date;
}
interface VersionRow {
  id: string; version: number; status: string; size_bytes: string; sha256: Buffer; detected_mime: string | null;
  original_filename: string | null; verified_at: Date | null; rejection_reason: string | null; created_at: Date;
}

const unavailable = () => new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'INTERNAL_ERROR', 'Media storage is temporarily unavailable; please retry');
const unprocessable = (msg: string) => new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'VALIDATION_FAILED', msg);

/**
 * Media registration. The core rule: an upload is NOT valid because the client
 * says so. A file becomes a usable (verified) asset version only after the
 * SERVER has re-read the stored bytes and confirmed size, SHA-256 and real
 * content type against what was promised.
 *
 *   authorize ─► client PUTs to quarantine/ ─► complete ─► verify ─► copy to
 *   assets/ ─► DB: verified ─► delete quarantine copy
 *
 * Every failure path leaves either a terminal 'rejected' record plus a deleted
 * object, or an untouched 'authorized' upload that can be retried.
 */
@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private ready?: Promise<void>;

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly config: AppConfigService,
    @Inject(OBJECT_STORE) readonly store: ObjectStore,
  ) {}

  /** Lazily creates the private bucket and applies lifecycle rules once; retried if storage was down. */
  ensureReady(): Promise<void> {
    this.ready ??= this.store.ensureReady(LIFECYCLE_RULES).catch((e) => {
      this.ready = undefined;
      throw e;
    });
    return this.ready;
  }

  private async withStorage<T>(fn: () => Promise<T>): Promise<T> {
    try {
      await this.ensureReady();
      return await fn();
    } catch (e) {
      if (e instanceof StorageError) {
        this.logger.warn(`storage ${e.code}: ${e.message}`);
        throw e.retryable ? unavailable() : new AppError(HttpStatus.BAD_GATEWAY, 'INTERNAL_ERROR', 'Media storage rejected the request');
      }
      throw e;
    }
  }

  private ctx(auth: AuthContext) {
    return { userId: auth.userId, tenantId: auth.tenantId };
  }

  // ------------------------------------------------------------- assets ---
  async createAsset(
    auth: AuthContext,
    dto: { name: string; assetKind: AssetKind; workId?: string; recordingId?: string; audiovisualWorkId?: string; artistId?: string },
    client: ClientMeta,
  ): Promise<AssetView> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      let id: string;
      try {
        id = await tx.savepoint(async () => (await tx.one<{ id: string }>(
          `INSERT INTO media_assets (tenant_id, name, asset_kind, work_id, recording_id, audiovisual_work_id, artist_id, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [auth.tenantId, dto.name, dto.assetKind, dto.workId ?? null, dto.recordingId ?? null, dto.audiovisualWorkId ?? null, dto.artistId ?? null, auth.userId],
        )).id);
      } catch (e) {
        // Composite FK → the referenced subject is not in this tenant (indistinguishable from "does not exist").
        if (PgError.isForeignKeyViolation(e)) throw Errors.notFound('Referenced catalogue item');
        if (PgError.isCheckViolation(e)) throw Errors.badRequest('An asset can represent only one catalogue item');
        throw e;
      }
      await this.audit.record(tx, { action: 'media_asset.created', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'media_asset', targetId: id, metadata: { kind: dto.assetKind }, client });
      return this.getTx(tx, id);
    });
  }

  getAsset(auth: AuthContext, id: string): Promise<AssetView> {
    return this.db.withContext(this.ctx(auth), (tx) => this.getTx(tx, id));
  }

  async listAssets(auth: AuthContext, filter: { recordingId?: string; workId?: string; kind?: string; limit: number }): Promise<Omit<AssetView, 'versions'>[]> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      const rows = await tx.many<AssetRow>(
        `SELECT id, name, asset_kind, status, work_id, recording_id, audiovisual_work_id, artist_id, created_at FROM media_assets
          WHERE ($1::uuid IS NULL OR recording_id = $1) AND ($2::uuid IS NULL OR work_id = $2) AND ($3::text IS NULL OR asset_kind = $3)
          ORDER BY created_at DESC LIMIT $4`,
        [filter.recordingId ?? null, filter.workId ?? null, filter.kind ?? null, filter.limit],
      );
      return rows.map(toAsset);
    });
  }

  private async getTx(tx: import('../../database/database.service').Tx, id: string): Promise<AssetView> {
    const a = await tx.maybeOne<AssetRow>(
      'SELECT id, name, asset_kind, status, work_id, recording_id, audiovisual_work_id, artist_id, created_at FROM media_assets WHERE id = $1', [id]);
    if (!a) throw Errors.notFound('Media asset');
    const versions = await tx.many<VersionRow>(
      `SELECT id, version, status, size_bytes, sha256, detected_mime, original_filename, verified_at, rejection_reason, created_at
         FROM media_asset_versions WHERE asset_id = $1 ORDER BY version`, [id]);
    return {
      ...toAsset(a),
      versions: versions.map((v) => ({
        id: v.id, version: v.version, status: v.status, sizeBytes: v.size_bytes, sha256: v.sha256.toString('hex'), mimeType: v.detected_mime,
        originalFilename: v.original_filename, verifiedAt: v.verified_at, rejectionReason: v.rejection_reason, createdAt: v.created_at,
      })),
    };
  }

  // ------------------------------------------------------------ uploads ---
  /**
   * Step 1: authorise an upload. Validates the DECLARED type/size against the
   * asset kind's policy, reserves a quarantined version, and returns a
   * presigned PUT scoped to one key, type, exact length and SHA-256.
   * Idempotent per Idempotency-Key.
   */
  async authorizeUpload(
    auth: AuthContext, assetId: string, dto: { filename: string; mimeType: string; sizeBytes: number; sha256: string },
    idempotencyKey: string | null, client: ClientMeta,
  ): Promise<UploadAuthorization> {
    const sha256 = Buffer.from(dto.sha256, 'hex');
    const reserved = await this.db.withContext(this.ctx(auth), async (tx) => {
      if (idempotencyKey) {
        const prior = await tx.maybeOne<{ id: string; version_id: string; status: string; expected_size: string; expected_sha256: Buffer; declared_mime: string; quarantine_key: string; version: number; asset_id: string }>(
          `SELECT u.id, u.version_id, u.status, u.expected_size, u.expected_sha256, u.declared_mime, u.quarantine_key, v.version, u.asset_id
             FROM media_uploads u JOIN media_asset_versions v ON v.id = u.version_id WHERE u.idempotency_key = $1`, [idempotencyKey]);
        if (prior) {
          if (prior.asset_id !== assetId || Number(prior.expected_size) !== dto.sizeBytes || !prior.expected_sha256.equals(sha256)) {
            throw Errors.conflict('This Idempotency-Key was already used for a different upload');
          }
          return { uploadId: prior.id, versionId: prior.version_id, version: prior.version, quarantineKey: prior.quarantine_key, mime: prior.declared_mime, replayed: true, status: prior.status };
        }
      }
      const asset = await tx.maybeOne<{ asset_kind: AssetKind; status: string }>('SELECT asset_kind, status FROM media_assets WHERE id = $1', [assetId]);
      if (!asset) throw Errors.notFound('Media asset');
      if (asset.status !== 'active') throw Errors.conflict('This asset is archived');
      const decl = checkDeclaration(asset.asset_kind, dto.mimeType, dto.sizeBytes, this.config.get('MEDIA_MAX_BYTES'));
      if (!decl.ok) throw unprocessable(decl.reason);

      const uploadId = randomUUID();
      const quarantineKey = `quarantine/t/${auth.tenantId}/${uploadId}`;
      const mime = CANONICAL_MIME[decl.canonical];
      const ver = await tx.one<{ id: string; version: number }>(
        `INSERT INTO media_asset_versions (tenant_id, asset_id, object_key, sha256, size_bytes, declared_mime, original_filename, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, version`,
        [auth.tenantId, assetId, quarantineKey, sha256, dto.sizeBytes, mime, dto.filename.slice(0, 255), auth.userId],
      );
      await tx.exec(
        `INSERT INTO media_uploads (id, tenant_id, asset_id, version_id, idempotency_key, quarantine_key, expected_size, expected_sha256, declared_mime, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10), $11)`,
        [uploadId, auth.tenantId, assetId, ver.id, idempotencyKey, quarantineKey, dto.sizeBytes, sha256, mime, this.config.get('MEDIA_UPLOAD_URL_TTL_SECONDS'), auth.userId],
      );
      await this.audit.record(tx, {
        action: 'media_upload.authorized', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'media_asset', targetId: assetId,
        metadata: { uploadId, version: ver.version, sizeBytes: dto.sizeBytes, mime }, client,
      });
      return { uploadId, versionId: ver.id, version: ver.version, quarantineKey, mime, replayed: false, status: 'authorized' };
    });
    if (reserved.status !== 'authorized') throw Errors.conflict(`This upload is already ${reserved.status}`);

    const upload = await this.withStorage(() => this.store.presignPut({
      key: reserved.quarantineKey, contentType: reserved.mime, contentLength: dto.sizeBytes, sha256Hex: dto.sha256,
      expiresInSeconds: this.config.get('MEDIA_UPLOAD_URL_TTL_SECONDS'),
    }));
    return { uploadId: reserved.uploadId, versionId: reserved.versionId, version: reserved.version, upload, replayed: reserved.replayed };
  }

  /**
   * Stores bytes that SONIC itself obtained (for example a provider's generated audio) through the SAME trust
   * path as a browser upload: declare -> write to quarantine -> the server re-reads the object and verifies size,
   * SHA-256 and sniffed type -> only then does the version become `verified`. Server-produced bytes get no shortcut:
   * a provider could return a mislabelled or oversized file as easily as a user can.
   *
   * Idempotent per `idempotencyKey` (use a deterministic key such as `gen:<attemptId>:<index>`): a retry after a
   * crash returns the already-verified asset, or resumes an unfinished upload, and never creates a second asset.
   */
  async ingestBytes(
    auth: AuthContext,
    p: { name: string; assetKind: AssetKind; filename: string; mimeType: string; bytes: Buffer; idempotencyKey: string },
    client: ClientMeta,
  ): Promise<AssetView> {
    const sha256 = createHash('sha256').update(p.bytes).digest('hex');
    const prior = await this.db.withContext(this.ctx(auth), (tx) => tx.maybeOne<{ id: string; asset_id: string; status: string; quarantine_key: string }>(
      'SELECT id, asset_id, status, quarantine_key FROM media_uploads WHERE idempotency_key = $1', [p.idempotencyKey]));
    if (prior?.status === 'finalized') return this.getAsset(auth, prior.asset_id);

    const assetId = prior?.asset_id ?? (await this.createAsset(auth, { name: p.name, assetKind: p.assetKind }, client)).id;
    const authorization = await this.authorizeUpload(auth, assetId, { filename: p.filename, mimeType: p.mimeType, sizeBytes: p.bytes.length, sha256 }, p.idempotencyKey, client);
    const quarantineKey = prior?.quarantine_key ?? `quarantine/t/${auth.tenantId}/${authorization.uploadId}`;
    await this.withStorage(() => this.store.put(quarantineKey, p.bytes, { contentType: authorization.upload.headers['content-type'] ?? p.mimeType, sha256Hex: sha256 }));
    return this.completeUpload(auth, authorization.uploadId, client);
  }

  /**
   * Step 2: finalise. The server re-reads the quarantined object and verifies
   * size, SHA-256 and sniffed content type before anything is marked usable.
   */
  async completeUpload(auth: AuthContext, uploadId: string, client: ClientMeta): Promise<AssetView> {
    const up = await this.db.withContext(this.ctx(auth), async (tx) => {
      const u = await tx.maybeOne<{
        id: string; asset_id: string; version_id: string; status: string; quarantine_key: string; expected_size: string;
        expected_sha256: Buffer; declared_mime: string; created_by: string | null; asset_kind: AssetKind; version: number;
      }>(
        `SELECT u.id, u.asset_id, u.version_id, u.status, u.quarantine_key, u.expected_size, u.expected_sha256, u.declared_mime, u.created_by,
                a.asset_kind, v.version
           FROM media_uploads u JOIN media_assets a ON a.id = u.asset_id JOIN media_asset_versions v ON v.id = u.version_id WHERE u.id = $1`, [uploadId]);
      if (!u) throw Errors.notFound('Upload');
      // Uploader finishes their own upload; managers (catalogue:archive) can finish anyone's.
      if (u.created_by !== auth.userId && !auth.permissions.has('catalogue:archive')) throw Errors.forbidden('Only the uploader can complete this upload');
      return u;
    });
    if (up.status === 'finalized') return this.getAsset(auth, up.asset_id); // idempotent
    if (up.status !== 'authorized') throw Errors.conflict(`This upload is ${up.status}`);

    const expectedSize = Number(up.expected_size);
    const verdict = await this.withStorage(async () => {
      const head = await this.store.head(up.quarantine_key);
      if (!head) return { kind: 'missing' as const };
      // Check the declared length BEFORE reading anything: never stream an oversized object.
      if (head.size !== expectedSize) return { kind: 'reject' as const, reason: `Stored size ${head.size} does not match declared size ${expectedSize}` };
      const hash = createHash('sha256');
      const headBytes: Buffer[] = [];
      let seen = 0;
      for await (const chunk of await this.store.read(up.quarantine_key)) {
        seen += chunk.length;
        if (seen > expectedSize) return { kind: 'reject' as const, reason: 'Object grew beyond its declared size' };
        hash.update(chunk);
        if (headBytes.reduce((n, b) => n + b.length, 0) < SNIFF_BYTES) headBytes.push(Buffer.from(chunk));
      }
      const first = Buffer.concat(headBytes).subarray(0, SNIFF_BYTES);
      if (!hash.digest().equals(up.expected_sha256)) return { kind: 'reject' as const, reason: 'SHA-256 checksum mismatch' };
      const sniffed = (await fromBuffer(first))?.mime;
      const declared = canonicalOf(up.declared_mime)!;
      const j = judgeContent(up.asset_kind, declared, sniffed, first);
      return j.ok ? { kind: 'ok' as const, canonical: j.canonical } : { kind: 'reject' as const, reason: j.reason };
    });

    if (verdict.kind === 'missing') throw Errors.conflict('No file has been uploaded yet; upload to the presigned URL first');
    if (verdict.kind === 'reject') {
      await this.reject(auth, up, verdict.reason, client);
      throw unprocessable(`Upload rejected: ${verdict.reason}`);
    }

    // Verified. Copy to the permanent, tenant-scoped key, then commit, THEN delete the quarantine copy.
    const sha = up.expected_sha256.toString('hex');
    const finalKey = `assets/t/${auth.tenantId}/${up.asset_id}/v${up.version}/${sha}`;
    await this.withStorage(() => this.store.copy(up.quarantine_key, finalKey));
    await this.db.withContext(this.ctx(auth), async (tx) => {
      const locked = await tx.one<{ status: string }>('SELECT status FROM media_uploads WHERE id = $1 FOR UPDATE', [up.id]);
      if (locked.status !== 'authorized') return; // lost a race to a concurrent complete; its result stands
      await tx.exec(
        "UPDATE media_asset_versions SET status = 'verified', object_key = $2, detected_mime = $3, verified_at = now() WHERE id = $1",
        [up.version_id, finalKey, CANONICAL_MIME[verdict.canonical]],
      );
      await tx.exec("UPDATE media_uploads SET status = 'finalized', final_key = $2, finalized_at = now() WHERE id = $1", [up.id, finalKey]);
      await this.audit.record(tx, {
        action: 'media_upload.verified', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'media_asset', targetId: up.asset_id,
        metadata: { uploadId: up.id, version: up.version, sha256: sha, mime: CANONICAL_MIME[verdict.canonical] }, client,
      });
    });
    await this.store.delete(up.quarantine_key).catch((e) => this.logger.warn(`quarantine delete failed (lifecycle will reap): ${(e as Error).message}`));
    return this.getAsset(auth, up.asset_id);
  }

  private async reject(auth: AuthContext, up: { id: string; asset_id: string; version_id: string; quarantine_key: string }, reason: string, client: ClientMeta): Promise<void> {
    await this.db.withContext(this.ctx(auth), async (tx) => {
      await tx.exec("UPDATE media_asset_versions SET status = 'rejected', rejection_reason = $2 WHERE id = $1 AND status = 'quarantined'", [up.version_id, reason.slice(0, 500)]);
      await tx.exec("UPDATE media_uploads SET status = 'rejected', rejection_reason = $2 WHERE id = $1 AND status = 'authorized'", [up.id, reason.slice(0, 500)]);
      await this.audit.record(tx, {
        action: 'media_upload.rejected', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'media_asset', targetId: up.asset_id,
        metadata: { uploadId: up.id, reason }, client,
      });
    });
    // A rejected object must not linger: it is untrusted content.
    await this.store.delete(up.quarantine_key).catch((e) => this.logger.warn(`rejected-object delete failed: ${(e as Error).message}`));
  }

  // ----------------------------------------------------------- download ---
  /** Issues a short-lived presigned GET for a VERIFIED version only; the issuance is audited. */
  async downloadUrl(auth: AuthContext, assetId: string, version: number | 'latest', client: ClientMeta) {
    const v = await this.db.withContext(this.ctx(auth), async (tx) => {
      const row = await tx.maybeOne<{ id: string; version: number; object_key: string; detected_mime: string; original_filename: string | null; size_bytes: string; sha256: Buffer }>(
        `SELECT id, version, object_key, detected_mime, original_filename, size_bytes, sha256 FROM media_asset_versions
          WHERE asset_id = $1 AND status = 'verified' AND ($2::int IS NULL OR version = $2) ORDER BY version DESC LIMIT 1`,
        [assetId, version === 'latest' ? null : version],
      );
      if (!row) throw Errors.notFound('Verified media version');
      await this.audit.record(tx, {
        action: 'media.download_url_issued', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'media_asset', targetId: assetId,
        metadata: { version: row.version }, client,
      });
      return row;
    });
    const signed = await this.withStorage(() => this.store.presignGet({
      key: v.object_key, expiresInSeconds: this.config.get('MEDIA_DOWNLOAD_URL_TTL_SECONDS'),
      downloadFilename: v.original_filename ?? `asset-${assetId}-v${v.version}`, contentType: v.detected_mime,
    }));
    return { version: v.version, url: signed.url, expiresAt: signed.expiresAt, sizeBytes: v.size_bytes, sha256: v.sha256.toString('hex') };
  }

  // ------------------------------------------------------------ cleanup ---
  /**
   * Orphan cleanup (worker job): uploads whose presigned URL expired over an
   * hour ago and were never finalised are expired, their versions rejected and
   * the quarantined object deleted. Safe to run concurrently / repeatedly.
   * (Objects that were uploaded with no DB record at all are reaped by the
   * bucket lifecycle rule on quarantine/.)
   */
  async cleanupAbandoned(limit = 100): Promise<{ expired: number; failed: number }> {
    const rows = await this.db.anonymous((tx) => tx.many<{ upload_id: string; tenant_id: string; quarantine_key: string }>('SELECT * FROM media_list_abandoned_uploads($1)', [limit]));
    let expired = 0;
    let failed = 0;
    for (const r of rows) {
      try {
        await this.db.withContext({ tenantId: r.tenant_id }, async (tx) => {
          const u = await tx.maybeOne<{ version_id: string; status: string }>('SELECT version_id, status FROM media_uploads WHERE id = $1 FOR UPDATE', [r.upload_id]);
          if (!u || u.status !== 'authorized') return;
          await tx.exec("UPDATE media_asset_versions SET status = 'rejected', rejection_reason = 'upload expired' WHERE id = $1 AND status = 'quarantined'", [u.version_id]);
          await tx.exec("UPDATE media_uploads SET status = 'expired', rejection_reason = 'upload expired' WHERE id = $1", [r.upload_id]);
          await this.audit.record(tx, { action: 'media_upload.expired', tenantId: r.tenant_id, targetType: 'media_upload', targetId: r.upload_id });
        });
        await this.store.delete(r.quarantine_key);
        expired++;
      } catch (e) {
        failed++;
        this.logger.warn(`cleanup of upload ${r.upload_id} failed: ${(e as Error).message}`);
      }
    }
    return { expired, failed };
  }
}

const toAsset = (a: AssetRow): Omit<AssetView, 'versions'> => ({
  id: a.id, name: a.name, assetKind: a.asset_kind, status: a.status, workId: a.work_id, recordingId: a.recording_id,
  audiovisualWorkId: a.audiovisual_work_id, artistId: a.artist_id, createdAt: a.created_at,
});
