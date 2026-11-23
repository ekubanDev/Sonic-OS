import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { RuntimeError } from './agent-runtime';
import { HermesHttpRuntime } from './hermes-http-runtime';

/**
 * Contract test: a local server that implements the documented Hermes API
 * surface (shapes copied from hermes-agent docs/source). Verifies the adapter
 * sends auth + idempotency correctly and maps responses/errors faithfully.
 */
const KEY = 'k'.repeat(32);
let server: Server;
let base: string;
const seen: { method: string; url: string; headers: IncomingMessage['headers']; body: unknown }[] = [];
const runs = new Map<string, Record<string, unknown>>();
const byIdem = new Map<string, string>();
let nextStatus: number | null = null;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      const send = (status: number, json: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: 'unauthorized' });
      if (nextStatus) { const s = nextStatus; nextStatus = null; return send(s, { error: 'x' }); }
      if (req.url === '/v1/capabilities') return send(200, { object: 'hermes.api_server.capabilities', features: { run_submission: true, run_status: true, run_stop: true, runs_idempotency: { supported: true, durable: true, retention_seconds: 86400 } } });
      if (req.method === 'POST' && req.url === '/v1/runs') {
        const idem = String(req.headers['idempotency-key']);
        if (byIdem.has(idem)) return send(202, { run_id: byIdem.get(idem), status: 'running', replayed: true });
        const id = `run_${runs.size + 1}`;
        byIdem.set(idem, id);
        runs.set(id, { object: 'hermes.run', run_id: id, status: 'completed', output: '{"status":"final","result":{}}', usage: { input_tokens: 50, output_tokens: 200, total_tokens: 250, cache_read_tokens: 40, cache_write_tokens: 0 }, runtime: { provider: 'anthropic', model: 'm', route_source: 'raw_request' } });
        return send(202, { run_id: id, status: 'started' });
      }
      const m = /^\/v1\/runs\/([^/]+)(\/stop)?$/.exec(req.url!);
      if (m && runs.has(m[1])) return m[2] ? send(200, { run_id: m[1], status: 'stopping' }) : send(200, runs.get(m[1]));
      return send(404, { error: 'not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const rt = () => new HermesHttpRuntime({ baseUrl: base, apiKey: KEY });
const req = { instructions: 'I', input: 'X', model: { provider: 'anthropic', model: 'm' }, sessionId: 'sonic-a1',
  metadata: { tenantId: 't-secret', runId: 'r', taskId: 'k', attemptId: 'a', agentKey: 'market_scout', purpose: 'single' } };

describe('HermesHttpRuntime (contract)', () => {
  it('reads capabilities including durable run idempotency', async () => {
    await expect(rt().capabilities()).resolves.toEqual({ runSubmission: true, runStatus: true, runStop: true, idempotentSubmission: true });
    await expect(rt().health()).resolves.toMatchObject({ ok: true });
  });

  it('submits runs with bearer auth and Idempotency-Key, sending no tenant metadata', async () => {
    const { runtimeRunId } = await rt().startRun(req, 'sonic-attempt:t:1');
    const call = seen.filter((s) => s.url === '/v1/runs').pop()!;
    expect(call.headers['idempotency-key']).toBe('sonic-attempt:t:1');
    expect(call.body).toEqual({ input: 'X', instructions: 'I', session_id: 'sonic-a1', model: 'm', provider: 'anthropic' });
    expect(JSON.stringify(call.body)).not.toContain('t-secret');
    const again = await rt().startRun(req, 'sonic-attempt:t:1');
    expect(again).toEqual({ runtimeRunId, replayed: true });
  });

  it('maps run status, usage and served runtime', async () => {
    const { runtimeRunId } = await rt().startRun(req, 'sonic-attempt:t:2');
    await expect(rt().getRun(runtimeRunId)).resolves.toEqual({
      runtimeRunId, state: 'completed', output: '{"status":"final","result":{}}', error: undefined,
      usage: { inputTokens: 50, outputTokens: 200, cacheReadTokens: 40, cacheWriteTokens: 0 },
      served: { provider: 'anthropic', model: 'm' },
    });
    await expect(rt().stopRun(runtimeRunId)).resolves.toBeUndefined();
    await expect(rt().stopRun('run_missing')).resolves.toBeUndefined(); // already gone is fine
  });

  it('classifies errors for Temporal retry decisions and never leaks the key', async () => {
    const bad = new HermesHttpRuntime({ baseUrl: base, apiKey: 'wrong'.repeat(6) });
    await expect(bad.getRun('x')).rejects.toMatchObject({ code: 'rejected', retryable: false });
    nextStatus = 429;
    await expect(rt().getRun('run_1')).rejects.toMatchObject({ code: 'rate_limited', retryable: true });
    nextStatus = 503;
    await expect(rt().getRun('run_1')).rejects.toMatchObject({ code: 'unavailable', retryable: true });
    nextStatus = 409;
    await expect(rt().startRun(req, 'k')).rejects.toMatchObject({ code: 'conflict', retryable: false });
    const down = new HermesHttpRuntime({ baseUrl: 'http://127.0.0.1:1', apiKey: KEY });
    const err = (await down.getRun('x').catch((e: RuntimeError) => e)) as RuntimeError;
    expect(err).toMatchObject({ code: 'unavailable', retryable: true });
    expect(String(err.message)).not.toContain(KEY);
  });
});
