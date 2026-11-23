import { vi } from 'vitest';

type Handler = (init: RequestInit & { url: string }) => { status: number; body?: unknown } | Promise<{ status: number; body?: unknown }>;

/** Route-table fetch mock: keys are "METHOD /path" (path without /api/v1). */
export function mockFetch(routes: Record<string, Handler | { status: number; body?: unknown }>) {
  const calls: { key: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input).replace(/^\/api\/v1/, '');
    const key = `${init.method ?? 'GET'} ${url}`;
    calls.push({ key, init });
    const route = routes[key];
    if (!route) return new Response(JSON.stringify({ statusCode: 404, error: 'NOT_FOUND', message: `unmocked ${key}` }), { status: 404 });
    const { status, body } = typeof route === 'function' ? await route({ ...init, url }) : route;
    return new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls, count: (key: string) => calls.filter((c) => c.key === key).length };
}

export const tokenBody = (accessToken = 'access-1') => ({ accessToken, tokenType: 'Bearer', expiresIn: 900 });
