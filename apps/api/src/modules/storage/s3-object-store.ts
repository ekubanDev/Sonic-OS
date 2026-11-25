import {
  CopyObjectCommand, CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand,
  PutBucketLifecycleConfigurationCommand, PutObjectCommand, S3Client, S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  LifecycleRule, ObjectHead, ObjectStore, PresignedRequest, PresignGetParams, PresignPutParams, StorageError,
} from './object-store';

export interface S3Config {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

/**
 * S3-compatible adapter (AWS S3, MinIO, ...). Credentials come from validated
 * configuration, never from code. The client connects lazily, so the API
 * boots even when storage is down (media endpoints then fail with 503).
 */
export class S3ObjectStore implements ObjectStore {
  readonly name = 's3';
  private readonly s3: S3Client;

  constructor(private readonly cfg: S3Config) {
    this.s3 = new S3Client({
      region: cfg.region,
      endpoint: cfg.endpoint,
      forcePathStyle: cfg.forcePathStyle,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      // Only compute checksums when we ask for them; keeps presigned URLs predictable across S3-compatible stores.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      maxAttempts: 3,
    });
  }

  private wrap(e: unknown): StorageError {
    if (e instanceof StorageError) return e;
    const err = e as S3ServiceException & { name?: string; $metadata?: { httpStatusCode?: number } };
    const status = err.$metadata?.httpStatusCode;
    if (status === 404 || err.name === 'NotFound' || err.name === 'NoSuchKey') return new StorageError('Object not found', 'not_found', false);
    if (status === 403) return new StorageError('Storage denied the request', 'denied', false);
    if (status && status >= 400 && status < 500) return new StorageError(`Storage rejected the request (${status})`, 'invalid', false);
    return new StorageError(`Storage unavailable: ${err.name ?? 'error'}`, 'unavailable', true);
  }

  async ensureReady(rules: LifecycleRule[]): Promise<void> {
    try {
      try {
        await this.s3.send(new HeadBucketCommand({ Bucket: this.cfg.bucket }));
      } catch (e) {
        if (this.wrap(e).code !== 'not_found') throw e;
        await this.s3.send(new CreateBucketCommand({ Bucket: this.cfg.bucket }));
      }
      if (rules.length) {
        await this.s3.send(new PutBucketLifecycleConfigurationCommand({
          Bucket: this.cfg.bucket,
          LifecycleConfiguration: {
            Rules: rules.map((r) => ({
              ID: r.id, Status: 'Enabled', Filter: { Prefix: r.prefix }, Expiration: { Days: r.expireAfterDays },
            })),
          },
        }));
      }
    } catch (e) {
      throw this.wrap(e);
    }
  }

  async presignPut(p: PresignPutParams): Promise<PresignedRequest> {
    const checksum = Buffer.from(p.sha256Hex, 'hex').toString('base64');
    const headers = {
      'content-type': p.contentType,
      'content-length': String(p.contentLength),
      'x-amz-checksum-sha256': checksum,
    };
    const url = await getSignedUrl(
      this.s3,
      new PutObjectCommand({ Bucket: this.cfg.bucket, Key: p.key, ContentType: p.contentType, ContentLength: p.contentLength, ChecksumSHA256: checksum }),
      {
        expiresIn: p.expiresInSeconds,
        signableHeaders: new Set(['content-type', 'content-length', 'x-amz-checksum-sha256']),
        // Keep the checksum as a SIGNED HEADER. By default the presigner hoists it into the query
        // string, where S3-compatible stores (verified on MinIO) do not check it against the body.
        unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
      },
    );
    return { url, method: 'PUT', headers, expiresAt: new Date(Date.now() + p.expiresInSeconds * 1000) };
  }

  async presignGet(p: PresignGetParams): Promise<PresignedRequest> {
    // Force a download with a fixed type: an uploaded file can never be rendered inline as HTML/script from our origin.
    const safeName = p.downloadFilename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'download';
    const url = await getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.cfg.bucket, Key: p.key,
        ResponseContentType: p.contentType,
        ResponseContentDisposition: `attachment; filename="${safeName}"`,
        ResponseCacheControl: 'private, no-store',
      }),
      { expiresIn: p.expiresInSeconds },
    );
    return { url, method: 'GET', headers: {}, expiresAt: new Date(Date.now() + p.expiresInSeconds * 1000) };
  }

  async head(key: string): Promise<ObjectHead | null> {
    try {
      const r = await this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return { size: Number(r.ContentLength ?? 0), contentType: r.ContentType ?? null };
    } catch (e) {
      const w = this.wrap(e);
      if (w.code === 'not_found') return null;
      throw w;
    }
  }

  async read(key: string): Promise<AsyncIterable<Uint8Array>> {
    try {
      const r = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return r.Body as unknown as AsyncIterable<Uint8Array>;
    } catch (e) {
      throw this.wrap(e);
    }
  }

  async put(key: string, body: Buffer, p: { contentType: string; sha256Hex: string }): Promise<void> {
    try {
      await this.s3.send(new PutObjectCommand({
        Bucket: this.cfg.bucket, Key: key, Body: body, ContentType: p.contentType,
        ChecksumSHA256: Buffer.from(p.sha256Hex, 'hex').toString('base64'),
      }));
    } catch (e) {
      throw this.wrap(e);
    }
  }

  async copy(sourceKey: string, destKey: string): Promise<void> {
    try {
      await this.s3.send(new CopyObjectCommand({
        Bucket: this.cfg.bucket, Key: destKey, CopySource: `${this.cfg.bucket}/${encodeURIComponent(sourceKey).replace(/%2F/g, '/')}`,
      }));
    } catch (e) {
      throw this.wrap(e);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
    } catch (e) {
      throw this.wrap(e);
    }
  }

  /** Test/ops helper: server-side put (not used by the upload flow, which is client-presigned). */
  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    try {
      await this.s3.send(new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: body, ContentType: contentType }));
    } catch (e) {
      throw this.wrap(e);
    }
  }
}
