/** Model knowledge vs verified sources: declared provenance must be backed by what happened. */
import { defaultFakeScript, SAMPLE_MARKET_RESEARCH } from '../src/modules/agents/runtime/fake-runtime';
import { agentHarness, waitForRun } from './support/agents';
import { bearer, createTestApp, Session, signUp, TestApp } from './support/app';

const final = (result: object) => ({ output: { status: 'final', result } });
const tools = (...toolRequests: object[]) => ({ output: { status: 'needs_tools', toolRequests } });
const scout = (source: string) => ({ ...SAMPLE_MARKET_RESEARCH, dataProvenance: { source, limitations: 'No live data.' } });

describe('Source provenance enforcement (integration)', () => {
  let t: TestApp;
  const h = agentHarness(() => t);
  let me: Session;
  const run = async (body: object) => {
    const id = (await t.http.post('/api/v1/agent-runs').set(...bearer(me)).send(body).expect(201)).body.id;
    const r = await waitForRun(t, me, id, undefined, 40_000);
    const task = (await t.http.get(`/api/v1/agent-tasks/${r.tasks[0].id}`).set(...bearer(me)).expect(200)).body;
    return { r, task };
  };
  const attempts = (task: { attempts: { kind: string; outputValid: boolean }[] }) => task.attempts.map((a) => `${a.kind}:${a.outputValid}`);

  beforeAll(async () => {
    t = await createTestApp();
    await h.startWorker();
    me = await signUp(t, 'provowner', 'Provenance Label');
    await t.http.put('/api/v1/agent-budget').set(...bearer(me)).send({ monthlyLimitUsd: 100, perRunLimitUsd: 50, approvalThresholdUsd: 50 }).expect(200);
  }, 60_000);
  afterAll(async () => {
    await h.stopWorker();
    await t.close();
    await h.shutdownRuntime();
  });
  beforeEach(() => h.fake.reset());

  it('claiming "internal_tools" without any successful tool call is invalid: the model is told, then corrected to model_knowledge', async () => {
    let n = 0;
    h.fake.setScript(() => final(scout(n++ === 0 ? 'internal_tools' : 'model_knowledge')));
    const { r, task } = await run({ agentKey: 'market_scout', objective: 'x' });
    expect(r.status).toBe('completed');
    expect(attempts(task)).toEqual(['initial:false', 'repair:true']);
    expect(h.fake.calls[1].input).toMatch(/no SONIC tool call succeeded/);
    expect(r.result).toMatchObject({ dataProvenance: { source: 'model_knowledge' } });
  });

  it('a persistent false provenance claim fails the task rather than being stored as fact', async () => {
    h.fake.setScript(() => final(scout('mixed')));
    const { r } = await run({ agentKey: 'market_scout', objective: 'x' });
    expect(r.status).toBe('failed');
    expect(r.tasks[0].statusReason).toMatch(/InvalidOutput/);
  });

  it('a claim backed by a real SONIC tool call is accepted', async () => {
    let n = 0;
    h.fake.setScript(() => (n++ === 0 ? tools({ tool: 'projects.list', arguments: {} }) : final(scout('internal_tools'))));
    const { r, task } = await run({ agentKey: 'market_scout', objective: 'x' });
    expect(r.status).toBe('completed');
    expect(task.toolInvocations[0]).toMatchObject({ toolKey: 'projects.list', status: 'succeeded' });
    expect(r.result).toMatchObject({ dataProvenance: { source: 'internal_tools' } });
  });

  it('an Overseer report cannot launder model knowledge into stronger provenance: it is capped at its weakest input', async () => {
    let reportAttempts = 0;
    h.fake.setScript((req, i) => {
      const base = defaultFakeScript(req) as { output: { result: Record<string, unknown> } };
      if (req.metadata.purpose === 'report') {
        const result = { ...base.output.result, dataProvenance: { source: reportAttempts++ === 0 ? 'mixed' : 'model_knowledge', limitations: 'No live market data was used.' } };
        return final(result);
      }
      return i < 0 ? base : base;
    });
    const created = await t.http.post('/api/v1/agent-runs').set(...bearer(me)).send({ objective: 'Research an Afro-fusion concept' }).expect(201);
    const done = await waitForRun(t, me, created.body.id, undefined, 60_000);
    expect(done.status).toBe('completed');
    expect(done.result).toMatchObject({ kind: 'report', dataProvenance: { source: 'model_knowledge' } });
    const report = done.tasks.find((x) => x.stepKey === 'report')!;
    const detail = (await t.http.get(`/api/v1/agent-tasks/${report.id}`).set(...bearer(me)).expect(200)).body;
    expect(attempts(detail)).toEqual(['initial:false', 'repair:true']);
    expect(h.fake.calls.find((c) => c.input.includes('stronger than the weakest input'))).toBeDefined();
  });
});
