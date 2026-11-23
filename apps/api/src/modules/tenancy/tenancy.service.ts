import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, PgError, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';

export interface TenantView {
  id: string;
  name: string;
  slug: string;
  status: string;
  createdAt: Date;
}

export interface MembershipView {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  role: { key: string; name: string };
}

/** "Bass & Treble Records!" -> "bass-treble-records". */
export function slugify(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return base || 'workspace';
}

const randomSuffix = (): string => randomBytes(4).readUInt32BE(0).toString(36).padStart(6, '0').slice(-6);

@Injectable()
export class TenancyService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Creates a tenant owned by the transaction's app.user_id (enforced inside
   * the SECURITY DEFINER function). Slugs get a random suffix; on the rare
   * collision we retry inside a savepoint so the outer transaction survives.
   */
  async createTenantTx(tx: Tx, name: string): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const slug = `${slugify(name)}-${randomSuffix()}`;
      try {
        return await tx.savepoint(async () =>
          (await tx.one<{ id: string }>('SELECT auth_create_tenant($1, $2) AS id', [name, slug])).id,
        );
      } catch (e) {
        if (!(PgError.isUniqueViolation(e) && PgError.constraint(e) === 'tenants_slug_key')) throw e;
      }
    }
    throw new Error('Could not allocate a unique tenant slug');
  }

  async create(userId: string, name: string, client: ClientMeta): Promise<TenantView> {
    return this.db.withContext({ userId }, async (tx) => {
      const id = await this.createTenantTx(tx, name);
      await tx.setContext({ userId, tenantId: id });
      await this.audit.record(tx, { action: 'tenant.created', tenantId: id, actorUserId: userId, targetType: 'tenant', targetId: id, client });
      return this.getTx(tx, id);
    });
  }

  listForUser(userId: string): Promise<MembershipView[]> {
    return this.db.withContext({ userId }, async (tx) => {
      const rows = await tx.many<{ tenant_id: string; name: string; slug: string; role_key: string; role_name: string }>(
        `SELECT t.id AS tenant_id, t.name, t.slug, r.key AS role_key, r.name AS role_name
           FROM memberships m
           JOIN tenants t ON t.id = m.tenant_id
           JOIN roles r ON r.id = m.role_id
          WHERE m.user_id = $1 AND m.status = 'active' AND t.status = 'active'
          ORDER BY t.name`,
        [userId],
      );
      return rows.map((r) => ({ tenantId: r.tenant_id, tenantName: r.name, tenantSlug: r.slug, role: { key: r.role_key, name: r.role_name } }));
    });
  }

  /** Active, non-suspended membership check used before switching tenant. */
  async isActiveMember(userId: string, tenantId: string): Promise<boolean> {
    return this.db.withContext({ userId, tenantId }, async (tx) =>
      Boolean(
        await tx.maybeOne(
          `SELECT 1 FROM memberships m JOIN tenants t ON t.id = m.tenant_id
            WHERE m.user_id = $1 AND m.tenant_id = $2 AND m.status = 'active' AND t.status = 'active'`,
          [userId, tenantId],
        ),
      ),
    );
  }

  /** Preferred tenant if the user is an active member of it, else their oldest active membership. */
  async pickTenantTx(tx: Tx, userId: string, preferred?: string | null): Promise<string | null> {
    const row = await tx.maybeOne<{ tenant_id: string }>(
      `SELECT m.tenant_id FROM memberships m JOIN tenants t ON t.id = m.tenant_id
        WHERE m.user_id = $1 AND m.status = 'active' AND t.status = 'active'
        ORDER BY (m.tenant_id = $2::uuid) DESC NULLS LAST, m.created_at ASC
        LIMIT 1`,
      [userId, preferred ?? null],
    );
    return row?.tenant_id ?? null;
  }

  getCurrent(auth: AuthContext): Promise<TenantView> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) => this.getTx(tx, auth.tenantId!));
  }

  updateCurrent(auth: AuthContext, name: string, client: ClientMeta): Promise<TenantView> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      await tx.exec('UPDATE tenants SET name = $2 WHERE id = $1', [auth.tenantId, name]);
      await this.audit.record(tx, {
        action: 'tenant.updated', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'tenant',
        targetId: auth.tenantId!, metadata: { name }, client,
      });
      return this.getTx(tx, auth.tenantId!);
    });
  }

  private async getTx(tx: Tx, id: string): Promise<TenantView> {
    const row = await tx.maybeOne<{ id: string; name: string; slug: string; status: string; created_at: Date }>(
      'SELECT id, name, slug, status, created_at FROM tenants WHERE id = $1',
      [id],
    );
    if (!row) throw Errors.notFound('Workspace');
    return { id: row.id, name: row.name, slug: row.slug, status: row.status, createdAt: row.created_at };
  }
}
