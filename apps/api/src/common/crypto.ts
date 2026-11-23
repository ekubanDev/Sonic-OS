import { createHash, randomBytes } from 'node:crypto';

/**
 * Opaque, single-purpose secrets (refresh tokens, email-verification, reset
 * and invitation tokens): 256 bits from the OS CSPRNG, base64url encoded
 * (43 chars). Only the SHA-256 digest is persisted, so a database leak does
 * not yield usable tokens. A plain (unsalted, fast) hash is appropriate here
 * because the input already has 256 bits of entropy — unlike passwords.
 */
export interface OpaqueToken {
  raw: string;
  hash: Buffer;
}

export const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function generateOpaqueToken(): OpaqueToken {
  const raw = randomBytes(32).toString('base64url');
  return { raw, hash: hashOpaqueToken(raw) };
}

export function hashOpaqueToken(raw: string): Buffer {
  return createHash('sha256').update(raw, 'utf8').digest();
}
