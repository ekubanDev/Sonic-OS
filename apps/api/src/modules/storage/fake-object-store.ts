import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  LifecycleRule, ObjectHead, ObjectStore, PresignedRequest, PresignGetParams, PresignPutParams, StorageError,
} from './object-store';

type Op = 'head' | 'read' | 'copy' | 'delete' | 'ensureReady' | 'put';

/**
 * In-memory ObjectStore for unit tests: deterministic, with failure
 * injection to exercise storage-outage handling. Presigned "URLs" are
 * HMAC-signed and validated by `upload()` / `download()` so tests can assert
 * scope and expiry without a network.
 */
export class FakeObjectStore implements ObjectStore {
  readonly name = 'fake';
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  readonly lifecycle: LifecycleRule[] = [];
  private readonly secret = randomBytes(16);
  private failing = new Map<Op, StorageError>();
  /** Test hook: mutate stored bytes between upload and finalise. */
  now: () => number = () => Date.now();

  failNext(op: Op, error = new StorageError('injected outage', 'unavailable', true)): void {
    this.failing.set(op, error);
  }
  private maybeFail(op: Op): void {
    const e = this.failing.get(op);
    if (e) {
      this.failing.delete(op);
      throw e;
    }
  }

  private sign(parts: string[]): string {
    return createHmac('sha256', this.secret).update(parts.join('|')).digest('hex');
  }

  async ensureReady(rules: LifecycleRule[]): Promise<void> {
    this.maybeFail('ensureReady');
    this.lifecycle.splice(0, this.lifecycle.length, ...rules);
  }

  async presignPut(p: PresignPutParams): Promise<PresignedRequest> {
    const exp = this.now() + p.expiresInSeconds * 1000;
    const sig = this.sign(['PUT', p.key, p.contentType, String(p.contentLength), p.sha256Hex, String(exp)]);
    const url = `fake://bucket/${encodeURIComponent(p.key)}?exp=${exp}&ct=${encodeURIComponent(p.contentType)}&len=${p.contentLength}&sha=${p.sha256Hex}&sig=${sig}`;
    return { url, method: 'PUT', headers: { 'content-type': p.contentType, 'content-length': String(p.contentLength) }, expiresAt: new Date(exp) };
  }

  async presignGet(p: PresignGetParams): Promise<PresignedRequest> {
    const exp = this.now() + p.expiresInSeconds * 1000;
    const sig = this.sign(['GET', p.key, String(exp)]);
    return { url: `fake://bucket/${encodeURIComponent(p.key)}?exp=${exp}&sig=${sig}`, method: 'GET', headers: {}, expiresAt: new Date(exp) };
  }

  /** Simulates a client using a presigned PUT; enforces the signature, expiry, type, length and checksum. */
  upload(url: string, body: Buffer, contentType: string): void {
    const u = new URL(url);
    const key = decodeURIComponent(u.pathname.slice(1));
    const exp = Number(u.searchParams.get('exp'));
    const len = Number(u.searchParams.get('len'));
    const sha = u.searchParams.get('sha')!;
    const ct = u.searchParams.get('ct')!;
    if (this.sign(['PUT', key, ct, String(len), sha, String(exp)]) !== u.searchParams.get('sig')) throw new Error('403 signature mismatch');
    if (this.now() > exp) throw new Error('403 request expired');
    if (contentType !== ct) throw new Error('403 content-type mismatch');
    if (body.length !== len) throw new Error('403 content-length mismatch');
    this.objects.set(key, { body, contentType });
  }

  download(url: string): Buffer {
    const u = new URL(url);
    const key = decodeURIComponent(u.pathname.slice(1));
    const exp = Number(u.searchParams.get('exp'));
    if (this.sign(['GET', key, String(exp)]) !== u.searchParams.get('sig')) throw new Error('403 signature mismatch');
    if (this.now() > exp) throw new Error('403 request expired');
    const o = this.objects.get(key);
    if (!o) throw new Error('404');
    return o.body;
  }

  async head(key: string): Promise<ObjectHead | null> {
    this.maybeFail('head');
    const o = this.objects.get(key);
    return o ? { size: o.body.length, contentType: o.contentType } : null;
  }

  async read(key: string): Promise<AsyncIterable<Uint8Array>> {
    this.maybeFail('read');
    const o = this.objects.get(key);
    if (!o) throw new StorageError('Object not found', 'not_found', false);
    return (async function* () {
      for (let i = 0; i < o.body.length; i += 64 * 1024) yield o.body.subarray(i, i + 64 * 1024);
    })();
  }

  async put(key: string, body: Buffer, p: { contentType: string; sha256Hex: string }): Promise<void> {
    this.maybeFail('put');
    if (createHash('sha256').update(body).digest('hex') !== p.sha256Hex) throw new StorageError('checksum mismatch on put', 'invalid', false);
    this.objects.set(key, { body, contentType: p.contentType });
  }

  async copy(sourceKey: string, destKey: string): Promise<void> {
    this.maybeFail('copy');
    const o = this.objects.get(sourceKey);
    if (!o) throw new StorageError('Object not found', 'not_found', false);
    this.objects.set(destKey, { ...o });
  }

  async delete(key: string): Promise<void> {
    this.maybeFail('delete');
    this.objects.delete(key);
  }
}
