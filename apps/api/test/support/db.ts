import { randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';

/** Pool connected as the RLS-enforced runtime role (sonic_app). */
export const appPool = (): Pool => new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 });
/** Pool connected as the owner role — for fixtures only, bypasses RLS. */
export const ownerPool = (): Pool => new Pool({ connectionString: process.env.TEST_MIGRATION_DATABASE_URL, max: 2 });

/** Runs fn in a transaction with the given RLS context, then rolls back unless commit=true. */
export async function asApp<T>(
  pool: Pool,
  ctx: { userId?: string; tenantId?: string },
  fn: (c: PoolClient) => Promise<T>,
  commit = false,
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)", [
      ctx.userId ?? '',
      ctx.tenantId ?? '',
    ]);
    const result = await fn(c);
    await c.query(commit ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export interface Fixture {
  tenantId: string;
  userId: string;
  projectId: string;
}

/** Creates tenant + owner user + one project directly as the owner role. */
export async function seedTenant(owner: Pool, label: string): Promise<Fixture> {
  const suffix = randomUUID().slice(0, 8);
  const { rows: [u] } = await owner.query(
    "INSERT INTO users (email, display_name, password_hash, email_verified_at) VALUES ($1, $2, 'x', now()) RETURNING id",
    [`${label}-${suffix}@example.test`, label],
  );
  const { rows: [t] } = await owner.query('INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id', [
    label,
    `${label}-${suffix}`.toLowerCase(),
  ]);
  await owner.query(
    "INSERT INTO memberships (tenant_id, user_id, role_id) SELECT $1, $2, id FROM roles WHERE tenant_id IS NULL AND key = 'owner'",
    [t.id, u.id],
  );
  const { rows: [p] } = await owner.query(
    'INSERT INTO projects (tenant_id, title, created_by) VALUES ($1, $2, $3) RETURNING id',
    [t.id, `${label} project`, u.id],
  );
  return { tenantId: t.id, userId: u.id, projectId: p.id };
}
