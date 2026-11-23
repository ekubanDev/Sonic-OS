import { validateEnv } from './env.validation';

const base = {
  APP_WEB_URL: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://sonic_app:pw@localhost:5433/sonic',
  JWT_SECRET: 'x'.repeat(48),
  S3_ACCESS_KEY: 'access',
  S3_SECRET_KEY: 'secret-value-for-tests',
};

describe('validateEnv', () => {
  it('accepts a valid configuration and applies typed defaults', () => {
    const env = validateEnv({ ...base, API_PORT: '4000', COOKIE_SECURE: 'false' });
    expect(env.API_PORT).toBe(4000);
    expect(env.COOKIE_SECURE).toBe(false);
    expect(env.ACCESS_TOKEN_TTL_SECONDS).toBe(900);
    expect(env.ARGON2_MEMORY_KIB).toBe(19456);
  });

  it('rejects a short JWT secret', () => {
    expect(() => validateEnv({ ...base, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET must be at least 32/);
  });

  it('rejects the .env.example placeholder secret', () => {
    expect(() => validateEnv({ ...base, JWT_SECRET: 'replace-with-a-random-32-byte-secret' })).toThrow(/placeholder/);
  });

  it('rejects placeholder DB passwords', () => {
    expect(() => validateEnv({ ...base, DATABASE_URL: 'postgresql://a:replace-with-app-db-password@h/db' })).toThrow(/DATABASE_URL/);
  });

  it('requires secure cookies in production', () => {
    expect(() => validateEnv({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'false' })).toThrow(/COOKIE_SECURE/);
  });

  it('rejects missing required variables without echoing values', () => {
    try {
      validateEnv({ JWT_SECRET: 'super-secret-value-that-must-not-leak-0123456789' });
      fail('expected to throw');
    } catch (e) {
      expect((e as Error).message).not.toContain('super-secret-value');
    }
  });

  it('requires Hermes URL and a strong key when AGENT_RUNTIME=hermes', () => {
    expect(() => validateEnv({ ...base, AGENT_RUNTIME: 'hermes' })).toThrow(/HERMES_API_URL and HERMES_API_KEY/);
    expect(() => validateEnv({ ...base, AGENT_RUNTIME: 'hermes', HERMES_API_URL: 'http://127.0.0.1:8650', HERMES_API_KEY: 'short' })).toThrow(/at least 24/);
    expect(validateEnv({ ...base, AGENT_RUNTIME: 'hermes', HERMES_API_URL: 'http://127.0.0.1:8650', HERMES_API_KEY: 'k'.repeat(32) }).AGENT_RUNTIME).toBe('hermes');
  });

  it('rejects malformed JSON in model routes and pricing', () => {
    expect(() => validateEnv({ ...base, AGENT_MODEL_ROUTES: '{bad' })).toThrow(/AGENT_MODEL_ROUTES must be valid JSON/);
  });

  it('requires S3 credentials when STORAGE_PROVIDER=s3, and forbids the fake store in production', () => {
    const { S3_ACCESS_KEY: _a, S3_SECRET_KEY: _s, ...noKeys } = base;
    expect(() => validateEnv(noKeys)).toThrow(/S3_ACCESS_KEY and S3_SECRET_KEY/);
    expect(validateEnv({ ...noKeys, STORAGE_PROVIDER: 'fake' }).STORAGE_PROVIDER).toBe('fake');
    expect(() => validateEnv({ ...noKeys, STORAGE_PROVIDER: 'fake', NODE_ENV: 'production', COOKIE_SECURE: 'true' })).toThrow(/not allowed in production/);
  });
});
