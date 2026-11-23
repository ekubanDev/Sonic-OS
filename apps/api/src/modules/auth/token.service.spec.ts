import { JwtService } from '@nestjs/jwt';
import { createHmac } from 'node:crypto';
import { AppConfigService } from '../../config/app-config.service';
import { TokenService } from './token.service';

const SECRET = 'unit-test-secret-'.padEnd(48, 'x');
const settings: Record<string, unknown> = {
  JWT_SECRET: SECRET, JWT_ISSUER: 'sonic-os', JWT_AUDIENCE: 'sonic-os-api', ACCESS_TOKEN_TTL_SECONDS: 900,
};
const config = { get: (k: string) => settings[k] } as unknown as AppConfigService;
const svc = new TokenService(new JwtService({}), config);

const claims = {
  sub: '00000000-0000-4000-8000-000000000001',
  sid: '00000000-0000-4000-8000-000000000002',
  tid: '00000000-0000-4000-8000-000000000003',
};

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
function forge(header: object, payload: object, secret = SECRET, alg = 'sha256'): string {
  const body = `${b64(header)}.${b64(payload)}`;
  return `${body}.${createHmac(alg, secret).update(body).digest('base64url')}`;
}
const now = () => Math.floor(Date.now() / 1000);
const validPayload = () => ({ ...claims, typ: 'access', iat: now(), exp: now() + 900, iss: 'sonic-os', aud: 'sonic-os-api' });

describe('TokenService', () => {
  it('round-trips valid claims', async () => {
    const token = await svc.sign(claims);
    await expect(svc.verify(token)).resolves.toEqual({ ...claims, typ: 'access' });
  });

  it('accepts a null tenant', async () => {
    const token = await svc.sign({ ...claims, tid: null });
    await expect(svc.verify(token)).resolves.toMatchObject({ tid: null });
  });

  it('rejects a tampered payload', async () => {
    const [h, , s] = (await svc.sign(claims)).split('.');
    const evil = b64({ ...validPayload(), sub: '00000000-0000-4000-8000-000000000099' });
    await expect(svc.verify(`${h}.${evil}.${s}`)).resolves.toBeNull();
  });

  it('rejects alg=none tokens', async () => {
    const t = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(validPayload())}.`;
    await expect(svc.verify(t)).resolves.toBeNull();
  });

  it('rejects tokens signed with a different algorithm even with the right secret (alg pinning)', async () => {
    await expect(svc.verify(forge({ alg: 'HS512', typ: 'JWT' }, validPayload(), SECRET, 'sha512'))).resolves.toBeNull();
  });

  it('rejects tokens signed with another secret', async () => {
    await expect(svc.verify(forge({ alg: 'HS256', typ: 'JWT' }, validPayload(), 'another-secret'.padEnd(48, 'y')))).resolves.toBeNull();
  });

  it('rejects expired tokens', async () => {
    const p = { ...validPayload(), iat: now() - 2000, exp: now() - 1000 };
    await expect(svc.verify(forge({ alg: 'HS256', typ: 'JWT' }, p))).resolves.toBeNull();
  });

  it('rejects wrong issuer / audience', async () => {
    await expect(svc.verify(forge({ alg: 'HS256', typ: 'JWT' }, { ...validPayload(), iss: 'evil' }))).resolves.toBeNull();
    await expect(svc.verify(forge({ alg: 'HS256', typ: 'JWT' }, { ...validPayload(), aud: 'other-api' }))).resolves.toBeNull();
  });

  it('rejects correctly-signed tokens with the wrong shape', async () => {
    await expect(svc.verify(forge({ alg: 'HS256', typ: 'JWT' }, { ...validPayload(), typ: 'refresh' }))).resolves.toBeNull();
    await expect(svc.verify(forge({ alg: 'HS256', typ: 'JWT' }, { ...validPayload(), sub: "1' OR '1'='1" }))).resolves.toBeNull();
    const { sid: _sid, ...noSid } = validPayload();
    await expect(svc.verify(forge({ alg: 'HS256', typ: 'JWT' }, noSid))).resolves.toBeNull();
  });
});
