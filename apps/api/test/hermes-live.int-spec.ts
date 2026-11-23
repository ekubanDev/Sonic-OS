/**
 * LIVE contract test against the real SONIC Hermes instance. Spends real
 * (tiny) model budget, so it only runs with HERMES_LIVE=1:
 *
 *   docker compose --profile hermes up -d hermes
 *   HERMES_LIVE=1 pnpm --filter @sonic/api exec jest --selectProjects integration --testPathPatterns hermes-live
 */
import { existsSync } from 'node:fs';
import { ENV_FILE_PATH } from '../src/config/paths';
import { parseEnvelope } from '../src/modules/agents/prompting';
import { HermesHttpRuntime } from '../src/modules/agents/runtime/hermes-http-runtime';

const live = process.env.HERMES_LIVE === '1';
(live ? describe : describe.skip)('Hermes runtime (LIVE)', () => {
  let rt: HermesHttpRuntime;
  beforeAll(() => {
    if (existsSync(ENV_FILE_PATH)) process.loadEnvFile(ENV_FILE_PATH);
    rt = new HermesHttpRuntime({ baseUrl: process.env.HERMES_API_URL!, apiKey: process.env.HERMES_API_KEY! });
  });

  it('advertises every capability SONIC depends on', async () => {
    await expect(rt.capabilities()).resolves.toEqual({ runSubmission: true, runStatus: true, runStop: true, idempotentSubmission: true });
  });

  it('executes a run, returns the JSON envelope, usage and served model; replays idempotently', async () => {
    const key = `sonic-live-${Date.now()}`;
    const req = {
      instructions: 'Respond with ONE JSON object and nothing else: {"status":"final","result":{"ok":true}}',
      input: 'Return the JSON now.',
      model: { provider: 'anthropic', model: 'claude-opus-5-5' },
      sessionId: `sonic-live-${Date.now()}`,
      metadata: { tenantId: 't', runId: 'r', taskId: 'k', attemptId: 'a', agentKey: 'probe', purpose: 'single' },
    };
    const { runtimeRunId } = await rt.startRun(req, key);
    const again = await rt.startRun(req, key);
    expect(again).toEqual({ runtimeRunId, replayed: true });

    let status = await rt.getRun(runtimeRunId);
    for (let i = 0; i < 120 && !['completed', 'failed', 'cancelled', 'interrupted'].includes(status.state); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      status = await rt.getRun(runtimeRunId);
    }
    expect(status.state).toBe('completed');
    expect(parseEnvelope(status.output)).toEqual({ ok: true, status: 'final', result: { ok: true } });
    expect(status.usage!.inputTokens).toBeGreaterThan(0);
    expect(status.served).toMatchObject({ provider: 'anthropic', model: expect.stringContaining('claude-opus-5-5') });
  }, 150_000);
});
