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

// Module 02: isolated Temporal namespace and a task queue unique to this test
// file (Jest runs files in parallel), deterministic fake agent runtime, and
// fast polling/heartbeats so failure-recovery tests run in seconds.
process.env.TEMPORAL_NAMESPACE = 'sonic-test';
process.env.TEMPORAL_TASK_QUEUE = `sonic-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
process.env.AGENT_RUNTIME = 'fake';
process.env.AGENT_POLL_INTERVAL_MS = '100';
process.env.AGENT_HEARTBEAT_SECONDS = '2';

// Module 03: a dedicated test bucket on the local MinIO; short presign TTLs are set per-test via the store.
process.env.S3_BUCKET = 'sonic-media-test';
process.env.STORAGE_PROVIDER = 's3';
process.env.S3_ANCHOR_BUCKET = 'sonic-anchors-test';
process.env.ANCHOR_LOCK_MODE = 'GOVERNANCE';
process.env.ANCHOR_RETENTION_DAYS = '1';
