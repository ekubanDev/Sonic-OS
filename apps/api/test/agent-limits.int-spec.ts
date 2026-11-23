/** Exposure controls for providers that cannot cap tokens per request. */
// ConfigModule validates the environment when AppModule is first imported, so these
// per-file limits must be set BEFORE any import below pulls the app in.
process.env.AGENT_MAX_ACTIVE_RUNS_PER_TENANT = '2';
process.env.AGENT_MAX_PROMPT_CHARS = '20000';

import { Pool } from 'pg';
import { agentHarness, waitForRun } from './support/agents';
import { bearer, createTestApp, Session, signUp, TestApp } from './support/app';
import { ownerPool } from './support/db';

const final = (result: object) => ({ output: { status: 'final', result } });

describe('Agent exposure controls (integration)', () => {
  let t: TestApp;
  let owner: Pool;
  const h = agentHarness(() => t);
  let me: Session;
  const start = (body: object = { agentKey: 'market_scout', objective: 'x' }) => t.http.post('/api/v1/agent-runs').set(...bearer(me)).send(body);
  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
    await h.startWorker();
    me = await signUp(t, 'limitsowner', 'Limits Label');
  }, 60_000);
  afterAll(async () => {
    await h.stopWorker();
    await t.close();
    await owner.end();
    await h.shutdownRuntime();
  });
  beforeEach(async () => {
    h.fake.reset();
    await t.http.put('/api/v1/agent-budget').set(...bearer(me)).send({ monthlyLimitUsd: 500, perRunLimitUsd: 100, approvalThresholdUsd: 100 }).expect(200);
  });

  it('caps simultaneously active runs per workspace (429) and frees capacity as runs finish', async () => {
    h.fake.setScript(() => ({ hang: true }));
    const a = (await start().expect(201)).body;
    const b = (await start().expect(201)).body;
    const blocked = await start().expect(429);
    expect(blocked.body).toMatchObject({ error: 'RATE_LIMITED', message: expect.stringMatching(/2 active agent runs \(limit 2\)/) });
    for (const run of [a, b]) await t.http.post(`/api/v1/agent-runs/${run.id}/cancel`).set(...bearer(me)).expect(202);
    for (const run of [a, b]) await waitForRun(t, me, run.id);
    h.fake.reset();
    expect((await waitForRun(t, me, (await start().expect(201)).body.id)).status).toBe('completed');
  });

  it('refuses to send an oversized prompt (input spend is bounded) and fails the task without calling the model', async () => {
    const huge = 'x'.repeat(21_000);
    const run = (await start({ agentKey: 'market_scout', objective: huge.slice(0, 3900), context: { notes: huge } }).expect(201)).body;
    const done = await waitForRun(t, me, run.id);
    expect(done.status).toBe('failed');
    expect(done.tasks[0].statusReason).toMatch(/PolicyViolation.*above the 20000 limit/);
    expect(h.fake.calls).toHaveLength(0);
  });

  it('records a budget overrun as evidence, a warning log and a budget-overview figure when a call costs more than reserved', async () => {
    h.fake.setScript(() => ({ ...final({ summary: 'x' }), output: JSON.stringify({ status: 'final', result: require('../src/modules/agents/runtime/fake-runtime').SAMPLE_MARKET_RESEARCH }), usage: { inputTokens: 100_000, outputTokens: 100_000 } }));
    const before = (await t.http.get('/api/v1/agent-budget').set(...bearer(me)).expect(200)).body.overrunMicros as number;
    const run = (await start().expect(201)).body;
    expect((await waitForRun(t, me, run.id)).status).toBe('completed');   // the call is allowed to finish (it cannot be un-spent)...
    const events = (await t.http.get(`/api/v1/agent-runs/${run.id}/events`).set(...bearer(me)).expect(200)).body as { eventType: string; payload: { overrunMicros?: number } }[];
    const overrun = events.find((e) => e.eventType === 'budget.overrun')!;      // ...but never silently
    expect(overrun.payload.overrunMicros).toBeGreaterThan(0);
    expect((await q("SELECT 1 FROM agent_execution_logs WHERE run_id = $1 AND level = 'warn' AND message LIKE 'Task cost exceeded its reservation%'", [run.id])).length).toBe(1);
    const after = (await t.http.get('/api/v1/agent-budget').set(...bearer(me)).expect(200)).body;
    expect(after.overrunMicros).toBeGreaterThan(before);
    expect(after.spentMicros).toBeGreaterThan(0);                                   // and it counts against the monthly limit
    expect((await t.http.get(`/api/v1/agent-runs/${run.id}/evidence`).set(...bearer(me)).expect(200)).body.valid).toBe(true);
  });
});
