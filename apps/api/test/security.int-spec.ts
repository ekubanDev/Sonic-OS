import * as argon2 from 'argon2';
import { createHmac, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { ownerPool } from './support/db';
import { bearer, createTestApp, login, PASSWORD, signUp, TestApp } from './support/app';

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
function forge(payload: object, header: object = { alg: 'HS256', typ: 'JWT' }, secret = process.env.JWT_SECRET!): string {
  const body = `${b64(header)}.${b64(payload)}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}
const claimsFor = (sub: string, sid: string, tid: string | null, over: object = {}) => ({
  sub, sid, tid, typ: 'access', iat: now(), exp: now() + 600,
  iss: process.env.JWT_ISSUER ?? 'sonic-os', aud: process.env.JWT_AUDIENCE ?? 'sonic-os-api', ...over,
});

describe('Security hardening (integration)', () => {
  let t: TestApp;
  let owner: Pool;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
  });
  afterAll(async () => {
    await t.close();
    await owner.end();
  });

  async function ids(email: string) {
    const { rows: [r] } = await owner.query(
      `SELECT u.id AS user_id, m.tenant_id, (SELECT family_id FROM refresh_tokens WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS sid
         FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.email = $1 LIMIT 1`,
      [email],
    );
    return r as { user_id: string; tenant_id: string; sid: string };
  }

  describe('access-token attacks', () => {
    it('rejects alg=none, wrong-secret, expired and wrong-audience tokens', async () => {
      const s = await signUp(t, 'jwt');
      const { user_id, tenant_id, sid } = await ids(s.email);
      const good = claimsFor(user_id, sid, tenant_id);

      await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${forge(good)}`).expect(200); // control

      const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(good)}.`;
      await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${none}`).expect(401);
      await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${forge(good, undefined, 'x'.repeat(48))}`).expect(401);
      await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${forge({ ...good, exp: now() - 1 })}`).expect(401);
      await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${forge({ ...good, aud: 'other' })}`).expect(401);
    });

    it('a validly-signed token for a non-existent session is rejected (server-side session check)', async () => {
      const s = await signUp(t, 'nosession');
      const { user_id, tenant_id } = await ids(s.email);
      const res = await t.http.get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${forge(claimsFor(user_id, randomUUID(), tenant_id))}`).expect(401);
      expect(res.body.error).toBe('SESSION_EXPIRED');
    });

    it('a token naming a tenant the user does not belong to grants no tenant access', async () => {
      const a = await signUp(t, 'spoofa');
      const b = await signUp(t, 'spoofb');
      const A = await ids(a.email);
      const B = await ids(b.email);
      // Even with the signing key, a forged tid yields no membership → no permissions.
      const spoofed = forge(claimsFor(A.user_id, A.sid, B.tenant_id));
      const me = await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${spoofed}`).expect(200);
      expect(me.body.tenant).toBeNull();
      expect(me.body.permissions).toEqual([]);
      await t.http.get('/api/v1/projects').set('Authorization', `Bearer ${spoofed}`).expect(403);
    });

    it('accepts tokens only from the Authorization header', async () => {
      const s = await signUp(t, 'header');
      await t.http.get(`/api/v1/auth/me?access_token=${s.accessToken}`).expect(401);
      await t.http.get('/api/v1/auth/me').set('Cookie', `access_token=${s.accessToken}`).expect(401);
      await t.http.get('/api/v1/auth/me').set('Authorization', s.accessToken).expect(401);
    });
  });

  describe('account & tenant state', () => {
    it('disabling a user kills existing sessions immediately and blocks login', async () => {
      const s = await signUp(t, 'disabled');
      await owner.query("UPDATE users SET status = 'disabled' WHERE email = $1", [s.email]);
      await t.http.get('/api/v1/auth/me').set(...bearer(s)).expect(401);
      const res = await t.http.post('/api/v1/auth/login').send({ email: s.email, password: PASSWORD }).expect(403);
      expect(res.body.error).toBe('ACCOUNT_DISABLED');
    });

    it('a suspended tenant grants no permissions', async () => {
      const s = await signUp(t, 'suspendedtenant');
      const { tenant_id } = await ids(s.email);
      await owner.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tenant_id]);
      const res = await t.http.get('/api/v1/members').set(...bearer(s)).expect(403);
      expect(res.body.error).toBe('TENANT_REQUIRED');
    });

    it('transparently upgrades password hashes made with weaker Argon2 parameters', async () => {
      const s = await signUp(t, 'rehash');
      const weak = await argon2.hash(PASSWORD, { type: argon2.argon2id, memoryCost: 4096, timeCost: 1, parallelism: 1 });
      await owner.query('UPDATE users SET password_hash = $2 WHERE email = $1', [s.email, weak]);
      await login(t, s.email);
      const { rows: [u] } = await owner.query('SELECT password_hash FROM users WHERE email = $1', [s.email]);
      expect(u.password_hash).toMatch(/^\$argon2id\$v=19\$m=8192,t=1,p=1\$/);
      await login(t, s.email); // still valid after upgrade
    });

    it('never stores raw refresh, verification or reset tokens', async () => {
      const s = await signUp(t, 'atrest');
      const raw = s.cookie.split('=')[1];
      const { rows } = await owner.query(
        `SELECT count(*)::int AS n FROM refresh_tokens WHERE encode(token_hash, 'escape') LIKE '%' || $1 || '%'`,
        [raw.slice(0, 20)],
      );
      expect(rows[0].n).toBe(0);
      const { rows: [len] } = await owner.query(
        'SELECT DISTINCT octet_length(token_hash) AS l FROM refresh_tokens WHERE user_id = (SELECT id FROM users WHERE email = $1)',
        [s.email],
      );
      expect(len.l).toBe(32);
    });
  });

  describe('HTTP hardening', () => {
    it('sets security headers and hides framework fingerprints', async () => {
      const res = await t.http.get('/api/v1/health').expect(200);
      expect(res.body).toEqual({ status: 'ok', service: 'sonic-api' }); // backward-compatible contract
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toBeDefined();
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    });

    it('error responses expose a stable shape without internals', async () => {
      const res = await t.http.get('/api/v1/projects/not-a-uuid').set(...bearer(await signUp(t, 'errshape'))).expect(400);
      expect(Object.keys(res.body).sort()).toEqual(['error', 'message', 'requestId', 'statusCode']);
      expect(JSON.stringify(res.body)).not.toMatch(/stack|SELECT|pg_|node_modules/i);
    });
  });
});

describe('Rate limiting (integration)', () => {
  // ConfigModule validates env when AppModule is first imported, so load a
  // fresh module graph with throttling switched on.
  let t: TestApp;
  beforeAll(async () => {
    jest.resetModules();
    process.env.THROTTLE_ENABLED = 'true';
    const support = (await import('./support/app')) as typeof import('./support/app');
    t = await support.createTestApp();
  });
  afterAll(async () => {
    process.env.THROTTLE_ENABLED = 'false';
    await t.close();
  });

  it('limits login attempts per client to 10/minute', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await t.http.post('/api/v1/auth/login').send({ email: `nobody${i}@example.test`, password: 'whatever-password' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it('limits forgot-password to 3/minute (anti email-bombing)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await t.http.post('/api/v1/auth/forgot-password').send({ email: 'victim@example.test' })).status);
    }
    expect(statuses).toEqual([202, 202, 202, 429]);
  });
});
