/**
 * Provider-independent object storage port.
 *
 * Implementations: S3ObjectStore (AWS S3 / MinIO / any S3-compatible) and
 * FakeObjectStore (in-memory, failure injection; unit tests). Business code
 * (MediaService) depends only on this interface, so the provider can change
 * without touching catalogue or rights logic.
 *
 * Security contract for implementers:
 *  - buckets are PRIVATE; access is only through short-lived presigned URLs
 *    or server-side calls;
 *  - presigned PUTs are scoped to one key, one content type, one exact length
 *    and one SHA-256, and expire;
 *  - presigned GETs are scoped to one key and expire.
 */
export interface PresignPutParams {
  key: string;
  contentType: string;
  contentLength: number;
  /** Hex SHA-256 the uploaded bytes must hash to (the store rejects a mismatch where supported). */
  sha256Hex: string;
  expiresInSeconds: number;
}

export interface PresignedRequest {
  url: string;
  method: 'PUT' | 'GET';
  /** Headers the client MUST send unchanged (they are part of the signature). */
  headers: Record<string, string>;
  expiresAt: Date;
}

export interface PresignGetParams {
  key: string;
  expiresInSeconds: number;
  downloadFilename: string;
  contentType: string;
}

export interface ObjectHead {
  size: number;
  contentType: string | null;
}

export interface LifecycleRule {
  id: string;
  prefix: string;
  expireAfterDays: number;
}

export class StorageError extends Error {
  constructor(message: string, readonly code: 'unavailable' | 'not_found' | 'denied' | 'invalid', readonly retryable: boolean) {
    super(message);
    this.name = 'StorageError';
  }
}

export interface ObjectStore {
  readonly name: string;
  /** Creates the private bucket if missing and applies lifecycle rules. Idempotent. */
  ensureReady(rules: LifecycleRule[]): Promise<void>;
  presignPut(p: PresignPutParams): Promise<PresignedRequest>;
  presignGet(p: PresignGetParams): Promise<PresignedRequest>;
  /** Returns null when the object does not exist. */
  head(key: string): Promise<ObjectHead | null>;
  /** Streams the object body. Throws StorageError(not_found) if missing. */
  read(key: string): Promise<AsyncIterable<Uint8Array>>;
  /**
   * Server-side write (used for files SONIC itself produces, such as provider output). The store verifies the
   * SHA-256 where supported; MediaService then verifies again before the object counts as usable.
   */
  put(key: string, body: Buffer, p: { contentType: string; sha256Hex: string }): Promise<void>;
  copy(sourceKey: string, destKey: string): Promise<void>;
  /** Deleting a missing object is not an error. */
  delete(key: string): Promise<void>;
}

export const OBJECT_STORE = Symbol('OBJECT_STORE');
