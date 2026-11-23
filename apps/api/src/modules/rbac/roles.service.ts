import { Injectable } from '@nestjs/common';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, PgError, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { isPermission, Permission } from './permissions';
import type { CreateRoleDto, UpdateRoleDto } from './rbac.dto';
import { canDefineRole } from './role-hierarchy';

export interface RoleView {
  id: string;
  key: string;
  name: string;
  description: string;
  rank: number;
  isSystem: boolean;
  permissions: Permission[];
  memberCount: number;
}

interface RoleRow {
  id: string; key: string; name: string; description: string; rank: number; is_system: boolean;
  permissions: string[]; member_count: number;
}

// RLS limits rows to system roles + this tenant's custom roles; member counts
// are likewise scoped to the active tenant.
const ROLE_SELECT = `
  SELECT r.id, r.key, r.name, r.description, r.rank, r.is_system,
         COALESCE((SELECT array_agg(rp.permission_key ORDER BY rp.permission_key) FROM role_permissions rp WHERE rp.role_id = r.id), '{}') AS permissions,
         (SELECT count(*)::int FROM memberships m WHERE m.role_id = r.id AND m.tenant_id = app_current_tenant_id()) AS member_count
    FROM roles r`;

const toView = (r: RoleRow): RoleView => ({
  id: r.id, key: r.key, name: r.name, description: r.description, rank: r.rank, isSystem: r.is_system,
  permissions: r.permissions.filter(isPermission), memberCount: r.member_count,
});

@Injectable()
export class RolesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  listPermissions(auth: AuthContext): Promise<{ key: Permission; description: string }[]> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) =>
      tx.many<{ key: Permission; description: string }>('SELECT key, description FROM permissions ORDER BY key'),
    );
  }

  list(auth: AuthContext): Promise<RoleView[]> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) =>
      (await tx.many<RoleRow>(`${ROLE_SELECT} ORDER BY r.rank DESC, r.name`)).map(toView),
    );
  }

  create(auth: AuthContext, dto: CreateRoleDto, client: ClientMeta): Promise<RoleView> {
    if (!canDefineRole(auth, dto.rank, dto.permissions)) {
      throw Errors.forbidden('Custom roles must rank below yours and may only include permissions you hold');
    }
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      let id: string;
      try {
        id = await tx.savepoint(async () =>
          (await tx.one<{ id: string }>(
            'INSERT INTO roles (tenant_id, key, name, description, rank) VALUES ($1, $2, $3, $4, $5) RETURNING id',
            [auth.tenantId, dto.key, dto.name, dto.description ?? '', dto.rank],
          )).id,
        );
      } catch (e) {
        if (PgError.isUniqueViolation(e)) throw Errors.conflict(`A role with key "${dto.key}" already exists`);
        throw e;
      }
      await this.setPermissions(tx, id, dto.permissions);
      await this.audit.record(tx, {
        action: 'role.created', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'role', targetId: id,
        metadata: { key: dto.key, rank: dto.rank, permissions: dto.permissions }, client,
      });
      return toView(await tx.one<RoleRow>(`${ROLE_SELECT} WHERE r.id = $1`, [id]));
    });
  }

  update(auth: AuthContext, id: string, dto: UpdateRoleDto, client: ClientMeta): Promise<RoleView> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const current = await this.loadCustom(tx, auth, id);
      const nextRank = dto.rank ?? current.rank;
      const nextPerms = dto.permissions ?? current.permissions;
      if (!canDefineRole(auth, nextRank, nextPerms)) {
        throw Errors.forbidden('Custom roles must rank below yours and may only include permissions you hold');
      }
      await tx.exec(
        'UPDATE roles SET name = COALESCE($2, name), description = COALESCE($3, description), rank = COALESCE($4, rank) WHERE id = $1',
        [id, dto.name ?? null, dto.description ?? null, dto.rank ?? null],
      );
      if (dto.permissions) await this.setPermissions(tx, id, dto.permissions);
      await this.audit.record(tx, {
        action: 'role.updated', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'role', targetId: id,
        metadata: { before: { rank: current.rank, permissions: current.permissions }, after: { rank: nextRank, permissions: nextPerms } },
        client,
      });
      return toView(await tx.one<RoleRow>(`${ROLE_SELECT} WHERE r.id = $1`, [id]));
    });
  }

  remove(auth: AuthContext, id: string, client: ClientMeta): Promise<void> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const current = await this.loadCustom(tx, auth, id);
      if (current.memberCount > 0) throw Errors.conflict('Reassign members before deleting this role');
      try {
        await tx.savepoint(() => tx.exec('DELETE FROM roles WHERE id = $1', [id]));
      } catch (e) {
        if (PgError.isForeignKeyViolation(e)) throw Errors.conflict('Reassign members before deleting this role');
        throw e;
      }
      await this.audit.record(tx, {
        action: 'role.deleted', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'role', targetId: id,
        metadata: { key: current.key }, client,
      });
    });
  }

  /** Loads a role for mutation: must be a custom role of this tenant that the actor outranks. */
  private async loadCustom(tx: Tx, auth: AuthContext, id: string): Promise<RoleView> {
    // Read first, without a lock: SELECT ... FOR UPDATE is also filtered by the
    // UPDATE RLS policy, which hides system roles and would turn the intended
    // 403 into a misleading 404.
    const row = await tx.maybeOne<RoleRow>(`${ROLE_SELECT} WHERE r.id = $1`, [id]);
    if (!row) throw Errors.notFound('Role');
    const role = toView(row);
    if (role.isSystem) throw Errors.forbidden('System roles cannot be modified');
    await tx.exec('SELECT 1 FROM roles WHERE id = $1 FOR UPDATE', [id]);
    if (!canDefineRole(auth, role.rank, role.permissions)) throw Errors.forbidden('You cannot modify a role at or above your own');
    return role;
  }

  private async setPermissions(tx: Tx, roleId: string, permissions: Permission[]): Promise<void> {
    await tx.exec('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
    if (permissions.length > 0) {
      await tx.exec('INSERT INTO role_permissions (role_id, permission_key) SELECT $1, unnest($2::text[])', [roleId, permissions]);
    }
  }
}
