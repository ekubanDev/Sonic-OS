/**
 * Two Jest projects:
 *  - unit:        src/**\/*.spec.ts       — no I/O, fast.
 *  - integration: test/**\/*.int-spec.ts  — real PostgreSQL (sonic_test DB, recreated
 *                 from migrations once per run by globalSetup) and HTTP via supertest.
 */
const tsJest = ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }];

/** @type {import('jest').Config} */
module.exports = {
  // Temporal's gRPC client keeps a 30 s keepalive timer alive after
  // Connection.close() (grpc.keepalive_time_ms=30000). It is harmless but
  // would hold Jest open; --detectOpenHandles reports no JS-level leaks.
  forceExit: true,
  // Root-level only: Jest ignores testTimeout inside `projects` entries.
  testTimeout: 60000,
  projects: [
    {
      displayName: 'unit',
      testEnvironment: 'node',
      rootDir: __dirname,
      testMatch: ['<rootDir>/src/**/*.spec.ts'],
      transform: { '^.+\\.ts$': tsJest },
    },
    {
      displayName: 'integration',
      testEnvironment: 'node',
      rootDir: __dirname,
      testMatch: ['<rootDir>/test/**/*.int-spec.ts'],
      transform: { '^.+\\.ts$': tsJest },
      globalSetup: '<rootDir>/test/support/global-setup.ts',
      setupFiles: ['<rootDir>/test/support/env.ts'],
    },
  ],
};
