import { generateOpaqueToken, hashOpaqueToken, OPAQUE_TOKEN_PATTERN } from './crypto';

describe('opaque tokens', () => {
  it('are 256-bit base64url strings stored as SHA-256 digests', () => {
    const t = generateOpaqueToken();
    expect(t.raw).toMatch(OPAQUE_TOKEN_PATTERN);
    expect(t.hash).toHaveLength(32);
    expect(hashOpaqueToken(t.raw).equals(t.hash)).toBe(true);
  });
  it('are unique', () => {
    const seen = new Set(Array.from({ length: 1000 }, () => generateOpaqueToken().raw));
    expect(seen.size).toBe(1000);
  });
});
