import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/bootstrap';
import { InMemoryMailer, Mailer } from '../../src/modules/mail/mailer';

export interface TestApp {
  app: INestApplication;
  http: ReturnType<typeof request>;
  mailer: InMemoryMailer;
  close: () => Promise<void>;
}

/** Boots the real AppModule + production HTTP pipeline; only the mail transport is swapped. */
export async function createTestApp(env: Record<string, string> = {}): Promise<TestApp> {
  Object.assign(process.env, env);
  const mailer = new InMemoryMailer();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Mailer)
    .useValue(mailer)
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  configureApp(app);
  await app.init();
  return { app, http: request(app.getHttpServer()), mailer, close: () => app.close() };
}

export const PASSWORD = 'violet-tempo-harbor-91';
export const uniqueEmail = (label = 'user'): string => `${label}-${randomUUID().slice(0, 8)}@example.test`;

/** Extracts the one-time token from the link in the most recent email to `to`. */
export function tokenFromMail(mailer: InMemoryMailer, to: string): string {
  const mail = mailer.lastTo(to);
  const m = mail && /#token=([A-Za-z0-9_-]{43})/.exec(mail.text);
  if (!m) throw new Error(`No token email found for ${to}`);
  return m[1];
}

/** Extracts the raw refresh cookie value from a response's Set-Cookie header. */
export function refreshCookie(res: request.Response): string {
  const raw = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('sonic_rt='));
  if (!raw) throw new Error('No refresh cookie set');
  return raw.split(';')[0];
}

export interface Session {
  email: string;
  accessToken: string;
  cookie: string;
}

/** Register (creating a workspace) → verify email → login. */
export async function signUp(t: TestApp, label = 'user', organizationName = `${label} Org`): Promise<Session> {
  const email = uniqueEmail(label);
  await t.http.post('/api/v1/auth/register').send({ email, password: PASSWORD, displayName: label, organizationName }).expect(202);
  await t.http.post('/api/v1/auth/verify-email').send({ token: tokenFromMail(t.mailer, email) }).expect(200);
  return login(t, email);
}

export async function login(t: TestApp, email: string, password = PASSWORD): Promise<Session> {
  const res = await t.http.post('/api/v1/auth/login').send({ email, password }).expect(200);
  return { email, accessToken: res.body.accessToken, cookie: refreshCookie(res) };
}

export const bearer = (s: Session): [string, string] => ['Authorization', `Bearer ${s.accessToken}`];

/** Owner invites a new person with `roleKey`; they register via the invitation and sign in. */
export async function inviteMember(t: TestApp, owner: Session, roleKey: string, label = roleKey): Promise<Session & { userId: string }> {
  const roles = await t.http.get('/api/v1/roles').set(...bearer(owner)).expect(200);
  const role = (roles.body as { id: string; key: string }[]).find((r) => r.key === roleKey)!;
  const email = uniqueEmail(label);
  await t.http.post('/api/v1/invitations').set(...bearer(owner)).send({ email, roleId: role.id }).expect(201);
  await t.http.post('/api/v1/auth/register').send({ email, password: PASSWORD, displayName: label, invitationToken: tokenFromMail(t.mailer, email) }).expect(201);
  const s = await login(t, email);
  const me = await t.http.get('/api/v1/auth/me').set(...bearer(s)).expect(200);
  return { ...s, userId: me.body.user.id };
}
