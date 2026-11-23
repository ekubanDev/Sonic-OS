import { AppConfigService } from '../../config/app-config.service';
import { PasswordService } from './password.service';

const cfg = (over: Record<string, number> = {}) =>
  ({ get: (k: string) => ({ ARGON2_MEMORY_KIB: 8192, ARGON2_TIME_COST: 1, ARGON2_PARALLELISM: 1, ...over })[k] }) as unknown as AppConfigService;

describe('PasswordService', () => {
  const svc = new PasswordService(cfg());
  beforeAll(() => svc.onModuleInit());

  it('produces Argon2id PHC hashes with configured parameters and a unique salt', async () => {
    const a = await svc.hash('correct horse battery staple');
    const b = await svc.hash('correct horse battery staple');
    expect(a).toMatch(/^\$argon2id\$v=19\$m=8192,t=1,p=1\$/);
    expect(a).not.toEqual(b); // random salt
  });

  it('verifies correct and rejects incorrect passwords', async () => {
    const h = await svc.hash('correct horse battery staple');
    await expect(svc.verify(h, 'correct horse battery staple')).resolves.toBe(true);
    await expect(svc.verify(h, 'Correct horse battery staple')).resolves.toBe(false);
  });

  it('treats malformed stored hashes as a failed match instead of throwing', async () => {
    await expect(svc.verify('not-a-hash', 'anything')).resolves.toBe(false);
  });

  it('flags hashes made with weaker parameters for rehash', async () => {
    const h = await svc.hash('correct horse battery staple');
    expect(svc.needsRehash(h)).toBe(false);
    const stronger = new PasswordService(cfg({ ARGON2_MEMORY_KIB: 19456, ARGON2_TIME_COST: 2 }));
    expect(stronger.needsRehash(h)).toBe(true);
  });

  it('dummy verification takes comparable time to a real one (timing-safe login)', async () => {
    const h = await svc.hash('correct horse battery staple');
    const t0 = process.hrtime.bigint();
    await svc.verify(h, 'wrong password!!');
    const real = Number(process.hrtime.bigint() - t0);
    const t1 = process.hrtime.bigint();
    await svc.verifyAgainstDummy('wrong password!!');
    const dummy = Number(process.hrtime.bigint() - t1);
    expect(dummy).toBeGreaterThan(real * 0.3);
  });

  describe('checkPolicy', () => {
    const ctx = { email: 'melody@example.com' };
    it.each([
      ['short', /at least 12/],
      ['a'.repeat(129), /at most 128/],
      ['password1234', /too common/],
      ['aaaaaaaaaaaaaaaa', /repetitive/],
      ['my-melody-rocks-2026', /email/],
    ])('rejects %s', (pw, msg) => expect(svc.checkPolicy(pw, ctx)).toMatch(msg));

    it('accepts a strong passphrase', () => expect(svc.checkPolicy('violet-tempo-harbor-91', ctx)).toBeNull());
  });
});
