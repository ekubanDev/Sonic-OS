import { CallHandler, ExecutionContext, HttpStatus, Injectable, NestInterceptor } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Observable, catchError, from, mergeMap, of, throwError } from 'rxjs';
import type { Response } from 'express';
import { DatabaseService } from '../database/database.service';
import { AppError, Errors } from './errors';
import { AuthedRequest } from './request-context';

const KEY_RE = /^[A-Za-z0-9_.:-]{8,200}$/;

/** Stable JSON so semantically identical bodies hash identically. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/**
 * Replay protection for POST requests that carry an `Idempotency-Key`.
 *
 *  - first request: executes, and its status + body are stored;
 *  - same key, same request: the stored response is replayed (header
 *    `Idempotency-Replayed: true`), the handler does NOT run again;
 *  - same key, different method/path/body: 409 (a key identifies ONE request);
 *  - same key while the first is still running: 409;
 *  - a request that FAILED releases its key so the client can retry.
 *
 * Without the header the request behaves as before. Scoped per tenant and user
 * (RLS-enforced), so one user's key can never replay another's response.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly db: DatabaseService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest & { method: string; body: unknown; route?: { path: string } }>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const header = req.headers['idempotency-key'];
    if (req.method !== 'POST' || header === undefined || !req.auth?.tenantId) return next.handle();
    const key = Array.isArray(header) ? header[0] : header;
    if (!KEY_RE.test(key)) throw Errors.badRequest('Idempotency-Key must be 8-200 characters of [A-Za-z0-9_.:-]');

    const auth = req.auth;
    const dbCtx = { userId: auth.userId, tenantId: auth.tenantId };
    const hash = createHash('sha256').update(`${req.method} ${req.route?.path ?? req.url}\n${canonical(req.body)}`).digest();

    return from(this.db.withContext(dbCtx, async (tx) => {
      await tx.exec("DELETE FROM api_idempotency WHERE idempotency_key = $1 AND created_at < now() - interval '24 hours'", [key]);
      const inserted = await tx.exec(
        `INSERT INTO api_idempotency (tenant_id, user_id, idempotency_key, request_hash) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [auth.tenantId, auth.userId, key, hash]);
      if (inserted === 1) return { kind: 'run' as const };
      const prior = await tx.one<{ request_hash: Buffer; status: string; response_status: number | null; response_body: unknown }>(
        'SELECT request_hash, status, response_status, response_body FROM api_idempotency WHERE idempotency_key = $1', [key]);
      if (!prior.request_hash.equals(hash)) throw Errors.conflict('This Idempotency-Key was already used for a different request');
      if (prior.status !== 'completed') throw Errors.conflict('A request with this Idempotency-Key is still being processed');
      return { kind: 'replay' as const, status: prior.response_status ?? HttpStatus.OK, body: prior.response_body };
    })).pipe(
      mergeMap((state) => {
        if (state.kind === 'replay') {
          res.status(state.status).setHeader('Idempotency-Replayed', 'true');
          return of(state.body);
        }
        return next.handle().pipe(
          mergeMap((body) => from(this.db.withContext(dbCtx, (tx) => tx.exec(
            "UPDATE api_idempotency SET status = 'completed', response_status = $2, response_body = $3 WHERE idempotency_key = $1",
            [key, res.statusCode, JSON.stringify(body ?? null)])).then(() => body))),
          catchError((err: unknown) => from(this.db.withContext(dbCtx, (tx) => tx.exec('DELETE FROM api_idempotency WHERE idempotency_key = $1 AND status = $2', [key, 'in_progress'])).catch(() => 0))
            .pipe(mergeMap(() => throwError(() => (err instanceof AppError ? err : err))))),
        );
      }),
    );
  }
}
