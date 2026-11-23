import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetch, tokenBody } from '../test/fetchMock';
import { api, ApiError, setSessionExpiredHandler, tokenStore } from './client';

const headerOf = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

describe('api client', () => {
  afterEach(() => {
    tokenStore.set(null);
    setSessionExpiredHandler(null);
  });

  it('attaches the in-memory access token as a Bearer header', async () => {
    tokenStore.set('abc');
    const m = mockFetch({ 'GET /auth/me': { status: 200, body: { ok: true } } });
    await api('/auth/me');
    expect(headerOf(m.calls[0].init, 'Authorization')).toBe('Bearer abc');
  });

  it('never persists tokens to web storage', async () => {
    mockFetch({ 'POST /auth/refresh': { status: 200, body: tokenBody('fresh') }, 'GET /x': { status: 200, body: {} } });
    tokenStore.set('abc');
    await api('/x');
    expect(Object.keys(localStorage)).toHaveLength(0);
    expect(Object.keys(sessionStorage)).toHaveLength(0);
  });

  it('on 401 refreshes once (with CSRF header) and retries with the new token', async () => {
    tokenStore.set('expired');
    const m = mockFetch({
      'POST /auth/refresh': { status: 200, body: tokenBody('fresh') },
      'GET /members': ({ headers }) =>
        (headers as Record<string, string>).Authorization === 'Bearer fresh' ? { status: 200, body: ['ok'] } : { status: 401, body: {} },
    });
    await expect(api('/members')).resolves.toEqual(['ok']);
    expect(m.count('POST /auth/refresh')).toBe(1);
    expect(headerOf(m.calls.find((c) => c.key === 'POST /auth/refresh')!.init, 'X-Sonic-CSRF')).toBe('1');
  });

  it('coalesces concurrent 401s into a single refresh (prevents false reuse detection)', async () => {
    tokenStore.set('expired');
    const m = mockFetch({
      'POST /auth/refresh': async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { status: 200, body: tokenBody('fresh') };
      },
      'GET /a': ({ headers }) => ((headers as Record<string, string>).Authorization === 'Bearer fresh' ? { status: 200, body: 1 } : { status: 401 }),
    });
    await Promise.all([api('/a'), api('/a'), api('/a')]);
    expect(m.count('POST /auth/refresh')).toBe(1);
  });

  it('signals session expiry when refresh fails, and surfaces the API error', async () => {
    tokenStore.set('expired');
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    mockFetch({
      'POST /auth/refresh': { status: 401, body: { error: 'SESSION_EXPIRED', message: 'x' } },
      'GET /members': { status: 401, body: { statusCode: 401, error: 'UNAUTHENTICATED', message: 'Invalid token' } },
    });
    await expect(api('/members')).rejects.toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
    expect(expired).toHaveBeenCalledOnce();
    expect(tokenStore.get()).toBeNull();
  });

  it('noRetry skips refresh (login must not trigger a refresh loop)', async () => {
    tokenStore.set('t');
    const m = mockFetch({ 'POST /auth/login': { status: 401, body: { error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } } });
    await expect(api('/auth/login', { method: 'POST', body: {}, noRetry: true })).rejects.toBeInstanceOf(ApiError);
    expect(m.count('POST /auth/refresh')).toBe(0);
  });

  it('maps validation arrays to ApiError.details', async () => {
    mockFetch({ 'POST /x': { status: 400, body: { error: 'VALIDATION_FAILED', message: ['a is bad', 'b is bad'] } } });
    const err = (await api('/x', { method: 'POST', body: {} }).catch((e) => e)) as ApiError;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.details).toEqual(['a is bad', 'b is bad']);
  });
});
