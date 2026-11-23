import {
  CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';

export type LockMode = 'GOVERNANCE' | 'COMPLIANCE';

export interface AnchorPutResult {
  versionId: string | null;
}

/**
 * Write-once storage for evidence anchors.
 *
 * Contract: `put` stores bytes that CANNOT be altered or deleted until `retainUntil`
 * (S3 Object Lock). `get` reads a specific immutable VERSION, so even if someone
 * overwrites the key later, verification still sees the original anchor.
 */
export interface AnchorStore {
  readonly name: string;
  ensureReady(): Promise<void>;
  put(key: string, body: Buffer, retainUntil: Date, mode: LockMode): Promise<AnchorPutResult>;
  get(key: string, versionId: string | null): Promise<Buffer | null>;
  exists(key: string): Promise<boolean>;
}
export const ANCHOR_STORE = Symbol('ANCHOR_STORE');

export interface S3AnchorConfig {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export class S3AnchorStore implements AnchorStore {
  readonly name = 's3-object-lock';
  private readonly s3: S3Client;

  constructor(private readonly cfg: S3AnchorConfig) {
    this.s3 = new S3Client({
      region: cfg.region, endpoint: cfg.endpoint, forcePathStyle: cfg.forcePathStyle, maxAttempts: 3,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  }

  /** Object Lock can only be enabled when the bucket is CREATED, so the bucket is created with it. */
  async ensureReady(): Promise<void> {
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.cfg.bucket }));
    } catch (e) {
      if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw e;
      await this.s3.send(new CreateBucketCommand({ Bucket: this.cfg.bucket, ObjectLockEnabledForBucket: true }));
    }
  }

  async put(key: string, body: Buffer, retainUntil: Date, mode: LockMode): Promise<AnchorPutResult> {
    const r = await this.s3.send(new PutObjectCommand({
      Bucket: this.cfg.bucket, Key: key, Body: body, ContentType: 'application/json',
      ChecksumSHA256: createHash('sha256').update(body).digest('base64'),
      ObjectLockMode: mode, ObjectLockRetainUntilDate: retainUntil,
    }));
    return { versionId: r.VersionId ?? null };
  }

  async get(key: string, versionId: string | null): Promise<Buffer | null> {
    try {
      const r = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key, ...(versionId ? { VersionId: versionId } : {}) }));
      return Buffer.from(await r.Body!.transformToByteArray());
    } catch (e) {
      const m = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (m === 404) return null;
      throw e;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return true;
    } catch (e) {
      if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false;
      throw e;
    }
  }

  /** TEST/OPS helper: attempt to delete a specific version (expected to be refused while locked). */
  deleteVersion(key: string, versionId: string): Promise<unknown> {
    return this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key, VersionId: versionId }));
  }
}

/** In-memory store for unit tests: honours "write once" for versions. */
export class FakeAnchorStore implements AnchorStore {
  readonly name = 'fake';
  readonly objects = new Map<string, { body: Buffer; retainUntil: Date; mode: LockMode }[]>();
  async ensureReady(): Promise<void> {}
  async put(key: string, body: Buffer, retainUntil: Date, mode: LockMode): Promise<AnchorPutResult> {
    const versions = this.objects.get(key) ?? [];
    versions.push({ body, retainUntil, mode });
    this.objects.set(key, versions);
    return { versionId: String(versions.length) };
  }
  async get(key: string, versionId: string | null): Promise<Buffer | null> {
    const v = this.objects.get(key);
    if (!v) return null;
    return (versionId ? v[Number(versionId) - 1] : v[v.length - 1])?.body ?? null;
  }
  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }
}
