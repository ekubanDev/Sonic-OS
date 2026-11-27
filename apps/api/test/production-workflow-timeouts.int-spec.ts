/**
 * Production workflow: what happens when nobody decides. A separate file because the timeout is configuration,
 * and configuration is validated once at import.
 */
process.env.PRODUCTION_APPROVAL_TIMEOUT_SECONDS = '8';
process.env.MUSIC_PROVIDERS = 'simulated';

import { Pool } from 'pg';
import { SAMPLE_PRODUCTION_BRIEF } from '../src/modules/agents/runtime/creative-samples';
import { agentHarness } from './support/agents';
import { bearer, createTestApp, inviteMember, Session, signUp, TestApp } from './support/app';
import { ownerPool } from './support/db';

jest.setTimeout(300_000);

describe('Production workflow: unanswered human decisions', () => {
  let t: TestApp;
  let owner: Pool;
  const h = agentHarness(() => t);
  let me: Session; let mgr: Session;

  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);
  const status = async (id: string) => (await q<{ status: string; status_reason: string | null }>('SELECT status, status_reason FROM production_jobs WHERE id = $1', [id]))[0];
  async function until<T>(desc: string, fn: () => Promise<T | false>, ms = 180_000): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 300)); }
    throw new Error(`Timed out waiting for ${desc}`);
  }

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
    await h.startWorker();
    me = await signUp(t, 'pwtowner', 'Timeout Label');
    mgr = await inviteMember(t, me, 'manager', 'pwtmgr');
    await t.http.put('/api/v1/agent-budget').set(...bearer(me)).send({ monthlyLimitUsd: 25, perRunLimitUsd: 3, approvalThresholdUsd: 2 }).expect(200);
  }, 90_000);
  afterAll(async () => {
    await h.stopWorker();
    await t.close();
    await owner.end();
    await h.shutdownRuntime();
  });

  it('a plan nobody approves in time returns the job for revision; nothing was spent, and it can be restarted', async () => {
    h.fake.reset();
    const created = await t.http.post('/api/v1/production/jobs').set(...bearer(mgr)).send({ title: 'Unanswered', objective: 'Create a song', maxExposureUsd: 1, brief: SAMPLE_PRODUCTION_BRIEF }).expect(201);
    const id = created.body.job.id as string;
    await t.http.post(`/api/v1/production/jobs/${id}/start`).set(...bearer(mgr)).send({}).expect(202);
    await until('planned', async () => (await status(id)).status === 'planned');
    const j = await until('needs_revision after the timeout', async () => { const s = await status(id); return s.status === 'needs_revision' ? s : false; });
    expect(j.status_reason).toBe('The plan was not approved in time');
    expect((await q('SELECT 1 FROM generation_requests WHERE job_id = $1', [id])).length).toBe(0);
    expect((await q('SELECT 1 FROM budget_reservations WHERE production_job_id = $1', [id])).length).toBe(0);
    // A person can still decide... but the old plan's moment has passed: the job must be started again.
    await t.http.post(`/api/v1/production/jobs/${id}/start`).set(...bearer(mgr)).send({ revisionNotes: 'Try again' }).expect(202);
    await until('a second plan', async () => (await q<{ version: number }>('SELECT version FROM production_plans WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [id]))[0]?.version === 2);
    await t.http.post(`/api/v1/production/jobs/${id}/cancel`).set(...bearer(mgr)).send({ reason: 'test cleanup' }).expect(202);
    await until('cancelled', async () => (await status(id)).status === 'cancelled');
  });
});
