import { Pool } from 'pg';
import { ownerPool } from './support/db';
import { bearer, createTestApp, login, PASSWORD, refreshCookie, signUp, TestApp, tokenFromMail, uniqueEmail } from './support/app';

const CSRF: [string, string] = ['X-Sonic-CSRF', '1'];

describe('Auth API (integration)', () => {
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

  describe('registration & email verification', () => {
    it('registers user + owned workspace, stores an Argon2id hash, and emails a verification link', async () => {
      const email = uniqueEmail('reg');
      const res = await t.http.post('/api/v1/auth/register')
        .send({ email: email.toUpperCase(), password: PASSWORD, displayName: 'Reg', organizationName: 'Reg Records' })
        .expect(202);
      expect(res.body.message).toMatch(/verify/i);

      const { rows: [u] } = await owner.query(
        `SELECT u.password_hash, u.email_verified_at, r.key AS role
           FROM users u JOIN memberships m ON m.user_id = u.id JOIN roles r ON r.id = m.role_id WHERE u.email = $1`,
        [email],
      );
      expect(u.password_hash).toMatch(/^\$argon2id\$/);
      expect(u.email_verified_at).toBeNull();
      expect(u.role).toBe('owner');
      expect(t.mailer.lastTo(email)?.subject).toMatch(/verify/i);
    });

    it('blocks login until the email is verified, then allows it', async () => {
      const email = uniqueEmail('unverified');
      await t.http.post('/api/v1/auth/register').send({ email, password: PASSWORD, displayName: 'U', organizationName: 'U' }).expect(202);
      const blocked = await t.http.post('/api/v1/auth/login').send({ email, password: PASSWORD }).expect(403);
      expect(blocked.body.error).toBe('EMAIL_NOT_VERIFIED');

      const token = tokenFromMail(t.mailer, email);
      await t.http.post('/api/v1/auth/verify-email').send({ token }).expect(200);
      await t.http.post('/api/v1/auth/login').send({ email, password: PASSWORD }).expect(200);
      // Verification tokens are single-use.
      const reuse = await t.http.post('/api/v1/auth/verify-email').send({ token }).expect(400);
      expect(reuse.body.error).toBe('INVALID_TOKEN');
    });

    it('does not reveal whether an email is already registered', async () => {
      const s = await signUp(t, 'existing');
      t.mailer.clear();
      const res = await t.http.post('/api/v1/auth/register')
        .send({ email: s.email, password: 'another-strong-pass-77', displayName: 'X', organizationName: 'X' })
        .expect(202);
      expect(res.body).toEqual({ message: 'Check your email to verify your account.' });
      // The real owner is notified instead of a new account being created.
      expect(t.mailer.lastTo(s.email)?.subject).toMatch(/sign-up attempt/i);
      const { rows } = await owner.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [s.email]);
      expect(rows[0].n).toBe(1);
    });

    it('enforces the password policy', async () => {
      const res = await t.http.post('/api/v1/auth/register')
        .send({ email: uniqueEmail('weak'), password: 'password1234', displayName: 'W', organizationName: 'W' })
        .expect(400);
      expect(res.body.error).toBe('VALIDATION_FAILED');
    });

    it('rejects unknown fields (mass assignment) and malformed input', async () => {
      const res = await t.http.post('/api/v1/auth/register')
        .send({ email: uniqueEmail('mass'), password: PASSWORD, displayName: 'M', organizationName: 'M', emailVerified: true, role: 'owner' })
        .expect(400);
      expect(res.body.message).toEqual(expect.arrayContaining(['property emailVerified should not exist', 'property role should not exist']));
      await t.http.post('/api/v1/auth/register').send({ email: 'not-an-email', password: PASSWORD, displayName: 'x', organizationName: 'x' }).expect(400);
      await t.http.post('/api/v1/auth/verify-email').send({ token: "' OR 1=1 --" }).expect(400);
    });
  });

  describe('login', () => {
    it('returns an access token in the body and the refresh token only in a hardened cookie', async () => {
      const s = await signUp(t, 'cookie');
      const res = await t.http.post('/api/v1/auth/login').send({ email: s.email, password: PASSWORD }).expect(200);
      expect(res.body).toEqual({ accessToken: expect.any(String), tokenType: 'Bearer', expiresIn: 900 });
      expect(JSON.stringify(res.body)).not.toContain(refreshCookie(res).split('=')[1]);
      const setCookie = ([] as string[]).concat(res.headers['set-cookie']).join(';');
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/SameSite=Strict/i);
      expect(setCookie).toMatch(/Path=\/api\/v1\/auth/);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('gives the same generic error for unknown users and wrong passwords', async () => {
      const s = await signUp(t, 'generic');
      const a = await t.http.post('/api/v1/auth/login').send({ email: uniqueEmail('ghost'), password: PASSWORD }).expect(401);
      const b = await t.http.post('/api/v1/auth/login').send({ email: s.email, password: 'wrong-password-123' }).expect(401);
      expect(a.body.error).toBe('INVALID_CREDENTIALS');
      expect(b.body.error).toBe(a.body.error);
      expect(b.body.message).toBe(a.body.message);
    });

    it('locks the account after 10 failures, even for the correct password', async () => {
      const s = await signUp(t, 'lockout');
      for (let i = 0; i < 10; i++) {
        await t.http.post('/api/v1/auth/login').send({ email: s.email, password: `wrong-password-${i}` }).expect(401);
      }
      await t.http.post('/api/v1/auth/login').send({ email: s.email, password: PASSWORD }).expect(401);
      const { rows: [u] } = await owner.query('SELECT locked_until > now() AS locked FROM users WHERE email = $1', [s.email]);
      expect(u.locked).toBe(true);
    });

    it('/auth/me returns user, active tenant, role and permissions', async () => {
      const s = await signUp(t, 'me', 'Me Music');
      const res = await t.http.get('/api/v1/auth/me').set(...bearer(s)).expect(200);
      expect(res.body.user).toMatchObject({ email: s.email, emailVerified: true });
      expect(res.body.tenant.name).toBe('Me Music');
      expect(res.body.role).toEqual({ key: 'owner', name: 'Owner' });
      expect(res.body.permissions).toContain('finance:approve');
      expect(res.body.memberships).toHaveLength(1);
    });
  });

  describe('refresh-token rotation', () => {
    it('rotates on every refresh and issues a new access token', async () => {
      const s = await signUp(t, 'rotate');
      const r1 = await t.http.post('/api/v1/auth/refresh').set('Cookie', s.cookie).set(...CSRF).expect(200);
      const c1 = refreshCookie(r1);
      expect(c1).not.toEqual(s.cookie);
      await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${r1.body.accessToken}`).expect(200);
      const r2 = await t.http.post('/api/v1/auth/refresh').set('Cookie', c1).set(...CSRF).expect(200);
      expect(refreshCookie(r2)).not.toEqual(c1);
    });

    it('detects reuse of a rotated token and revokes the whole session', async () => {
      const s = await signUp(t, 'reuse');
      const r1 = await t.http.post('/api/v1/auth/refresh').set('Cookie', s.cookie).set(...CSRF).expect(200);
      const stolenAndReplayed = await t.http.post('/api/v1/auth/refresh').set('Cookie', s.cookie).set(...CSRF).expect(401);
      expect(stolenAndReplayed.body.error).toBe('SESSION_EXPIRED');

      // The legitimate client's newer token is dead too…
      await t.http.post('/api/v1/auth/refresh').set('Cookie', refreshCookie(r1)).set(...CSRF).expect(401);
      // …and so is every access token of that session, immediately.
      await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${r1.body.accessToken}`).expect(401);

      const { rows } = await owner.query(
        "SELECT count(*)::int AS n FROM audit_events WHERE action = 'auth.refresh_token_reuse' AND actor_user_id = (SELECT id FROM users WHERE email = $1)",
        [s.email],
      );
      expect(rows[0].n).toBe(1);
    });

    it('requires the CSRF header on cookie-authenticated endpoints', async () => {
      const s = await signUp(t, 'csrf');
      const res = await t.http.post('/api/v1/auth/refresh').set('Cookie', s.cookie).expect(403);
      expect(res.body.error).toBe('CSRF_HEADER_MISSING');
    });

    it('rejects garbage and missing refresh cookies', async () => {
      await t.http.post('/api/v1/auth/refresh').set(...CSRF).expect(401);
      await t.http.post('/api/v1/auth/refresh').set('Cookie', 'sonic_rt=' + 'A'.repeat(43)).set(...CSRF).expect(401);
    });
  });

  describe('logout', () => {
    it('logout revokes the session: refresh token and access token stop working', async () => {
      const s = await signUp(t, 'logout');
      await t.http.post('/api/v1/auth/logout').set('Cookie', s.cookie).set(...CSRF).expect(204);
      await t.http.post('/api/v1/auth/refresh').set('Cookie', s.cookie).set(...CSRF).expect(401);
      await t.http.get('/api/v1/auth/me').set(...bearer(s)).expect(401);
    });

    it('logout-all revokes every session of the user', async () => {
      const s1 = await signUp(t, 'logoutall');
      const s2 = await login(t, s1.email);
      await t.http.post('/api/v1/auth/logout-all').set(...bearer(s1)).expect(204);
      await t.http.get('/api/v1/auth/me').set(...bearer(s2)).expect(401);
      await t.http.post('/api/v1/auth/refresh').set('Cookie', s2.cookie).set(...CSRF).expect(401);
    });
  });

  describe('password reset', () => {
    it('resets the password, revokes all sessions and notifies the user', async () => {
      const s = await signUp(t, 'reset');
      const forgot = await t.http.post('/api/v1/auth/forgot-password').send({ email: s.email }).expect(202);
      const token = tokenFromMail(t.mailer, s.email);

      await t.http.post('/api/v1/auth/reset-password').send({ token, password: 'new-strong-passphrase-42' }).expect(200);
      expect(t.mailer.lastTo(s.email)?.subject).toMatch(/password was changed/i);

      await t.http.get('/api/v1/auth/me').set(...bearer(s)).expect(401);
      await t.http.post('/api/v1/auth/login').send({ email: s.email, password: PASSWORD }).expect(401);
      await t.http.post('/api/v1/auth/login').send({ email: s.email, password: 'new-strong-passphrase-42' }).expect(200);
      // Single use.
      await t.http.post('/api/v1/auth/reset-password').send({ token, password: 'yet-another-pass-99' }).expect(400);

      // Unknown email gets the identical response (no enumeration).
      const unknown = await t.http.post('/api/v1/auth/forgot-password').send({ email: uniqueEmail('nobody') }).expect(202);
      expect(unknown.body).toEqual(forgot.body);
    });

    it('only the newest reset link is valid, and expired links are rejected', async () => {
      const s = await signUp(t, 'resetold');
      await t.http.post('/api/v1/auth/forgot-password').send({ email: s.email }).expect(202);
      const first = tokenFromMail(t.mailer, s.email);
      await t.http.post('/api/v1/auth/forgot-password').send({ email: s.email }).expect(202);
      const second = tokenFromMail(t.mailer, s.email);
      await t.http.post('/api/v1/auth/reset-password').send({ token: first, password: 'new-strong-passphrase-42' }).expect(400);

      await owner.query(
        "UPDATE password_reset_tokens SET expires_at = now() - interval '1 minute' WHERE user_id = (SELECT id FROM users WHERE email = $1)",
        [s.email],
      );
      await t.http.post('/api/v1/auth/reset-password').send({ token: second, password: 'new-strong-passphrase-42' }).expect(400);
    });

    it('rejects a weak new password without consuming the token', async () => {
      const s = await signUp(t, 'resetweak');
      await t.http.post('/api/v1/auth/forgot-password').send({ email: s.email }).expect(202);
      const token = tokenFromMail(t.mailer, s.email);
      await t.http.post('/api/v1/auth/reset-password').send({ token, password: 'short' }).expect(400);
      await t.http.post('/api/v1/auth/reset-password').send({ token, password: 'new-strong-passphrase-42' }).expect(200);
    });
  });
});
