/**
 * CLI entry point: `pnpm db:migrate [--test] [--baseline=001_foundation]`.
 *
 *  --test       migrate the integration-test database (TEST_MIGRATION_DATABASE_URL)
 *               and create it if missing.
 *  --baseline=  comma-separated migration ids to record as already applied,
 *               used once for databases where 001 was applied by hand with psql.
 */
import { existsSync } from 'node:fs';
import { ENV_FILE_PATH, MIGRATIONS_DIR } from '../config/paths';
import { runMigrations } from './migrator';

async function main(): Promise<void> {
  if (existsSync(ENV_FILE_PATH)) process.loadEnvFile(ENV_FILE_PATH);
  const args = process.argv.slice(2);
  const test = args.includes('--test');
  const baselineArg = args.find((a) => a.startsWith('--baseline='));

  const databaseUrl = test ? process.env.TEST_MIGRATION_DATABASE_URL : process.env.MIGRATION_DATABASE_URL;
  if (!databaseUrl) throw new Error(`${test ? 'TEST_' : ''}MIGRATION_DATABASE_URL is not set`);

  await runMigrations({
    databaseUrl,
    migrationsDir: MIGRATIONS_DIR,
    appDbPassword: process.env.APP_DB_PASSWORD,
    createDatabase: test,
    baseline: baselineArg ? baselineArg.split('=')[1].split(',').filter(Boolean) : [],
  });
}

main().catch((err: unknown) => {
  console.error(`[migrate] ${(err as Error).message}`);
  process.exit(1);
});
