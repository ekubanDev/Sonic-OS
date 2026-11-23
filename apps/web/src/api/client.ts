import type { ApiErrorBody, TokenResponse } from './types';

/**
 * HTTP client for the SONIC OS API.
 *
 * Token handling (security-sensitive):
 *  - The access token lives ONLY in this module's memory. It is never written
 *    to localStorage/sessionStorage, so it disappears on reload and is not
 *    trivially harvestable by injected scripts.
 *  - The refresh token is an httpOnly cookie that JavaScript cannot read; we
 *    only ever trigger /auth/refresh and let the browser attach it.
 *  - Refreshes are single-flight within a tab AND serialised across tabs with
 *    the Web Locks API. The server treats a second use of the same refresh
 *    token as theft and revokes the session, so two tabs refreshing at once
 *    would otherwise log the user out.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const BASE = '/api/v1';
const CSRF_HEADER = { 'X-Sonic-CSRF': '1' } as const;
const REFRESH_LOCK = 'sonic-auth-refresh';

let accessToken: string | null = null;
let refreshInFlight: Promise<TokenResponse | null> | null = null;
let onSessionExpired: (() => void) | null = null;

export const tokenStore = {
  get: (): string | null => accessToken,
  set: (t: string | null): void => {
    accessToken = t;
  },
};

/** Registers a callback fired when the session can no longer be refreshed. */
export function setSessionExpiredHandler(fn: (() => void) | null): void {
  onSessionExpired = fn;
}

async function toApiError(res: Response): Promise<ApiError> {
  let body: Partial<ApiErrorBody> = {};
  try {
    body = (await res.json()) as ApiErrorBody;
  } catch {
    /* non-JSON error body */
  }
  const details = Array.isArray(body.message) ? body.message : [];
  const message = Array.isArray(body.message) ? body.message.join('; ') : body.message ?? res.statusText;
  return new ApiError(res.status, body.error ?? 'UNKNOWN', message || 'Request failed', details);
}

async function withCrossTabLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? locks.request(REFRESH_LOCK, fn) : fn();
}

/**
 * Exchanges the refresh cookie for a new access token. Concurrent callers in
 * this tab share one request; other tabs wait on the lock and then present
 * the (already rotated) cookie, avoiding false reuse detection.
 */
export function refreshSession(): Promise<TokenResponse | null> {
  refreshInFlight ??= withCrossTabLock(async () => {
    const res = await fetch(`${BASE}/auth/refresh`, { method: 'POST', credentials: 'same-origin', headers: CSRF_HEADER });
    if (!res.ok) {
      accessToken = null;
      return null;
    }
    const body = (await res.json()) as TokenResponse;
    accessToken = body.accessToken;
    return body;
  }).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** Send the CSRF header (required by cookie-authenticated endpoints). */
  csrf?: boolean;
  /** Skip the automatic refresh-and-retry on 401 (used by auth endpoints). */
  noRetry?: boolean;
  /** Extra request headers (e.g. Idempotency-Key). Cannot override Authorization. */
  headers?: Record<string, string>;
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const send = (): Promise<Response> => {
    const headers: Record<string, string> = { ...opts.headers, Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.csrf) Object.assign(headers, CSRF_HEADER);
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return fetch(`${BASE}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      credentials: 'same-origin',
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  };

  let res = await send();
  if (res.status === 401 && !opts.noRetry && accessToken !== null) {
    const refreshed = await refreshSession();
    if (refreshed) {
      res = await send();
    } else {
      onSessionExpired?.();
    }
  }
  if (!res.ok) throw await toApiError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Human-readable message for any thrown value. */
export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return 'Something went wrong';
}
