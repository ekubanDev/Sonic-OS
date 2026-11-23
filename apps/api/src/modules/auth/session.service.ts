import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { generateOpaqueToken, hashOpaqueToken, OPAQUE_TOKEN_PATTERN } from '../../common/crypto';
import type { ClientMeta } from '../../common/request-context';
import { AppConfigService } from '../../config/app-config.service';
import { DatabaseService, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';

export interface IssuedSession {
  refreshToken: string;
  sessionId: string; // == family_id
  userId: string;
  tenantId: string | null;
  familyExpiresAt: Date;
}

export type RotationResult =
  | { ok: true; session: IssuedSession }
  | { ok: false; reason: 'unknown' | 'expired' | 'revoked' | 'reuse_detected' };

interface RefreshRow {
  id: string;
  family_id: string;
  user_id: string;
  tenant_id: string | null;
  expires_at: Date;
  family_expires_at: Date;
  used_at: Date | null;
  revoked_at: Date | null;
}

const DAY_MS = 86_400_000;

/**
 * Refresh-token sessions with rotation and reuse detection.
 *
 *   login ──► T1 ──refresh──► T2 ──refresh──► T3 …   (one "family" = one session)
 *
 * - Each refresh marks the presented token `used_at` and issues a child.
 * - Presenting a token that was ALREADY used means two parties hold it (the
 *   legitimate client and an attacker who stole it). We cannot tell which is
 *   which, so the entire family is revoked and both must sign in again.
 * - Sliding idle expiry (REFRESH_TOKEN_IDLE_DAYS) is capped by an absolute
 *   family lifetime (REFRESH_TOKEN_ABSOLUTE_DAYS) that rotation never extends.
 * - The family id doubles as the access token `sid`; the auth guard checks the
 *   family is still live on every request, so logout/revocation is immediate.
 */
@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly config: AppConfigService,
  ) {}

  /** Starts a new session (family). Must run inside a tx with app.user_id = userId. */
  async create(tx: Tx, userId: string, tenantId: string | null, client: ClientMeta): Promise<IssuedSession> {
    const familyId = randomUUID();
    const now = Date.now();
    const familyExpiresAt = new Date(now + this.config.get('REFRESH_TOKEN_ABSOLUTE_DAYS') * DAY_MS);
    const refreshToken = await this.insertToken(tx, {
      familyId, userId, tenantId, parentId: null, familyExpiresAt, client,
    });
    return { refreshToken, sessionId: familyId, userId, tenantId, familyExpiresAt };
  }

  /**
   * Rotates a refresh token. `nextTenantId` switches the session's active
   * tenant (caller must have verified membership). Reuse detection commits the
   * family revocation even though the request itself fails.
   */
  async rotate(rawToken: string, client: ClientMeta, nextTenantId?: string | null): Promise<RotationResult> {
    if (!OPAQUE_TOKEN_PATTERN.test(rawToken)) return { ok: false, reason: 'unknown' };
    const hash = hashOpaqueToken(rawToken);

    const resolved = await this.db.anonymous((tx) =>
      tx.maybeOne<{ token_id: string; user_id: string }>('SELECT * FROM auth_resolve_refresh_token($1)', [hash]),
    );
    if (!resolved) return { ok: false, reason: 'unknown' };

    return this.db.withContext({ userId: resolved.user_id }, async (tx) => {
      // Row lock serialises concurrent refreshes of the same token: the second
      // waits, then observes used_at and is treated as reuse.
      const row = await tx.one<RefreshRow>(
        `SELECT id, family_id, user_id, tenant_id, expires_at, family_expires_at, used_at, revoked_at
           FROM refresh_tokens WHERE id = $1 FOR UPDATE`,
        [resolved.token_id],
      );

      if (row.revoked_at) return { ok: false, reason: 'revoked' } as const;

      if (row.used_at) {
        const revoked = await this.revokeFamilyTx(tx, row.family_id, 'reuse_detected');
        await this.audit.record(tx, {
          action: 'auth.refresh_token_reuse',
          actorUserId: row.user_id,
          targetType: 'session',
          targetId: row.family_id,
          metadata: { revokedTokens: revoked },
          client,
        });
        this.logger.warn(`Refresh-token reuse detected; session family revoked (user=${row.user_id})`);
        return { ok: false, reason: 'reuse_detected' } as const;
      }

      const now = new Date();
      if (row.expires_at <= now || row.family_expires_at <= now) return { ok: false, reason: 'expired' } as const;

      await tx.exec('UPDATE refresh_tokens SET used_at = now() WHERE id = $1', [row.id]);
      const tenantId = nextTenantId === undefined ? row.tenant_id : nextTenantId;
      const refreshToken = await this.insertToken(tx, {
        familyId: row.family_id,
        userId: row.user_id,
        tenantId,
        parentId: row.id,
        familyExpiresAt: row.family_expires_at,
        client,
      });
      return {
        ok: true,
        session: { refreshToken, sessionId: row.family_id, userId: row.user_id, tenantId, familyExpiresAt: row.family_expires_at },
      } as const;
    });
  }

  /** Resolves the session a raw refresh token belongs to, without consuming it. */
  async peek(rawToken: string): Promise<{ userId: string; sessionId: string } | null> {
    if (!OPAQUE_TOKEN_PATTERN.test(rawToken)) return null;
    const resolved = await this.db.anonymous((tx) =>
      tx.maybeOne<{ token_id: string; user_id: string }>('SELECT * FROM auth_resolve_refresh_token($1)', [hashOpaqueToken(rawToken)]),
    );
    if (!resolved) return null;
    return this.db.withContext({ userId: resolved.user_id }, async (tx) => {
      const row = await tx.maybeOne<{ family_id: string }>('SELECT family_id FROM refresh_tokens WHERE id = $1', [resolved.token_id]);
      return row ? { userId: resolved.user_id, sessionId: row.family_id } : null;
    });
  }

  async revokeFamilyTx(tx: Tx, familyId: string, reason: string): Promise<number> {
    return tx.exec(
      'UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = $2 WHERE family_id = $1 AND revoked_at IS NULL',
      [familyId, reason],
    );
  }

  async revokeAllForUserTx(tx: Tx, reason: string): Promise<number> {
    // RLS confines this to app.user_id's own tokens.
    return tx.exec('UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = $1 WHERE revoked_at IS NULL', [reason]);
  }

  private async insertToken(
    tx: Tx,
    p: { familyId: string; userId: string; tenantId: string | null; parentId: string | null; familyExpiresAt: Date; client: ClientMeta },
  ): Promise<string> {
    const token = generateOpaqueToken();
    const idle = new Date(Date.now() + this.config.get('REFRESH_TOKEN_IDLE_DAYS') * DAY_MS);
    const expiresAt = idle < p.familyExpiresAt ? idle : p.familyExpiresAt;
    await tx.exec(
      `INSERT INTO refresh_tokens (family_id, user_id, tenant_id, parent_id, token_hash, expires_at, family_expires_at, created_ip, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [p.familyId, p.userId, p.tenantId, p.parentId, token.hash, expiresAt, p.familyExpiresAt, p.client.ip, p.client.userAgent],
    );
    return token.raw;
  }
}
