import { resolve } from 'node:path';

/**
 * Paths are resolved relative to this file rather than process.cwd(), so the
 * API behaves identically whether started from the repo root, from apps/api,
 * from compiled dist/, or under Jest. This file lives at
 * apps/api/{src|dist}/config/, i.e. four levels below the repository root.
 */
export const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..');
export const ENV_FILE_PATH = resolve(REPO_ROOT, '.env');
export const MIGRATIONS_DIR = resolve(REPO_ROOT, 'database');
