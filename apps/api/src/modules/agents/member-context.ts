import type { AuthContext } from '../../common/request-context';
import type { Tx } from '../../database/database.service';
import { isPermission, Permission } from '../rbac/permissions';

/**
 * Loads a user's CURRENT authorisation in a tenant (active membership in an
 * active tenant), without a session. Used by the worker so agents act with
 * the initiating user's present rights: if the user is removed, suspended or
 * loses a permission mid-run, the agent loses it too.
 */
export async function loadMemberContext(tx: Tx, userId: string, tenantId: string): Promise<AuthContext | null> {
  const row = await tx.maybeOne<{ membership_id: string; role_id: string; role_key: string; role_rank: number; permissions: string[] }>(
    `SELECT m.id AS membership_id, r.id AS role_id, r.key AS role_key, r.rank AS role_rank,
            COALESCE((SELECT array_agg(rp.permission_key) FROM role_permissions rp WHERE rp.role_id = r.id), '{}') AS permissions
       FROM memberships m
       JOIN roles r ON r.id = m.role_id
       JOIN tenants t ON t.id = m.tenant_id
       JOIN users u ON u.id = m.user_id
      WHERE m.user_id = $1 AND m.tenant_id = $2 AND m.status = 'active' AND t.status = 'active' AND u.status = 'active'`,
    [userId, tenantId],
  );
  if (!row) return null;
  return {
    userId,
    sessionId: '00000000-0000-0000-0000-000000000000', // no interactive session: worker context
    tenantId,
    membershipId: row.membership_id,
    role: { id: row.role_id, key: row.role_key, rank: row.role_rank },
    permissions: new Set<Permission>(row.permissions.filter(isPermission)),
  };
}
