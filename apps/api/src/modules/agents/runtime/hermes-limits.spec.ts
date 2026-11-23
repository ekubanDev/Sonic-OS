import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { HermesHttpRuntime } from './hermes-http-runtime';

describe('Hermes request limits', () => {
  let server: Server;
  let base: string;
  let lastBody: Record<string, unknown> = {};
  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => { lastBody = JSON.parse(raw || '{}'); res.writeHead(202, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ run_id: 'r1', status: 'started' })); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const req = (model: object | null) => ({ instructions: 'i', input: 'x', model: model as never, sessionId: 's', metadata: { tenantId: 't', runId: 'r', taskId: 'k', attemptId: 'a', agentKey: 'x', purpose: 'single' } });

  it('sends the configured reasoning effort as model_options.reasoning_effort (the per-request limit Hermes supports)', async () => {
    const rt = new HermesHttpRuntime({ baseUrl: base, apiKey: 'k'.repeat(32) });
    await rt.startRun(req({ provider: 'anthropic', model: 'm', reasoningEffort: 'low' }), 'idem-key-1');
    expect(lastBody).toMatchObject({ model: 'm', provider: 'anthropic', model_options: { reasoning_effort: 'low' } });
    await rt.startRun(req({ provider: 'anthropic', model: 'm' }), 'idem-key-2');
    expect(lastBody).not.toHaveProperty('model_options');
  });

  it('never sends a max-token parameter (Hermes has none; SONIC bounds spend with reservations instead)', async () => {
    const rt = new HermesHttpRuntime({ baseUrl: base, apiKey: 'k'.repeat(32) });
    await rt.startRun(req({ provider: 'anthropic', model: 'm', reasoningEffort: 'high' }), 'idem-key-3');
    expect(Object.keys(lastBody).join()).not.toMatch(/max_tokens|max_output|token_limit/);
  });
});
