/**
 * Recreates the integration-test database from migrations once per Jest run,
 * so every run starts from a known, fully-migrated schema.
 */
import { existsSync } from 'node:fs';
import { bundleWorkflowCode } from '@temporalio/worker';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { ENV_FILE_PATH, MIGRATIONS_DIR } from '../../src/config/paths';
import { runMigrations } from '../../src/database/migrator';

export default async function globalSetup(): Promise<void> {
  if (existsSync(ENV_FILE_PATH)) process.loadEnvFile(ENV_FILE_PATH);
  const url = process.env.TEST_MIGRATION_DATABASE_URL;
  if (!url) throw new Error('TEST_MIGRATION_DATABASE_URL must be set');

  const dbName = new URL(url).pathname.slice(1);
  // Hard guard: never drop anything that is not obviously a test database.
  if (!/_test$/.test(dbName)) throw new Error(`Refusing to reset non-test database "${dbName}"`);

  const admin = new URL(url);
  admin.pathname = '/postgres';
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await client.end();

  await runMigrations({
    databaseUrl: url,
    migrationsDir: MIGRATIONS_DIR,
    appDbPassword: process.env.APP_DB_PASSWORD,
    createDatabase: true,
    log: () => undefined,
  });

  // Temporal bundles workflow code with webpack + dynamic import(), which
  // Jest's VM cannot host; bundle once here in plain Node instead.
  const { code } = await bundleWorkflowCode({
    workflowsPath: require.resolve('../../src/modules/agents/orchestration/workflows'),
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error: console.error, log() {} } as never,
  });
  const dir = join(__dirname, '..', '..', 'node_modules', '.cache', 'sonic-test');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'workflow-bundle.js');
  writeFileSync(path, code);
  process.env.SONIC_TEST_WORKFLOW_BUNDLE = path;
}
