/**
 * Database-level security of the Module 02 agent schema, executed as the
 * runtime role. Proves isolation and evidence integrity hold independent of
 * application code.
 */
import { Pool, PoolClient } from 'pg';
import { appPool, asApp, Fixture, ownerPool, seedTenant } from './support/db';

const TENANT_TABLES = [
  'budget_policies', 'agent_runs', 'workflow_instances', 'agent_tasks', 'agent_task_attempts', 'approval_requests',
  'approval_decisions', 'budget_reservations', 'model_usage', 'agent_tool_invocations', 'workflow_events', 'agent_execution_logs',
];

describe('agent orchestration schema security (as sonic_app)', () => {
  let app: Pool;
  let owner: Pool;
  let A: Fixture;
  let B: Fixture;
  let runA: string;
  let taskA: string;
  let scoutVersion: string;

  const ctxA = () => ({ userId: A.userId, tenantId: A.tenantId });

  async function createRun(c: PoolClient, f: Fixture): Promise<{ runId: string; taskId: string }> {
    const { rows: [run] } = await c.query(
      `INSERT INTO agent_runs (tenant_id, initiated_by, root_agent_version_id, kind, objective)
       VALUES ($1, $2, $3, 'single_agent', 'test objective') RETURNING id`,
      [f.tenantId, f.userId, scoutVersion],
    );
    const { rows: [task] } = await c.query(
      `INSERT INTO agent_tasks (tenant_id, run_id, agent_version_id, step_key, purpose) VALUES ($1, $2, $3, 'main', 'single') RETURNING id`,
      [f.tenantId, run.id, scoutVersion],
    );
    return { runId: run.id, taskId: task.id };
  }

  beforeAll(async () => {
    app = appPool();
    owner = ownerPool();
    A = await seedTenant(owner, 'agentsa');
    B = await seedTenant(owner, 'agentsb');
    const { rows: [v] } = await owner.query(
      "SELECT v.id FROM agent_versions v JOIN agent_definitions d ON d.id = v.agent_id WHERE d.key = 'market_scout' AND v.is_current",
    );
    scoutVersion = v.id;
    ({ runId: runA, taskId: taskA } = await asApp(app, ctxA(), (c) => createRun(c, A), true));
  });
  afterAll(async () => {
    await app.end();
    await owner.end();
  });

  it('catalogue: 17 system agents visible and read-only (15 from Module 02 plus the Vocal Director and Quality Reviewer from Module 04)', async () => {
    await asApp(app, ctxA(), async (c) => {
      const { rows } = await c.query('SELECT count(*)::int AS n FROM agent_definitions');
      expect(rows[0].n).toBe(17);
    });
    await expect(asApp(app, ctxA(), (c) => c.query("UPDATE agent_definitions SET status = 'active'"))).rejects.toThrow(/permission denied/);
    await expect(asApp(app, ctxA(), (c) => c.query('UPDATE agent_versions SET max_task_budget_micros = 999999999'))).rejects.toThrow(/permission denied/);
    await expect(asApp(app, ctxA(), (c) =>
      c.query("INSERT INTO agent_tool_permissions (agent_version_id, tool_key) VALUES ($1, 'finance.payout')", [scoutVersion]),
    )).rejects.toThrow(/permission denied/);
  });

  it('fails closed without tenant context on every tenant table', async () => {
    await asApp(app, { userId: A.userId }, async (c) => {
      for (const t of TENANT_TABLES) {
        const { rows } = await c.query(`SELECT count(*)::int AS n FROM ${t}`);
        expect({ t, n: rows[0].n }).toEqual({ t, n: 0 });
      }
    });
  });

  it('tenant B cannot see or touch tenant A runs', async () => {
    await asApp(app, { userId: B.userId, tenantId: B.tenantId }, async (c) => {
      expect((await c.query('SELECT 1 FROM agent_runs WHERE id = $1', [runA])).rowCount).toBe(0);
      expect((await c.query("UPDATE agent_runs SET status = 'cancelled' WHERE id = $1", [runA])).rowCount).toBe(0);
    });
  });

  it('composite tenant FKs stop attaching rows to another tenant\'s run (FKs bypass RLS)', async () => {
    // B tries to hang a task off A's run while writing its own tenant_id.
    await expect(asApp(app, { userId: B.userId, tenantId: B.tenantId }, (c) =>
      c.query(
        `INSERT INTO agent_tasks (tenant_id, run_id, agent_version_id, step_key, purpose) VALUES ($1, $2, $3, 'x', 'step')`,
        [B.tenantId, runA, scoutVersion],
      ),
    )).rejects.toThrow(/foreign key/);
  });

  it('terminal runs and tasks cannot be rewritten', async () => {
    const { runId, taskId } = await asApp(app, ctxA(), (c) => createRun(c, A), true);
    await asApp(app, ctxA(), async (c) => {
      await c.query("UPDATE agent_tasks SET status = 'completed', output = '{\"ok\":true}' WHERE id = $1", [taskId]);
      await c.query("UPDATE agent_runs SET status = 'completed', result = '{\"ok\":true}' WHERE id = $1", [runId]);
    }, true);
    await expect(asApp(app, ctxA(), (c) => c.query("UPDATE agent_runs SET result = '{\"forged\":true}' WHERE id = $1", [runId])))
      .rejects.toThrow(/terminal state/);
    await expect(asApp(app, ctxA(), (c) => c.query("UPDATE agent_tasks SET output = '{}' WHERE id = $1", [taskId])))
      .rejects.toThrow(/terminal state/);
  });

  it('evidence tables are append-only for the app role', async () => {
    for (const sql of [
      'UPDATE workflow_events SET payload = \'{}\'',
      'DELETE FROM workflow_events',
      'UPDATE agent_execution_logs SET message = \'x\'',
      'DELETE FROM agent_execution_logs',
      'DELETE FROM model_usage',
      'UPDATE approval_decisions SET decision = \'approved\'',
      'DELETE FROM agent_tool_invocations',
    ]) {
      await expect(asApp(app, ctxA(), (c) => c.query(sql))).rejects.toThrow(/permission denied/);
    }
  });

  it('hash chain links events in order and detects tampering, even by the owner role', async () => {
    await asApp(app, ctxA(), async (c) => {
      for (let i = 0; i < 3; i++) {
        await c.query("INSERT INTO workflow_events (tenant_id, run_id, event_type, payload) VALUES ($1, $2, 'test.event', $3)", [
          A.tenantId, runA, JSON.stringify({ i }),
        ]);
      }
      await c.query("INSERT INTO agent_execution_logs (tenant_id, run_id, level, message) VALUES ($1, $2, 'info', 'hello')", [A.tenantId, runA]);
    }, true);

    const verify = () => asApp(app, ctxA(), async (c) => (await c.query('SELECT * FROM verify_run_evidence($1)', [runA])).rows);
    expect(await verify()).toEqual([
      { table_name: 'workflow_events', rows_checked: '3', valid: true, first_invalid_seq: null },
      { table_name: 'agent_execution_logs', rows_checked: '1', valid: true, first_invalid_seq: null },
    ]);

    // Client-supplied chain values are ignored: the trigger always recomputes them.
    await asApp(app, ctxA(), (c) => c.query(
      "INSERT INTO workflow_events (tenant_id, run_id, event_type, seq, hash, created_at) VALUES ($1, $2, 'test.forged', 1, '\\x00', '2000-01-01')",
      [A.tenantId, runA],
    ), true);
    const { rows: [last] } = await owner.query('SELECT seq, created_at > now() - interval \'1 minute\' AS fresh FROM workflow_events WHERE run_id = $1 ORDER BY seq DESC LIMIT 1', [runA]);
    expect(last).toEqual({ seq: '4', fresh: true });

    // A privileged edit (bypassing grants) is detected.
    await owner.query("UPDATE workflow_events SET payload = '{\"i\": 99}' WHERE run_id = $1 AND seq = 2", [runA]);
    const after = await verify();
    expect(after[0]).toMatchObject({ valid: false, first_invalid_seq: '2' });
  });

  it('hash verification does not depend on the session time zone', async () => {
    const { runId } = await asApp(app, ctxA(), (c) => createRun(c, A), true);
    await asApp(app, ctxA(), (c) => c.query(
      "INSERT INTO workflow_events (tenant_id, run_id, event_type) VALUES ($1, $2, 'test.tz')", [A.tenantId, runId]), true);
    const result = await asApp(app, ctxA(), async (c) => {
      await c.query("SET LOCAL TimeZone = 'Pacific/Kiritimati'");
      return (await c.query('SELECT valid FROM verify_run_evidence($1)', [runId])).rows;
    });
    expect(result.every((r) => r.valid)).toBe(true);
  });

  it('a decision can only be recorded once, on a pending unexpired request', async () => {
    const reqId = await asApp(app, ctxA(), async (c) => (await c.query(
      `INSERT INTO approval_requests (tenant_id, run_id, kind, reason, requested_by, temporal_workflow_id, gate_key, expires_at)
       VALUES ($1, $2, 'budget', 'test', $3, 'wf', 'gate1', now() + interval '1 hour') RETURNING id`,
      [A.tenantId, runA, A.userId])).rows[0].id, true);
    const decide = () => asApp(app, ctxA(), (c) => c.query(
      "INSERT INTO approval_decisions (tenant_id, approval_request_id, decided_by, decision) VALUES ($1, $2, $3, 'approved')",
      [A.tenantId, reqId, A.userId]), true);
    await decide();
    await expect(decide()).rejects.toThrow(/duplicate key|not pending/);

    const expired = await asApp(app, ctxA(), async (c) => (await c.query(
      `INSERT INTO approval_requests (tenant_id, run_id, kind, reason, requested_by, temporal_workflow_id, gate_key, expires_at)
       VALUES ($1, $2, 'budget', 'test', $3, 'wf', 'gate2', now() - interval '1 second') RETURNING id`,
      [A.tenantId, runA, A.userId])).rows[0].id, true);
    await expect(asApp(app, ctxA(), (c) => c.query(
      "INSERT INTO approval_decisions (tenant_id, approval_request_id, decided_by, decision) VALUES ($1, $2, $3, 'approved')",
      [A.tenantId, expired, A.userId]))).rejects.toThrow(/not pending/);
  });

  it('budget reservations are unique per task and immutable once settled', async () => {
    await asApp(app, ctxA(), (c) => c.query(
      `INSERT INTO budget_reservations (tenant_id, run_id, task_id, amount_micros, period_start) VALUES ($1, $2, $3, 1000, date_trunc('month', now()))`,
      [A.tenantId, runA, taskA]), true);
    await expect(asApp(app, ctxA(), (c) => c.query(
      `INSERT INTO budget_reservations (tenant_id, run_id, task_id, amount_micros, period_start) VALUES ($1, $2, $3, 1000, date_trunc('month', now()))`,
      [A.tenantId, runA, taskA]))).rejects.toThrow(/duplicate key/);
    await asApp(app, ctxA(), (c) => c.query("UPDATE budget_reservations SET status = 'settled', actual_micros = 10 WHERE task_id = $1", [taskA]), true);
    await expect(asApp(app, ctxA(), (c) => c.query("UPDATE budget_reservations SET actual_micros = 0 WHERE task_id = $1", [taskA])))
      .rejects.toThrow(/terminal state/);
  });
});
