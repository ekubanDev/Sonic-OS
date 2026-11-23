import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

/**
 * Minimal, dependency-free SQL migration runner.
 *
 * Why not an ORM migrator: SONIC OS relies on PostgreSQL row-level security,
 * SECURITY DEFINER functions, role grants and column-level privileges. Those
 * are expressed most clearly and reviewably as plain SQL, so migrations are
 * the numbered `database/NNN_name.sql` files and this runner only tracks
 * which ones have been applied.
 *
 * Guarantees:
 *  - each migration runs in its own transaction (all-or-nothing);
 *  - a pg advisory lock prevents two runners racing each other;
 *  - applied files are checksummed, and editing one after it ran is an error
 *    (fix forward with a new migration instead).
 */

export interface MigrationOptions {
  /** Owner-role connection string. Never the runtime app role. */
  databaseUrl: string;
  migrationsDir: string;
  /** Password to assign to the sonic_app login role after migrating. */
  appDbPassword?: string;
  /** Create the target database first if it does not exist. */
  createDatabase?: boolean;
  /** Record these migration ids as applied without executing them. */
  baseline?: string[];
  log?: (msg: string) => void;
}

interface MigrationFile {
  id: string;
  sql: string;
  checksum: string;
}

// Arbitrary constant identifying the SONIC OS migration lock.
const ADVISORY_LOCK_KEY = 0x50_4e_49_43;

export function loadMigrationFiles(dir: string): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => {
      const sql = readFileSync(join(dir, f), 'utf8');
      return {
        id: f.replace(/\.sql$/, ''),
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      };
    });
}

async function ensureDatabaseExists(databaseUrl: string, log: (m: string) => void): Promise<void> {
  const target = new URL(databaseUrl);
  const dbName = decodeURIComponent(target.pathname.slice(1));
  if (!/^[a-z_][a-z0-9_]*$/.test(dbName)) throw new Error(`Refusing to create unsafe database name "${dbName}"`);
  const admin = new URL(databaseUrl);
  admin.pathname = '/postgres';
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (!rowCount) {
      // Identifier validated against a strict pattern above; CREATE DATABASE cannot be parameterised.
      await client.query(`CREATE DATABASE "${dbName}"`);
      log(`created database ${dbName}`);
    }
  } finally {
    await client.end();
  }
}

export async function runMigrations(opts: MigrationOptions): Promise<string[]> {
  const log = opts.log ?? ((m: string) => console.log(`[migrate] ${m}`));
  if (opts.createDatabase) await ensureDatabaseExists(opts.databaseUrl, log);

  const files = loadMigrationFiles(opts.migrationsDir);
  const client = new Client({ connectionString: opts.databaseUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      baseline BOOLEAN NOT NULL DEFAULT false
    )`);

    const { rows } = await client.query<{ id: string; checksum: string }>('SELECT id, checksum FROM schema_migrations');
    const done = new Map(rows.map((r) => [r.id, r.checksum]));

    for (const id of opts.baseline ?? []) {
      const file = files.find((f) => f.id === id);
      if (!file) throw new Error(`Cannot baseline unknown migration ${id}`);
      if (!done.has(id)) {
        await client.query('INSERT INTO schema_migrations (id, checksum, baseline) VALUES ($1, $2, true)', [id, file.checksum]);
        done.set(id, file.checksum);
        log(`baselined ${id} (recorded as applied, not executed)`);
      }
    }

    for (const file of files) {
      const previous = done.get(file.id);
      if (previous !== undefined) {
        if (previous !== file.checksum) {
          throw new Error(`Migration ${file.id} was modified after being applied. Create a new migration instead.`);
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(file.sql);
        await client.query('INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)', [file.id, file.checksum]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file.id} failed: ${(err as Error).message}`);
      }
      applied.push(file.id);
      log(`applied ${file.id}`);
    }

    if (opts.appDbPassword) {
      const { rowCount } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'sonic_app'");
      if (rowCount) {
        // ALTER ROLE cannot take bind parameters; escapeLiteral is pg's safe quoting.
        await client.query(`ALTER ROLE sonic_app WITH LOGIN PASSWORD ${client.escapeLiteral(opts.appDbPassword)}`);
        log('sonic_app login password synchronised from APP_DB_PASSWORD');
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
  if (applied.length === 0) log('database is up to date');
  return applied;
}
