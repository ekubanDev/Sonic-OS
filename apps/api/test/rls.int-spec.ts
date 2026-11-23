/**
 * Security tests for the database layer. These run as the real runtime role
 * (sonic_app) and prove tenant isolation holds even if application code is
 * buggy, e.g. a query that forgets a `WHERE tenant_id = ...` clause.
 */
import { Pool } from 'pg';
import { appPool, asApp, Fixture, ownerPool, seedTenant } from './support/db';

describe('PostgreSQL row-level security (as sonic_app)', () => {
  let app: Pool;
  let owner: Pool;
  let A: Fixture;
  let B: Fixture;

  beforeAll(async () => {
    app = appPool();
    owner = ownerPool();
    A = await seedTenant(owner, 'alpha');
    B = await seedTenant(owner, 'bravo');
  });
  afterAll(async () => {
    await app.end();
    await owner.end();
  });

  it('runtime role cannot bypass RLS', async () => {
    const { rows } = await app.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('fails closed with no context: nothing is visible', async () => {
    await asApp(app, {}, async (c) => {
      for (const table of ['projects', 'tenants', 'memberships', 'users', 'refresh_tokens', 'invitations', 'audit_events']) {
        const { rows } = await c.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect({ table, n: rows[0].n }).toEqual({ table, n: 0 });
      }
    });
  });

  it('a tenant sees only its own projects, even with an unscoped query', async () => {
    await asApp(app, { userId: A.userId, tenantId: A.tenantId }, async (c) => {
      const { rows } = await c.query('SELECT id FROM projects');
      expect(rows.map((r) => r.id)).toEqual([A.projectId]);
      const byId = await c.query('SELECT id FROM projects WHERE id = $1', [B.projectId]);
      expect(byId.rowCount).toBe(0);
    });
  });

  it('cannot write into another tenant', async () => {
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
        c.query('INSERT INTO projects (tenant_id, title) VALUES ($1, $2)', [B.tenantId, 'smuggled'])),
    ).rejects.toThrow(/row-level security/);

    const updated = await asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
      c.query("UPDATE projects SET title = 'pwned' WHERE id = $1", [B.projectId]));
    expect(updated.rowCount).toBe(0);

    const deleted = await asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
      c.query('DELETE FROM projects WHERE id = $1', [B.projectId]));
    expect(deleted.rowCount).toBe(0);

    // A row cannot be moved to another tenant either.
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
        c.query('UPDATE memberships SET tenant_id = $1 WHERE user_id = $2', [B.tenantId, A.userId])),
    ).rejects.toThrow(/permission denied/);
  });

  it('memberships and users of other tenants are invisible', async () => {
    await asApp(app, { userId: A.userId, tenantId: A.tenantId }, async (c) => {
      const m = await c.query('SELECT tenant_id FROM memberships');
      expect(m.rows.every((r) => r.tenant_id === A.tenantId)).toBe(true);
      const u = await c.query('SELECT id FROM users WHERE id = $1', [B.userId]);
      expect(u.rowCount).toBe(0);
      const t = await c.query('SELECT id FROM tenants');
      expect(t.rows.map((r) => r.id)).toEqual([A.tenantId]);
    });
  });

  it('spoofing app.tenant_id without membership exposes the tenant but not other users\' secrets', async () => {
    // Defence in depth: the API derives tenant_id from a verified membership,
    // but even if it were spoofed, per-user secret tables stay locked to app.user_id.
    await asApp(app, { userId: A.userId, tenantId: B.tenantId }, async (c) => {
      const rt = await c.query('SELECT 1 FROM refresh_tokens WHERE user_id = $1', [B.userId]);
      expect(rt.rowCount).toBe(0);
    });
  });

  it('password hashes are never readable by the app role', async () => {
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) => c.query('SELECT password_hash FROM users')),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) => c.query('SELECT * FROM users')),
    ).rejects.toThrow(/permission denied/);
  });

  it('immutable columns cannot be changed (email, tenant slug)', async () => {
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
        c.query("UPDATE users SET email = 'x@example.test' WHERE id = $1", [A.userId])),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
        c.query("UPDATE tenants SET slug = 'stolen' WHERE id = $1", [A.tenantId])),
    ).rejects.toThrow(/permission denied/);
  });

  it('system roles and their permissions are read-only', async () => {
    await asApp(app, { userId: A.userId, tenantId: A.tenantId }, async (c) => {
      const upd = await c.query("UPDATE roles SET rank = 100 WHERE key = 'viewer' AND tenant_id IS NULL");
      expect(upd.rowCount).toBe(0);
      const del = await c.query("DELETE FROM role_permissions WHERE role_id IN (SELECT id FROM roles WHERE tenant_id IS NULL)");
      expect(del.rowCount).toBe(0);
    });
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
        c.query(`INSERT INTO role_permissions (role_id, permission_key)
                 SELECT id, 'finance:approve' FROM roles WHERE tenant_id IS NULL AND key = 'viewer'`)),
    ).rejects.toThrow(/row-level security/);
  });

  it('a membership cannot reference another tenant\'s custom role', async () => {
    const { rows: [role] } = await owner.query(
      "INSERT INTO roles (tenant_id, key, name, rank) VALUES ($1, 'b_custom', 'B custom', 20) RETURNING id",
      [B.tenantId],
    );
    // Use a non-owner member so the last-owner guard does not fire first.
    const { rows: [member] } = await owner.query(
      "INSERT INTO users (email, display_name, password_hash) VALUES ($1, 'm', 'x') RETURNING id",
      [`member-${Date.now()}@example.test`],
    );
    await owner.query(
      "INSERT INTO memberships (tenant_id, user_id, role_id) SELECT $1, $2, id FROM roles WHERE tenant_id IS NULL AND key = 'viewer'",
      [A.tenantId, member.id],
    );
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
        c.query('UPDATE memberships SET role_id = $1 WHERE user_id = $2', [role.id, member.id])),
    ).rejects.toThrow(/not available in tenant/);
  });

  it('audit log is append-only and tenant-scoped', async () => {
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
        c.query("INSERT INTO audit_events (tenant_id, action) VALUES ($1, 'test.forged')", [B.tenantId])),
    ).rejects.toThrow(/row-level security/);
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) => c.query('DELETE FROM audit_events')),
    ).rejects.toThrow(/permission denied/);
  });

  it('a tenant can never lose its last active owner', async () => {
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
        c.query(
          "UPDATE memberships SET role_id = (SELECT id FROM roles WHERE tenant_id IS NULL AND key = 'viewer') WHERE user_id = $1",
          [A.userId],
        )),
    ).rejects.toThrow(/must keep at least one active owner/);
    await expect(
      asApp(app, { userId: A.userId, tenantId: A.tenantId }, (c) =>
        c.query('DELETE FROM memberships WHERE user_id = $1', [A.userId])),
    ).rejects.toThrow(/must keep at least one active owner/);
  });

  it('auth_create_tenant always assigns ownership to app.user_id', async () => {
    await expect(
      asApp(app, {}, (c) => c.query("SELECT auth_create_tenant('Ghost', 'ghost-tenant')")),
    ).rejects.toThrow(/app.user_id is required/);

    await asApp(app, { userId: A.userId }, async (c) => {
      const { rows: [r] } = await c.query("SELECT auth_create_tenant('Second', $1) AS id", [`second-${Date.now()}`]);
      const m = await c.query(
        "SELECT r.key FROM memberships m JOIN roles r ON r.id = m.role_id WHERE m.tenant_id = $1 AND m.user_id = $2",
        [r.id, A.userId],
      );
      expect(m.rows).toEqual([{ key: 'owner' }]);
    });
  });

  it('SECURITY DEFINER functions are hardened (no PUBLIC execute, fixed search_path)', async () => {
    const { rows } = await owner.query(`
      SELECT p.proname,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
             p.proconfig
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef`);
    expect(rows.length).toBeGreaterThanOrEqual(9);
    for (const fn of rows) {
      expect({ fn: fn.proname, public_exec: fn.public_exec }).toEqual({ fn: fn.proname, public_exec: false });
      expect(fn.proconfig?.some((s: string) => s.startsWith('search_path=pg_catalog'))).toBe(true);
    }
  });
});
