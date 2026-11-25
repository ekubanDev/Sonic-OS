/**
 * Module 04 / Stage 1: the production domain at the database level, as the RLS-enforced application
 * role wherever that matters. State machine, human gates, spend guards, voice consent, immutability,
 * honesty constraints (simulated vs real, AI opinion vs technical check, derived vs delivered stems).
 */
import { createHash, randomBytes } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { appPool, asApp, Fixture, ownerPool, seedTenant } from './support/db';

const sha = () => createHash('sha256').update(randomBytes(16)).digest();
const TABLES = [
  'production_jobs', 'production_briefs', 'production_plans', 'lyric_versions', 'composition_specs', 'generation_requests', 'generation_attempts',
  'generation_outputs', 'audio_stems', 'audio_analysis', 'mixing_sessions', 'mastering_jobs', 'quality_assessments', 'production_reviews',
  'production_approvals', 'provider_usage_records', 'production_job_events',
];
const STATUSES = ['draft', 'planned', 'approved', 'generating', 'processing', 'quality_review', 'rights_review', 'human_review', 'completed', 'failed', 'cancelled', 'needs_revision'];

describe('production schema integrity & security', () => {
  let app: Pool;
  let owner: Pool;
  let A: Fixture;
  let B: Fixture;
  let manager: string;     // approver, but not an owner
  let creator: string;     // no production:approve
  let scoutVersion: string;
  let agentRunA: string;

  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);
  const asUser = <T>(userId: string, tenantId: string, fn: (c: PoolClient) => Promise<T>, commit = true) => asApp(app, { userId, tenantId }, fn, commit);
  const asOwnerA = <T>(fn: (c: PoolClient) => Promise<T>, commit = true) => asUser(A.userId, A.tenantId, fn, commit);

  async function member(f: Fixture, role: string, label: string) {
    const [u] = await q<{ id: string }>("INSERT INTO users (email, display_name, password_hash, email_verified_at) VALUES ($1, $2, 'x', now()) RETURNING id", [`${label}-${randomBytes(3).toString('hex')}@example.test`, label]);
    await q('INSERT INTO memberships (tenant_id, user_id, role_id) SELECT $1, $2, id FROM roles WHERE tenant_id IS NULL AND key = $3', [f.tenantId, u.id, role]);
    return u.id;
  }
  const job = async (f: Fixture = A, createdBy: string = f.userId) =>
    (await q<{ id: string }>("INSERT INTO production_jobs (tenant_id, title, objective, created_by) VALUES ($1, 'Afro-fusion single', 'Create a song', $2) RETURNING id", [f.tenantId, createdBy]))[0].id;
  const brief = async (j: string, f: Fixture = A) => (await q<{ id: string }>("INSERT INTO production_briefs (tenant_id, job_id, source, content, created_by) VALUES ($1, $2, 'human', '{\"concept\":\"x\"}', $3) RETURNING id", [f.tenantId, j, f.userId]))[0].id;
  async function plan(j: string, over: { exposure?: string; est?: number; max?: number; simulated?: boolean; limits?: string; provider?: string } = {}, f: Fixture = A) {
    const b = await brief(j, f);
    const exposure = over.exposure ?? 'bounded';
    return (await q<{ id: string }>(
      `INSERT INTO production_plans (tenant_id, job_id, brief_id, steps, provider_key, model_key, simulated, estimated_cost_micros, max_exposure_micros, exposure_class, provider_limits, author_kind, created_by)
       VALUES ($1, $2, $3, '[]', $4, 'm1', $5, $6, $7, $8, $9, 'human', $10) RETURNING id`,
      [f.tenantId, j, b, over.provider ?? 'fakeprov', over.simulated ?? true, over.est ?? 1000, over.max ?? 5000, exposure, over.limits ?? (exposure === 'bounded' ? '{"max_seconds":120}' : '{}'), f.userId]))[0].id;
  }
  const spec = async (j: string) => (await q<{ id: string }>("INSERT INTO composition_specs (tenant_id, job_id, spec, author_kind, created_by) VALUES ($1, $2, '{\"tempo\":100}', 'human', $3) RETURNING id", [A.tenantId, j, A.userId]))[0].id;
  const setStatus = (j: string, status: string, extra = '') => q(`UPDATE production_jobs SET status = $2 ${extra} WHERE id = $1`, [j, status]);
  const status = async (j: string) => (await q<{ status: string }>('SELECT status FROM production_jobs WHERE id = $1', [j]))[0].status;
  const approve = (userId: string, j: string, kind: string, decision = 'approved', comment: string | null = null, ack = false, f: Fixture = A) =>
    asUser(userId, f.tenantId, async (c) => (await c.query('SELECT production_record_approval($1, $2, $3, $4, $5) AS id', [j, kind, decision, comment, ack])).rows[0].id as string);
  async function verifiedAsset(f: Fixture = A) {
    const [a] = await q<{ id: string }>("INSERT INTO media_assets (tenant_id, name, asset_kind) VALUES ($1, 'out.wav', 'audio') RETURNING id", [f.tenantId]);
    return (await q<{ id: string }>(`INSERT INTO media_asset_versions (tenant_id, asset_id, object_key, sha256, size_bytes, declared_mime, status, detected_mime, verified_at)
      VALUES ($1, $2, $3, $4, 1000, 'audio/wav', 'verified', 'audio/wav', now()) RETURNING id`, [f.tenantId, a.id, `assets/t/${f.tenantId}/${randomBytes(6).toString('hex')}`, sha()]))[0].id;
  }
  async function request(j: string, p: string, s: string, over: Record<string, unknown> = {}) {
    const v = { provider: 'fakeprov', model: 'm1', simulated: true, est: 1000, mode: 'none', consent: null, key: `req-${randomBytes(6).toString('hex')}`, ...over } as Record<string, unknown>;
    return (await q<{ id: string }>(
      `INSERT INTO generation_requests (tenant_id, job_id, plan_id, composition_spec_id, provider_key, model_key, simulated, kind, prompt_text, voice_identity_mode, voice_consent_id, estimated_cost_micros, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'full_song', 'an uplifting afro-fusion track', $8, $9, $10, $11) RETURNING id`,
      [A.tenantId, j, p, s, v.provider, v.model, v.simulated, v.mode, v.consent, v.est, v.key]))[0].id;
  }
  const attempt = async (req: string, provider = 'fakeprov', providerJob: string | null = null) =>
    (await q<{ id: string; attempt_number: number }>('INSERT INTO generation_attempts (tenant_id, request_id, provider_key, provider_job_id) VALUES ($1, $2, $3, $4) RETURNING id, attempt_number', [A.tenantId, req, provider, providerJob]))[0];
  const output = async (j: string, req: string, att: string, idx = 0) =>
    (await q<{ id: string }>("INSERT INTO generation_outputs (tenant_id, job_id, request_id, attempt_id, output_index, kind, media_asset_version_id, simulated) VALUES ($1, $2, $3, $4, $5, 'full_mix', $6, true) RETURNING id", [A.tenantId, j, req, att, idx, await verifiedAsset()]))[0].id;
  const hasConstraint = (re: RegExp) => expect.objectContaining({ message: expect.stringMatching(re) });

  /** Walks a job through the whole legal path, satisfying every gate, up to (and including) `target`. */
  async function advance(j: string, target: string, opts: { finalApprover?: string; skipOutputs?: boolean } = {}) {
    const order = ['draft', 'planned', 'approved', 'generating', 'processing', 'quality_review', 'rights_review', 'human_review', 'completed'];
    const p = await plan(j);
    const s = await spec(j);
    const approver = opts.finalApprover ?? A.userId;
    const ctx: Record<string, string> = { p, s };
    for (const next of order.slice(1, order.indexOf(target) + 1)) {
      if (next === 'planned') await setStatus(j, 'planned', `, current_plan_id = '${p}'`);
      else if (next === 'approved') { await approve(approver, j, 'plan'); await setStatus(j, 'approved'); }
      else if (next === 'generating') {
        await setStatus(j, 'generating');
        if (!opts.skipOutputs) { ctx.request = await request(j, p, s); ctx.attempt = (await attempt(ctx.request)).id; ctx.output = await output(j, ctx.request, ctx.attempt); }
      } else if (next === 'human_review') {
        await q("INSERT INTO production_reviews (tenant_id, job_id, review_kind, reviewer_type, outcome, summary, created_by) VALUES ($1, $2, 'rights', 'human', 'pass', 'ok', $3)", [A.tenantId, j, A.userId]);
        await setStatus(j, 'human_review');
      } else if (next === 'completed') { await approve(approver, j, 'final'); await setStatus(j, 'completed'); }
      else await setStatus(j, next);
    }
    return ctx;
  }

  beforeAll(async () => {
    app = appPool();
    owner = ownerPool();
    A = await seedTenant(owner, 'prodA');
    B = await seedTenant(owner, 'prodB');
    manager = await member(A, 'manager', 'mgr');
    creator = await member(A, 'creator', 'crt');
    scoutVersion = (await q<{ id: string }>("SELECT v.id FROM agent_versions v JOIN agent_definitions d ON d.id = v.agent_id WHERE d.key = 'market_scout' AND v.is_current"))[0].id;
    agentRunA = (await q<{ id: string }>("INSERT INTO agent_runs (tenant_id, initiated_by, root_agent_version_id, kind, objective) VALUES ($1, $2, $3, 'single_agent', 'x') RETURNING id", [A.tenantId, A.userId, scoutVersion]))[0].id;
  });
  afterAll(async () => {
    await app.end();
    await owner.end();
  });

  describe('tenant isolation', () => {
    it('fails closed with no tenant context on every production table', async () => {
      await job();
      await asApp(app, { userId: A.userId }, async (c) => {
        for (const t of TABLES) expect({ t, n: (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n }).toEqual({ t, n: 0 });
      });
    });
    it('tenants cannot read or write each other\'s production data', async () => {
      const j = await job(A);
      await asUser(B.userId, B.tenantId, async (c) => {
        expect((await c.query('SELECT count(*)::int AS n FROM production_jobs WHERE id = $1', [j])).rows[0].n).toBe(0);
        await expect(c.query("UPDATE production_jobs SET title = 'hijack' WHERE id = $1", [j]).then((r) => r.rowCount)).resolves.toBe(0);
      }, false);
    });
    it('composite foreign keys stop one tenant referencing another\'s rows', async () => {
      const jB = await job(B);
      const jA = await job(A);
      const bBrief = await brief(jB, B);
      await expect(q("INSERT INTO production_plans (tenant_id, job_id, brief_id, steps, provider_key, model_key, simulated, estimated_cost_micros, max_exposure_micros, exposure_class, provider_limits, author_kind) VALUES ($1, $2, $3, '[]', 'prov', 'm', true, 1, 1, 'bounded', '{\"a\":1}', 'human')", [A.tenantId, jA, bBrief])).rejects.toThrow(/foreign key/);
      await expect(q("INSERT INTO production_jobs (tenant_id, title, objective, artist_id) VALUES ($1, 't', 'o', gen_random_uuid())", [A.tenantId])).rejects.toThrow(/foreign key/);
    });
  });

  describe('state machine', () => {
    it('a job starts as an empty draft, whoever inserts it', async () => {
      await expect(asOwnerA((c) => c.query("INSERT INTO production_jobs (tenant_id, title, objective, status) VALUES ($1, 't', 'o', 'approved')", [A.tenantId]), false)).rejects.toThrow(/starts as an empty draft/);
    });

    it('walks the whole legal path to completed, logging every transition with the actor', async () => {
      const j = await job();
      await advance(j, 'completed');
      expect(await status(j)).toBe('completed');
      const ev = await q<{ from_status: string | null; to_status: string }>('SELECT from_status, to_status FROM production_job_events WHERE job_id = $1 ORDER BY created_at', [j]);
      expect(ev.map((e) => e.to_status)).toEqual(['draft', 'planned', 'approved', 'generating', 'processing', 'quality_review', 'rights_review', 'human_review', 'completed']);
      expect(ev[0].from_status).toBeNull();
      expect((await q<{ completed_at: Date }>('SELECT completed_at FROM production_jobs WHERE id = $1', [j]))[0].completed_at).toBeInstanceOf(Date);
    });

    it('every edge that is NOT in the transition table is refused (all 144 pairs checked against the table)', async () => {
      const legal = new Set((await q<{ f: string; t: string }>('SELECT from_status AS f, to_status AS t FROM production_transitions')).map((r) => `${r.f}>${r.t}`));
      const failures: string[] = [];
      for (const from of STATUSES) {
        for (const to of STATUSES) {
          if (from === to) continue;
          const j = await job();
          // put the job in `from` WITHOUT running guards (session_replication_role disables triggers for this superuser session only)
          const c = await owner.connect();
          try {
            await c.query('BEGIN');
            await c.query("SET LOCAL session_replication_role = 'replica'");
            await c.query("UPDATE production_jobs SET status = $2, status_reason = 'seed', completed_at = CASE WHEN $2 = 'completed' THEN now() END WHERE id = $1", [j, from]);
            await c.query('COMMIT');
          } finally { c.release(); }
          const err = await asOwnerA((cl) => cl.query("UPDATE production_jobs SET status = $2, status_reason = 'x' WHERE id = $1", [j, to]), false).then(() => null, (e: Error) => e);
          const refusedAsIllegalEdge = !!err && /cannot move from|terminal state|is in terminal/.test(err.message);
          if (!legal.has(`${from}>${to}`) && !(err && (refusedAsIllegalEdge))) failures.push(`${from}>${to} should be refused as an illegal edge (${err?.message ?? 'allowed'})`);
          if (legal.has(`${from}>${to}`) && err && /cannot move from/.test(err.message)) failures.push(`${from}>${to} is legal but was refused as an illegal edge`);
        }
      }
      expect(failures).toEqual([]);
    }, 120_000);

    it('terminal states cannot be changed', async () => {
      const j = await job();
      await setStatus(j, 'cancelled', ", status_reason = 'stopped'");
      await expect(q("UPDATE production_jobs SET title = 'edit' WHERE id = $1", [j])).rejects.toThrow(/terminal state/);
      await expect(asOwnerA((c) => c.query("UPDATE production_jobs SET status = 'draft' WHERE id = $1", [j]), false)).rejects.toThrow(/terminal state|permission denied|cannot move/);
    });

    it('cancelling, failing or revising needs a reason', async () => {
      const j = await job();
      await expect(q("UPDATE production_jobs SET status = 'cancelled' WHERE id = $1", [j])).rejects.toThrow(/production_reason_required/);
    });

    it('records are refused on a finished job (no late edits to history)', async () => {
      const j = await job();
      await advance(j, 'completed');
      await expect(brief(j)).rejects.toThrow(/terminal state|cannot be changed/);
      const j2 = await job();
      await setStatus(j2, 'cancelled', ", status_reason = 'x'");
      await expect(plan(j2)).rejects.toThrow(/cannot be changed/);
    });
  });

  describe('human approval gates', () => {
    it('planned -> approved needs a human approval of the CURRENT plan', async () => {
      const j = await job();
      const p = await plan(j);
      await setStatus(j, 'planned', `, current_plan_id = '${p}'`);
      await expect(setStatus(j, 'approved')).rejects.toThrow(/no human approval/);
      await approve(A.userId, j, 'plan');
      await setStatus(j, 'approved');
      expect(await status(j)).toBe('approved');
    });

    it('the application role cannot write approvals directly', async () => {
      const j = await job();
      const p = await plan(j);
      await expect(asOwnerA((c) => c.query("INSERT INTO production_approvals (tenant_id, job_id, plan_id, kind, decision, decided_by) VALUES ($1, $2, $3, 'plan', 'approved', $4)", [A.tenantId, j, p, A.userId]), false)).rejects.toThrow(/permission denied/);
      await expect(asOwnerA((c) => c.query("UPDATE production_approvals SET decision = 'approved'"), false)).rejects.toThrow(/permission denied/);
      await expect(asOwnerA((c) => c.query('DELETE FROM production_approvals'), false)).rejects.toThrow(/permission denied/);
    });

    it('needs production:approve, the right stage and a different person from the requester (owners excepted)', async () => {
      const j = await job(A, manager);           // started by a manager
      const p = await plan(j);
      await setStatus(j, 'planned', `, current_plan_id = '${p}'`);
      await expect(approve(creator, j, 'plan')).rejects.toThrow(/production:approve is required/);
      await expect(approve(manager, j, 'plan')).rejects.toThrow(/someone else must decide/);          // own job
      await expect(approve(A.userId, j, 'final')).rejects.toThrow(/not possible while the job is planned/);
      await expect(approve(A.userId, j, 'plan', 'rejected')).rejects.toThrow(/null value|check constraint|violates/);   // rejection needs a comment
      await approve(A.userId, j, 'plan');                                                             // the owner may decide
      await expect(approve(A.userId, j, 'plan')).rejects.toThrow(/duplicate key|uq_production_plan_decision/);   // a plan is decided once
      const own = await job(A, A.userId);                                                              // an owner may approve their own (single-owner workspaces)
      const op = await plan(own);
      await setStatus(own, 'planned', `, current_plan_id = '${op}'`);
      await approve(A.userId, own, 'plan');
    });

    it('another workspace cannot decide on this job', async () => {
      const j = await job();
      const p = await plan(j);
      await setStatus(j, 'planned', `, current_plan_id = '${p}'`);
      await expect(approve(B.userId, j, 'plan', 'approved', null, false, B)).rejects.toThrow(/production job not found/);
    });

    it('a rejection is recorded and does not approve; revising needs a NEW plan which needs its own approval', async () => {
      const j = await job();
      const p1 = await plan(j);
      await setStatus(j, 'planned', `, current_plan_id = '${p1}'`);
      await approve(A.userId, j, 'plan', 'rejected', 'Too expensive');
      await expect(setStatus(j, 'approved')).rejects.toThrow(/no human approval/);
      await setStatus(j, 'needs_revision', ", status_reason = 'Too expensive'");
      await expect(setStatus(j, 'planned')).rejects.toThrow(/needs a \(new\) plan version/);       // same plan again: refused
      const p2 = await plan(j);
      await setStatus(j, 'planned', `, current_plan_id = '${p2}'`);
      await expect(setStatus(j, 'approved')).rejects.toThrow(/no human approval/);                  // the old (rejected) plan's decision does not carry over
      await approve(A.userId, j, 'plan');
      await setStatus(j, 'approved');
    });

    it('the plan cannot be swapped behind an approval', async () => {
      const j = await job();
      const p1 = await plan(j);
      await setStatus(j, 'planned', `, current_plan_id = '${p1}'`);
      await approve(A.userId, j, 'plan');
      await setStatus(j, 'approved');
      const p2 = await plan(j);
      await expect(q('UPDATE production_jobs SET current_plan_id = $2 WHERE id = $1', [j, p2])).rejects.toThrow(/plan of a job can only change when it is \(re\)planned/);
    });

    it('a plan whose provider cannot cap spending needs the approver to ACCEPT the exposure explicitly', async () => {
      const j = await job();
      const p = await plan(j, { exposure: 'unbounded_by_provider', est: 100, max: 90_000 });
      await setStatus(j, 'planned', `, current_plan_id = '${p}'`);
      await expect(approve(A.userId, j, 'plan', 'approved', null, false)).rejects.toThrow(/cannot cap spending/);
      await approve(A.userId, j, 'plan', 'approved', 'Accepting exposure up to $0.09', true);
      await setStatus(j, 'approved');
      expect((await q<{ acknowledged_unbounded: boolean }>("SELECT acknowledged_unbounded FROM production_approvals WHERE job_id = $1 AND kind = 'plan'", [j]))[0].acknowledged_unbounded).toBe(true);
    });

    it('a bounded plan claims which limits the provider enforces; an empty claim is refused', async () => {
      const j = await job();
      await expect(plan(j, { limits: '{}' })).rejects.toThrow(/violates check constraint/);
    });

    it('rights review is required before human review, and a human FINAL approval before completion', async () => {
      const j = await job();
      await advance(j, 'rights_review');
      await expect(setStatus(j, 'human_review')).rejects.toThrow(/rights review is required/);
      await q("INSERT INTO production_reviews (tenant_id, job_id, review_kind, reviewer_type, outcome, summary, agent_run_id) VALUES ($1, $2, 'rights', 'agent', 'concerns', 'advisory', $3)", [A.tenantId, j, agentRunA]);
      await setStatus(j, 'human_review');
      await expect(setStatus(j, 'completed')).rejects.toThrow(/human final approval/);          // an agent review is advisory: it is not a human decision
      await approve(A.userId, j, 'final', 'rejected', 'Not ready');
      await expect(setStatus(j, 'completed')).rejects.toThrow(/human final approval/);          // the LATEST decision is a rejection
      await approve(A.userId, j, 'final');
      await setStatus(j, 'completed');
    });

    it('rights review needs generated outputs to review', async () => {
      const j = await job();
      await advance(j, 'quality_review', { skipOutputs: true });
      await expect(setStatus(j, 'rights_review')).rejects.toThrow(/no generated outputs/);
    });
  });

  describe('generation requests: where money is spent', () => {
    async function approvedJob(over: Parameters<typeof plan>[1] = {}) {
      const j = await job();
      const p = await plan(j, over);
      const s = await spec(j);
      await setStatus(j, 'planned', `, current_plan_id = '${p}'`);
      await approve(A.userId, j, 'plan', 'approved', null, over.exposure === 'unbounded_by_provider');
      await setStatus(j, 'approved');
      return { j, p, s };
    }
    it('is impossible before approval', async () => {
      const j = await job();
      const p = await plan(j);
      const s = await spec(j);
      await expect(request(j, p, s)).rejects.toThrow(/generation needs an approved job/);
      await setStatus(j, 'planned', `, current_plan_id = '${p}'`);
      await expect(request(j, p, s)).rejects.toThrow(/generation needs an approved job/);
    });
    it('must follow the CURRENT approved plan', async () => {
      const { j, s } = await approvedJob();
      const other = await plan(j);
      await expect(request(j, other, s)).rejects.toThrow(/current, human-approved plan/);
    });
    it('cannot exceed the plan\'s approved maximum exposure, counting failed requests too', async () => {
      const { j, p, s } = await approvedJob({ est: 1000, max: 2500 });
      await request(j, p, s, { est: 1000 });
      const r2 = await request(j, p, s, { est: 1000 });
      await q("UPDATE generation_requests SET status = 'failed' WHERE id = $1", [r2]);        // a failed request may still have been charged
      await expect(request(j, p, s, { est: 1000 })).rejects.toThrow(/exceed the plan's approved maximum exposure/);
      await q("UPDATE generation_requests SET status = 'cancelled' WHERE tenant_id = $1 AND job_id = $2 AND status = 'pending'", [A.tenantId, j]);
      await request(j, p, s, { est: 1000 });          // a CANCELLED request frees its share
    });
    it('must use the approved provider/model (or a failover the plan named) and keep its real/simulated nature', async () => {
      const { j, p, s } = await approvedJob({ limits: '{"max_seconds":60,"failover":["backup"]}' });
      await expect(request(j, p, s, { provider: 'rogue' })).rejects.toThrow(/differs from the approved plan/);
      await expect(request(j, p, s, { model: 'm2' })).rejects.toThrow(/differs from the approved plan/);
      await expect(request(j, p, s, { simulated: false })).rejects.toThrow(/approved as simulated cannot run as real/);
      await request(j, p, s, { provider: 'backup', model: 'whatever' });
    });
    it('is idempotent per key', async () => {
      const { j, p, s } = await approvedJob();
      await request(j, p, s, { key: 'dup-key-0001' });
      await expect(request(j, p, s, { key: 'dup-key-0001' })).rejects.toThrow(/duplicate key/);
    });
    it('a persona or cloned voice needs a valid voice consent that permits AI synthesis; revoked, expired or wrong-kind consents fail', async () => {
      const { j, p, s } = await approvedJob({ est: 100, max: 100_000 });
      await expect(request(j, p, s, { mode: 'persona_voice' })).rejects.toThrow(/voice_consent_required|active voice consent/);
      await expect(request(j, p, s, { mode: 'cloned_voice' })).rejects.toThrow(/voice_consent_required|active voice consent/);
      const [h] = await q<{ id: string }>("INSERT INTO rights_holders (tenant_id, holder_type, legal_name) VALUES ($1, 'person', 'Vocalist') RETURNING id", [A.tenantId]);
      const [ev] = await q<{ id: string }>("INSERT INTO evidence_records (tenant_id, evidence_kind, title, content_sha256) VALUES ($1, 'consent_form', 'Voice consent', $2) RETURNING id", [A.tenantId, sha()]);
      const consent = async (over: { kind?: string; synth?: boolean; from?: string; to?: string | null; status?: string } = {}) =>
        (await q<{ id: string }>(`INSERT INTO consent_records (tenant_id, holder_id, consent_kind, ai_synthesis_permitted, valid_from, valid_to, status, revoked_at, evidence_record_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7 = 'revoked' THEN now() END, $8) RETURNING id`,
          [A.tenantId, h.id, over.kind ?? 'voice', over.synth ?? true, over.from ?? '2020-01-01', over.to ?? null, over.status ?? 'active', ev.id]))[0].id;
      for (const bad of [{ kind: 'likeness' }, { synth: false }, { from: '2999-01-01' }, { to: '2020-02-01' }, { status: 'revoked' }]) {
        await expect(request(j, p, s, { mode: 'persona_voice', consent: await consent(bad) })).rejects.toThrow(/voice_consent_invalid|active voice consent/);
      }
      await request(j, p, s, { mode: 'persona_voice', consent: await consent() });
      await request(j, p, s, { mode: 'generic_voice' });          // a generic (non-identity) voice needs none
    });
  });

  describe('attempts, outputs and callbacks', () => {
    async function open() {
      const j = await job();
      const ctx = await advance(j, 'generating');
      const r = await request(j, ctx.p, ctx.s);
      return { j, r };
    }
    it('numbers attempts sequentially and gaplessly even when created concurrently', async () => {
      const { r } = await open();
      const made = await Promise.all(Array.from({ length: 6 }, () => attempt(r)));
      expect(made.map((m) => m.attempt_number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    });
    it('a provider job id identifies ONE attempt: a duplicate cannot be recorded twice', async () => {
      const { r } = await open();
      await attempt(r, 'fakeprov', 'prov-job-1');
      await expect(attempt(r, 'fakeprov', 'prov-job-1')).rejects.toThrow(/duplicate key/);
    });
    it('finished attempts are immutable; failures must be classified; success needs a finish time', async () => {
      const { r } = await open();
      const a = await attempt(r);
      await expect(q("UPDATE generation_attempts SET status = 'failed', finished_at = now() WHERE id = $1", [a.id])).rejects.toThrow(/check constraint/);
      await q("UPDATE generation_attempts SET status = 'failed', error_class = 'retryable', error_message = 'boom', finished_at = now() WHERE id = $1", [a.id]);
      await expect(q("UPDATE generation_attempts SET status = 'succeeded' WHERE id = $1", [a.id])).rejects.toThrow(/terminal state/);
    });
    it('a duplicate callback cannot create a second output or a second cost record', async () => {
      const { j, r } = await open();
      const a = await attempt(r);
      const asset = await verifiedAsset();
      const ins = () => q("INSERT INTO generation_outputs (tenant_id, job_id, request_id, attempt_id, output_index, kind, media_asset_version_id, simulated) VALUES ($1, $2, $3, $4, 0, 'full_mix', $5, true) ON CONFLICT (attempt_id, output_index) DO NOTHING RETURNING id", [A.tenantId, j, r, a.id, asset]);
      expect(await ins()).toHaveLength(1);
      expect(await ins()).toHaveLength(0);
      const cost = () => q("INSERT INTO provider_usage_records (tenant_id, job_id, request_id, attempt_id, provider_key, model_key, cost_category, is_estimate, amount_micros, reported_by) VALUES ($1, $2, $3, $4, 'fakeprov', 'm1', 'generation', false, 500, 'provider') ON CONFLICT DO NOTHING RETURNING id", [A.tenantId, j, r, a.id]);
      expect(await cost()).toHaveLength(1);
      expect(await cost()).toHaveLength(0);
    });
    it('outputs must reference VERIFIED assets only', async () => {
      const { j, r } = await open();
      const a = await attempt(r);
      const [asset] = await q<{ id: string }>("INSERT INTO media_assets (tenant_id, name, asset_kind) VALUES ($1, 'q.wav', 'audio') RETURNING id", [A.tenantId]);
      const [v] = await q<{ id: string }>("INSERT INTO media_asset_versions (tenant_id, asset_id, object_key, sha256, size_bytes, declared_mime) VALUES ($1, $2, $3, $4, 10, 'audio/wav') RETURNING id", [A.tenantId, asset.id, `quarantine/t/${A.tenantId}/${randomBytes(6).toString('hex')}`, sha()]);
      await expect(q("INSERT INTO generation_outputs (tenant_id, job_id, request_id, attempt_id, output_index, kind, media_asset_version_id, simulated) VALUES ($1, $2, $3, $4, 0, 'full_mix', $5, true)", [A.tenantId, j, r, a.id, v.id])).rejects.toThrow(/not verified/);
    });
    it('selecting a variant needs both who and when, and is frozen once the job is finished', async () => {
      const j = await job();
      const ctx = await advance(j, 'human_review');
      await expect(asOwnerA((c) => c.query('UPDATE generation_outputs SET is_selected = true WHERE id = $1', [ctx.output]), false)).rejects.toThrow(/check constraint/);
      await asOwnerA((c) => c.query('UPDATE generation_outputs SET is_selected = true, selected_by = $2, selected_at = now() WHERE id = $1', [ctx.output, A.userId]));
      await approve(A.userId, j, 'final');
      await setStatus(j, 'completed');
      await expect(q('UPDATE generation_outputs SET is_selected = false, selected_by = NULL, selected_at = NULL WHERE id = $1', [ctx.output])).rejects.toThrow(/selection is frozen/);
    });
    it('stems say whether the provider delivered them or we derived them; derived stems name their tool', async () => {
      const { j, r } = await open();
      const a = await attempt(r);
      const out = await output(j, r, a.id);
      await expect(q("INSERT INTO audio_stems (tenant_id, output_id, stem_kind, source, media_asset_version_id) VALUES ($1, $2, 'vocals', 'derived_by_separation', $3)", [A.tenantId, out, await verifiedAsset()])).rejects.toThrow(/check constraint/);
      await expect(q("INSERT INTO audio_stems (tenant_id, output_id, stem_kind, source, media_asset_version_id) VALUES ($1, $2, 'multitrack', 'provider_delivered', $3)", [A.tenantId, out, await verifiedAsset()])).rejects.toThrow(/check constraint/);
      await q("INSERT INTO audio_stems (tenant_id, output_id, stem_kind, source, tool, media_asset_version_id) VALUES ($1, $2, 'vocals', 'derived_by_separation', 'demucs 4.0', $3)", [A.tenantId, out, await verifiedAsset()]);
    });
  });

  describe('processing never overwrites originals', () => {
    it('a mix result cannot be the original provider output, and a master cannot be its own source', async () => {
      const j = await job();
      const ctx = await advance(j, 'generating');
      const r = await request(j, ctx.p, ctx.s);
      const a = await attempt(r);
      const out = await output(j, r, a.id);
      const [{ media_asset_version_id: original }] = await q<{ media_asset_version_id: string }>('SELECT media_asset_version_id FROM generation_outputs WHERE id = $1', [out]);
      await expect(q("INSERT INTO mixing_sessions (tenant_id, job_id, source_output_id, tool, tool_version, result_asset_version_id, status, finished_at) VALUES ($1, $2, $3, 'ffmpeg', '8', $4, 'completed', now())", [A.tenantId, j, out, original])).rejects.toThrow(/cannot overwrite the original/);
      await expect(q("INSERT INTO mastering_jobs (tenant_id, job_id, source_asset_version_id, profile_key, tool, tool_version, result_asset_version_id, status, integrity_verified, finished_at) VALUES ($1, $2, $3, 'streaming', 'ffmpeg', '8', $3, 'completed', true, now())", [A.tenantId, j, original])).rejects.toThrow(/mastering_not_destructive/);
      await expect(q("INSERT INTO mastering_jobs (tenant_id, job_id, source_asset_version_id, profile_key, tool, tool_version, result_asset_version_id, status, integrity_verified, finished_at) VALUES ($1, $2, $3, 'streaming', 'ffmpeg', '8', $4, 'completed', false, now())", [A.tenantId, j, original, await verifiedAsset()])).rejects.toThrow(/check constraint/);   // completed needs integrity verified
      await q("INSERT INTO mastering_jobs (tenant_id, job_id, source_asset_version_id, profile_key, tool, tool_version, result_asset_version_id, status, integrity_verified, finished_at) VALUES ($1, $2, $3, 'streaming', 'ffmpeg', '8', $4, 'completed', true, now())", [A.tenantId, j, original, await verifiedAsset()]);
    });
    it('the same processing request is idempotent (same source, tool and parameters)', async () => {
      const j = await job();
      const ctx = await advance(j, 'generating');
      const r = await request(j, ctx.p, ctx.s);
      const out = await output(j, r, (await attempt(r)).id);
      const mix = () => q("INSERT INTO mixing_sessions (tenant_id, job_id, source_output_id, tool, tool_version, parameters) VALUES ($1, $2, $3, 'ffmpeg', '8.1', '{\"eq\":\"warm\"}')", [A.tenantId, j, out]);
      await mix();
      await expect(mix()).rejects.toThrow(/duplicate key/);
    });
  });

  describe('quality assessment honesty', () => {
    async function ctxJob() {
      const j = await job();
      await advance(j, 'generating');
      return j;
    }
    const ins = (j: string, kind: string, outcome: string, model: boolean, run: boolean) =>
      q(`INSERT INTO quality_assessments (tenant_id, job_id, assessment_kind, method, method_version, outcome, summary, model_provider, model_name, model_version, agent_run_id)
         VALUES ($1, $2, $3, 'm', '1', $4, 's', $5, $6, $7, $8)`, [A.tenantId, j, kind, outcome, model ? 'anthropic' : null, model ? 'claude' : null, model ? '5' : null, run ? agentRunA : null]);
    it('an AI artistic assessment is an opinion: never pass/fail, and always names its model and run', async () => {
      const j = await ctxJob();
      await expect(ins(j, 'ai_artistic', 'pass', true, true)).rejects.toThrow(/quality_outcome_vocabulary/);
      await expect(ins(j, 'ai_artistic', 'fail', true, true)).rejects.toThrow(/quality_outcome_vocabulary/);
      await expect(ins(j, 'ai_artistic', 'positive', false, false)).rejects.toThrow(/ai_assessment_names_its_model/);
      await ins(j, 'ai_artistic', 'mixed', true, true);
    });
    it('a technical check uses pass/warn/fail and cannot claim to come from a model', async () => {
      const j = await ctxJob();
      await expect(ins(j, 'technical', 'positive', false, false)).rejects.toThrow(/quality_outcome_vocabulary/);
      await expect(ins(j, 'technical', 'pass', true, true)).rejects.toThrow(/ai_assessment_names_its_model/);
      await ins(j, 'technical', 'warn', false, false);
    });
  });

  describe('immutability, integrity and the cost ledger', () => {
    it('versioned records are append-only for the application role and carry a content digest', async () => {
      const j = await job();
      const b = await brief(j);
      const [l] = await q<{ id: string; version: number; content_sha256: Buffer }>("INSERT INTO lyric_versions (tenant_id, job_id, title, language, sections, author_kind, created_by) VALUES ($1, $2, 'Song', 'en', '[{\"name\":\"V1\",\"lines\":[\"hi\"]}]', 'human', $3) RETURNING id, version, content_sha256", [A.tenantId, j, A.userId]);
      expect(l.version).toBe(1);
      expect(l.content_sha256).toHaveLength(32);
      for (const sql of [
        'UPDATE lyric_versions SET title = $1', 'DELETE FROM lyric_versions', 'UPDATE production_briefs SET content = $1', 'DELETE FROM production_briefs',
        'UPDATE production_plans SET max_exposure_micros = 999999999', 'DELETE FROM production_plans', 'UPDATE composition_specs SET spec = $1', 'DELETE FROM composition_specs',
        'UPDATE provider_usage_records SET amount_micros = 0', 'DELETE FROM provider_usage_records', 'UPDATE quality_assessments SET outcome = $1', 'UPDATE production_reviews SET outcome = $1',
        'DELETE FROM production_job_events', 'UPDATE production_job_events SET to_status = $1', 'DELETE FROM production_jobs', 'DELETE FROM audio_analysis',
      ]) {
        await expect(asOwnerA((c) => c.query(sql, sql.includes('$1') ? ['{"a":1}'] : []), false)).rejects.toThrow(/permission denied/);
      }
      expect(b).toBeDefined();
    });
    it('lyric and spec versions are numbered gaplessly under concurrency', async () => {
      const j = await job();
      const make = () => q("INSERT INTO lyric_versions (tenant_id, job_id, title, language, sections, author_kind) VALUES ($1, $2, 'T', 'en', '[{\"name\":\"V\",\"lines\":[\"x\"]}]', 'human') RETURNING version", [A.tenantId, j]);
      const vs = (await Promise.all(Array.from({ length: 5 }, make))).map((r) => (r[0] as { version: number }).version).sort((a, b) => a - b);
      expect(vs).toEqual([1, 2, 3, 4, 5]);
    });
    it('the cost ledger distinguishes estimates from provider-reported charges and refuses mislabelled rows', async () => {
      const j = await job();
      const ins = (est: boolean, by: string) => q("INSERT INTO provider_usage_records (tenant_id, job_id, provider_key, model_key, cost_category, is_estimate, amount_micros, reported_by) VALUES ($1, $2, 'p', 'm', 'processing', $3, 10, $4)", [A.tenantId, j, est, by]);
      await expect(ins(false, 'sonic_estimate')).rejects.toThrow(/check constraint/);   // an estimate cannot pose as an actual
      await expect(ins(true, 'provider')).rejects.toThrow(/check constraint/);
      await ins(true, 'sonic_estimate');
      await ins(false, 'provider');
    });
    it('every SECURITY DEFINER function added here is hardened (fixed search_path, not executable by PUBLIC)', async () => {
      const rows = await q<{ proname: string; public_exec: boolean; proconfig: string[] | null }>(
        `SELECT p.proname, has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec, p.proconfig FROM pg_proc p
          WHERE p.prosecdef AND p.proname IN ('production_plan_approved', 'production_job_transition_guard', 'production_job_log_transition', 'production_job_open_guard',
                'generation_request_guard', 'production_asset_guard', 'generation_output_select_guard', 'production_record_approval')`);
      expect(rows).toHaveLength(8);
      for (const r of rows) {
        expect({ fn: r.proname, public_exec: r.public_exec }).toEqual({ fn: r.proname, public_exec: false });
        expect(r.proconfig?.some((s) => s.startsWith('search_path=pg_catalog'))).toBe(true);
      }
    });
  });
});
