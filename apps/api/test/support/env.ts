/**
 * Runs before every integration test file. Points the app at the disposable
 * sonic_test database and makes Argon2 cheap so the suite stays fast.
 * Rate limiting is off by default; the throttling test enables it explicitly.
 */
import { existsSync } from 'node:fs';
import { ENV_FILE_PATH } from '../../src/config/paths';

if (existsSync(ENV_FILE_PATH)) process.loadEnvFile(ENV_FILE_PATH);

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must be set for integration tests');
process.env.DATABASE_URL = testUrl;
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.THROTTLE_ENABLED = 'false';
process.env.COOKIE_SECURE = 'false';
process.env.ARGON2_MEMORY_KIB = '8192';
process.env.ARGON2_TIME_COST = '1';
