import { Injectable, OnModuleInit } from '@nestjs/common';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { AppConfigService } from '../../config/app-config.service';

export const PASSWORD_MIN_LENGTH = 12;
/** Upper bound stops multi-megabyte "passwords" being used to burn CPU/RAM. */
export const PASSWORD_MAX_LENGTH = 128;

/** Small sample of breached/common passwords; production should add a k-anonymity breach check (e.g. HIBP range API). */
const COMMON_PASSWORDS = new Set([
  'password1234', 'passwordpassword', '123456789012', 'qwertyuiopas', 'iloveyou1234',
  'administrator', 'letmeinplease', 'welcome12345', 'changeme1234', 'sonicos12345',
]);

/**
 * Argon2id password hashing (RFC 9106 / OWASP recommended).
 *
 * - Parameters come from configuration so cost can be raised over time;
 *   `needsRehash` upgrades stored hashes transparently on next login.
 * - The salt is generated per hash by the library and embedded in the PHC
 *   string together with the parameters.
 * - `verifyAgainstDummy` lets login spend the same time when the email does
 *   not exist, so response timing does not reveal which accounts are registered.
 */
@Injectable()
export class PasswordService implements OnModuleInit {
  private readonly options: { memoryCost: number; timeCost: number; parallelism: number };
  private dummyHash = '';

  constructor(config: AppConfigService) {
    this.options = {
      memoryCost: config.get('ARGON2_MEMORY_KIB'),
      timeCost: config.get('ARGON2_TIME_COST'),
      parallelism: config.get('ARGON2_PARALLELISM'),
    };
  }

  async onModuleInit(): Promise<void> {
    this.dummyHash = await this.hash(randomBytes(24).toString('base64'));
  }

  hash(password: string): Promise<string> {
    return argon2.hash(password, { type: argon2.argon2id, ...this.options });
  }

  /** Never throws: malformed stored hashes are treated as a failed match. */
  async verify(storedHash: string, password: string): Promise<boolean> {
    try {
      return await argon2.verify(storedHash, password);
    } catch {
      return false;
    }
  }

  async verifyAgainstDummy(password: string): Promise<void> {
    await this.verify(this.dummyHash, password);
  }

  needsRehash(storedHash: string): boolean {
    try {
      return argon2.needsRehash(storedHash, this.options);
    } catch {
      return true;
    }
  }

  /** Returns a human-readable reason the password is unacceptable, or null. */
  checkPolicy(password: string, ctx: { email: string; displayName?: string }): string | null {
    if (password.length < PASSWORD_MIN_LENGTH) return `Password must be at least ${PASSWORD_MIN_LENGTH} characters`;
    if (password.length > PASSWORD_MAX_LENGTH) return `Password must be at most ${PASSWORD_MAX_LENGTH} characters`;
    const lower = password.toLowerCase();
    if (COMMON_PASSWORDS.has(lower)) return 'This password is too common';
    if (new Set(password).size < 5) return 'Password is too repetitive';
    const local = ctx.email.split('@')[0]?.toLowerCase() ?? '';
    if (local.length >= 4 && lower.includes(local)) return 'Password must not contain your email address';
    return null;
  }
}
