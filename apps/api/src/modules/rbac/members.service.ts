import { Injectable } from '@nestjs/common';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, PgError, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import type { UpdateMemberDto } from './rbac.dto';
import { canAssignRole, canManageMember } from './role-hierarchy';

export interface MemberView {
  membershipId: string;
  userId: string;
  email: string;
  displayName: string;
  status: string;
  role: { id: string; key: string; name: string; rank: number };
  joinedAt: Date;
}

interface MemberRow {
  membership_id: string; user_id: string; email: string; display_name: string; status: string;
  role_id: string; role_key: string; role_name: string; role_rank: number; created_at: Date;
}

const MEMBER_SELECT = `
  SELECT m.id AS membership_id, u.id AS user_id, u.email, u.display_name, m.status,
         r.id AS role_id, r.key AS role_key, r.name AS role_name, r.rank AS role_rank, m.created_at
    FROM memberships m
    JOIN users u ON u.id = m.user_id
    JOIN roles r ON r.id = m.role_id
   WHERE m.tenant_id = app_current_tenant_id()`;

const toView = (r: MemberRow): MemberView => ({
  membershipId: r.membership_id, userId: r.user_id, email: r.email, displayName: r.display_name, status: r.status,
  role: { id: r.role_id, key: r.role_key, name: r.role_name, rank: r.role_rank }, joinedAt: r.created_at,
});

@Injectable()
export class MembersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  list(auth: AuthContext): Promise<MemberView[]> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) =>
      (await tx.many<MemberRow>(`${MEMBER_SELECT} ORDER BY r.rank DESC, u.display_name`)).map(toView),
    );
  }

  update(auth: AuthContext, membershipId: string, dto: UpdateMemberDto, client: ClientMeta): Promise<MemberView> {
    if (!dto.roleId && !dto.status) throw Errors.badRequest('Nothing to update');
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const target = await this.loadForManagement(tx, auth, membershipId);

      if (dto.roleId) {
        const role = await tx.maybeOne<{ id: string; key: string; rank: number }>('SELECT id, key, rank FROM roles WHERE id = $1', [dto.roleId]);
        if (!role) throw Errors.notFound('Role');
        if (!canAssignRole(auth, role)) throw Errors.forbidden('You cannot assign a role equal to or above your own');
      }

      await this.guardOwnerInvariant(() =>
        tx.exec('UPDATE memberships SET role_id = COALESCE($2, role_id), status = COALESCE($3, status) WHERE id = $1', [
          membershipId, dto.roleId ?? null, dto.status ?? null,
        ]),
      );
      await this.audit.record(tx, {
        action: 'member.updated', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'membership', targetId: membershipId,
        metadata: { userId: target.user_id, fromRole: target.role_key, toRoleId: dto.roleId, status: dto.status }, client,
      });
      return toView((await tx.one<MemberRow>(`${MEMBER_SELECT} AND m.id = $1`, [membershipId])));
    });
  }

  remove(auth: AuthContext, membershipId: string, client: ClientMeta): Promise<void> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const target = await this.loadForManagement(tx, auth, membershipId);
      await this.guardOwnerInvariant(() => tx.exec('DELETE FROM memberships WHERE id = $1', [membershipId]));
      await this.audit.record(tx, {
        action: 'member.removed', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'membership', targetId: membershipId,
        metadata: { userId: target.user_id, role: target.role_key }, client,
      });
    });
  }

  /** Loads the target (404 if not in this tenant, courtesy of RLS) and applies hierarchy rules (403). */
  private async loadForManagement(tx: Tx, auth: AuthContext, membershipId: string): Promise<MemberRow> {
    const target = await tx.maybeOne<MemberRow>(`${MEMBER_SELECT} AND m.id = $1 FOR UPDATE OF m`, [membershipId]);
    if (!target) throw Errors.notFound('Member');
    if (target.membership_id === auth.membershipId) throw Errors.forbidden('You cannot change your own membership');
    if (!canManageMember(auth, { membershipId: target.membership_id, role: { key: target.role_key, rank: target.role_rank } })) {
      throw Errors.forbidden('You cannot manage members with a role equal to or above your own');
    }
    return target;
  }

  /** Translates the DB last-owner trigger into a clean 409. */
  private async guardOwnerInvariant(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (PgError.isCheckViolation(e) && PgError.constraint(e) === 'tenant_requires_owner') {
        throw Errors.conflict('A workspace must keep at least one active owner');
      }
      throw e;
    }
  }
}
