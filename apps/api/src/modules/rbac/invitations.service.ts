import { Injectable, Logger } from '@nestjs/common';
import { generateOpaqueToken, hashOpaqueToken, OPAQUE_TOKEN_PATTERN } from '../../common/crypto';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { AppConfigService } from '../../config/app-config.service';
import { DatabaseService, PgError, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { Mailer } from '../mail/mailer';
import { MailTemplates } from '../mail/templates';
import { canAssignRole } from './role-hierarchy';

const INVITATION_TTL_MS = 7 * 86_400_000;

export interface ResolvedInvitation {
  invitation_id: string;
  tenant_id: string;
  tenant_name: string;
  email: string;
  role_id: string;
  role_name: string;
  expires_at: Date;
  accepted_at: Date | null;
  revoked_at: Date | null;
}

export interface InvitationView {
  id: string;
  email: string;
  role: { id: string; key: string; name: string };
  invitedBy: string | null;
  expiresAt: Date;
  createdAt: Date;
}

@Injectable()
export class InvitationsService {
  private readonly logger = new Logger(InvitationsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly mailer: Mailer,
    private readonly config: AppConfigService,
  ) {}

  /** Returns an open, unexpired invitation for the token, or null. */
  async resolveOpen(rawToken: string): Promise<ResolvedInvitation | null> {
    if (!OPAQUE_TOKEN_PATTERN.test(rawToken)) return null;
    const inv = await this.db.anonymous((tx) =>
      tx.maybeOne<ResolvedInvitation>('SELECT * FROM auth_resolve_invitation($1)', [hashOpaqueToken(rawToken)]),
    );
    if (!inv || inv.accepted_at || inv.revoked_at || inv.expires_at <= new Date()) return null;
    return inv;
  }

  /** Public preview for the accept page. Reveals only what the email itself already said. */
  async preview(rawToken: string): Promise<{ tenantName: string; roleName: string; email: string }> {
    const inv = await this.resolveOpen(rawToken);
    if (!inv) throw Errors.invalidToken('This invitation is invalid or has expired');
    return { tenantName: inv.tenant_name, roleName: inv.role_name, email: inv.email };
  }

  /**
   * Converts an invitation into a membership. Caller's tx must have
   * app.user_id = userId and app.tenant_id = inv.tenant_id. Locks the
   * invitation row so it can be accepted exactly once.
   */
  async acceptTx(tx: Tx, inv: ResolvedInvitation, userId: string, client: ClientMeta): Promise<void> {
    const locked = await tx.maybeOne<{ accepted_at: Date | null; revoked_at: Date | null; expires_at: Date }>(
      'SELECT accepted_at, revoked_at, expires_at FROM invitations WHERE id = $1 FOR UPDATE',
      [inv.invitation_id],
    );
    if (!locked || locked.accepted_at || locked.revoked_at || locked.expires_at <= new Date()) {
      throw Errors.invalidToken('This invitation is invalid or has expired');
    }
    try {
      await tx.savepoint(() =>
        tx.exec('INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1, $2, $3)', [inv.tenant_id, userId, inv.role_id]),
      );
    } catch (e) {
      if (!PgError.isUniqueViolation(e)) throw e;
      throw Errors.conflict('You are already a member of this workspace');
    }
    await tx.exec('UPDATE invitations SET accepted_at = now(), accepted_by = $2 WHERE id = $1', [inv.invitation_id, userId]);
    await this.audit.record(tx, {
      action: 'invitation.accepted', tenantId: inv.tenant_id, actorUserId: userId,
      targetType: 'invitation', targetId: inv.invitation_id, client,
    });
  }

  /** Authenticated acceptance by an existing user whose email matches the invitation. */
  async accept(auth: AuthContext, rawToken: string, client: ClientMeta): Promise<{ tenantId: string }> {
    const inv = await this.resolveOpen(rawToken);
    if (!inv) throw Errors.invalidToken('This invitation is invalid or has expired');
    return this.db.withContext({ userId: auth.userId, tenantId: inv.tenant_id }, async (tx) => {
      const me = await tx.one<{ email: string }>('SELECT email FROM users WHERE id = $1', [auth.userId]);
      // Invitations are bearer tokens sent to one mailbox; binding them to the
      // invited email stops a forwarded/leaked link being used by someone else.
      if (me.email.toLowerCase() !== inv.email.toLowerCase()) {
        throw Errors.forbidden('This invitation was sent to a different email address');
      }
      await this.acceptTx(tx, inv, auth.userId, client);
      return { tenantId: inv.tenant_id };
    });
  }

  async list(auth: AuthContext): Promise<InvitationView[]> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const rows = await tx.many<{
        id: string; email: string; role_id: string; role_key: string; role_name: string;
        invited_by_name: string | null; expires_at: Date; created_at: Date;
      }>(
        `SELECT i.id, i.email, r.id AS role_id, r.key AS role_key, r.name AS role_name,
                u.display_name AS invited_by_name, i.expires_at, i.created_at
           FROM invitations i
           JOIN roles r ON r.id = i.role_id
           LEFT JOIN users u ON u.id = i.invited_by
          WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
          ORDER BY i.created_at DESC`,
      );
      return rows.map((r) => ({
        id: r.id, email: r.email, role: { id: r.role_id, key: r.role_key, name: r.role_name },
        invitedBy: r.invited_by_name, expiresAt: r.expires_at, createdAt: r.created_at,
      }));
    });
  }

  async create(auth: AuthContext, email: string, roleId: string, client: ClientMeta): Promise<InvitationView> {
    const token = generateOpaqueToken();
    const { view, mail } = await this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      // RLS: only system roles and this tenant's custom roles are visible.
      const role = await tx.maybeOne<{ id: string; key: string; name: string; rank: number }>(
        'SELECT id, key, name, rank FROM roles WHERE id = $1',
        [roleId],
      );
      if (!role) throw Errors.notFound('Role');
      if (!canAssignRole(auth, role)) throw Errors.forbidden('You cannot invite people with a role equal to or above your own');

      const existing = await tx.maybeOne(
        'SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = $1 AND u.email = $2',
        [auth.tenantId, email],
      );
      if (existing) throw Errors.conflict('This person is already a member of the workspace');

      // Re-inviting replaces any outstanding invitation for the same address.
      await tx.exec(
        'UPDATE invitations SET revoked_at = now() WHERE email = $1 AND accepted_at IS NULL AND revoked_at IS NULL',
        [email],
      );
      const inv = await tx.one<{ id: string; expires_at: Date; created_at: Date }>(
        `INSERT INTO invitations (tenant_id, email, role_id, token_hash, invited_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, expires_at, created_at`,
        [auth.tenantId, email, role.id, token.hash, auth.userId, new Date(Date.now() + INVITATION_TTL_MS)],
      );
      const ctx = await tx.one<{ inviter: string; tenant: string }>(
        'SELECT (SELECT display_name FROM users WHERE id = $1) AS inviter, (SELECT name FROM tenants WHERE id = $2) AS tenant',
        [auth.userId, auth.tenantId],
      );
      await this.audit.record(tx, {
        action: 'invitation.created', tenantId: auth.tenantId, actorUserId: auth.userId,
        targetType: 'invitation', targetId: inv.id, metadata: { email, role: role.key }, client,
      });
      return {
        view: {
          id: inv.id, email, role: { id: role.id, key: role.key, name: role.name },
          invitedBy: ctx.inviter, expiresAt: inv.expires_at, createdAt: inv.created_at,
        },
        mail: MailTemplates.invitation(email, ctx.inviter, ctx.tenant, role.name, this.config.get('APP_WEB_URL'), token.raw),
      };
    });
    await this.mailer.send(mail).catch((e: Error) => this.logger.error(`invitation mail failed: ${e.message}`));
    return view;
  }

  async revoke(auth: AuthContext, id: string, client: ClientMeta): Promise<void> {
    await this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const n = await tx.exec(
        'UPDATE invitations SET revoked_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL',
        [id],
      );
      if (n === 0) throw Errors.notFound('Invitation');
      await this.audit.record(tx, {
        action: 'invitation.revoked', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'invitation', targetId: id, client,
      });
    });
  }
}
