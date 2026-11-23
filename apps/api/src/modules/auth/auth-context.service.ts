import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../../common/request-context';
import { DatabaseService } from '../../database/database.service';
import { isPermission, Permission } from '../rbac/permissions';
import type { AccessClaims } from './token.service';

interface ContextRow {
  user_status: string;
  session_active: boolean;
  membership_id: string | null;
  role_id: string | null;
  role_key: string | null;
  role_rank: number | null;
  permissions: string[];
}

/**
 * Rebuilds the caller's authorisation context from the database in a single
 * query. Rejects (returns null) when the user is disabled or the session
 * family has been revoked/expired — this is what makes logout, password
 * reset and reuse-detection take effect before the access token's `exp`.
 *
 * If the token names a tenant where the user no longer has an active
 * membership (removed/suspended, tenant suspended), the context is returned
 * with tenantId = null and no permissions: authenticated, but unable to touch
 * any tenant resource.
 */
@Injectable()
export class AuthContextService {
  constructor(private readonly db: DatabaseService) {}

  async load(claims: AccessClaims): Promise<AuthContext | null> {
    const row = await this.db.withContext({ userId: claims.sub, tenantId: claims.tid }, (tx) =>
      tx.maybeOne<ContextRow>(
        `SELECT u.status AS user_status,
                EXISTS (SELECT 1 FROM refresh_tokens rt
                         WHERE rt.family_id = $2 AND rt.revoked_at IS NULL AND rt.family_expires_at > now()) AS session_active,
                m.id AS membership_id, r.id AS role_id, r.key AS role_key, r.rank AS role_rank,
                COALESCE((SELECT array_agg(rp.permission_key) FROM role_permissions rp WHERE rp.role_id = r.id), '{}') AS permissions
           FROM users u
           LEFT JOIN memberships m
                  ON m.user_id = u.id AND m.tenant_id = $3 AND m.status = 'active'
                 AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = m.tenant_id AND t.status = 'active')
           LEFT JOIN roles r ON r.id = m.role_id
          WHERE u.id = $1`,
        [claims.sub, claims.sid, claims.tid],
      ),
    );
    if (!row || row.user_status !== 'active' || !row.session_active) return null;

    const hasTenant = Boolean(row.membership_id && row.role_id);
    return {
      userId: claims.sub,
      sessionId: claims.sid,
      tenantId: hasTenant ? claims.tid : null,
      membershipId: row.membership_id,
      role: hasTenant ? { id: row.role_id!, key: row.role_key!, rank: row.role_rank! } : null,
      permissions: new Set<Permission>(hasTenant ? row.permissions.filter(isPermission) : []),
    };
  }
}
