import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { generateOpaqueToken, hashOpaqueToken } from '../../common/crypto';
import { AppError, Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { AppConfigService } from '../../config/app-config.service';
import { DatabaseService, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { Mailer, MailMessage } from '../mail/mailer';
import { MailTemplates } from '../mail/templates';
import { InvitationsService } from '../rbac/invitations.service';
import { TenancyService } from '../tenancy/tenancy.service';
import type { LoginDto, RegisterDto, ResetPasswordDto } from './auth.dto';
import { PasswordService } from './password.service';
import { IssuedSession, SessionService } from './session.service';
import { TokenService } from './token.service';

const EMAIL_VERIFICATION_TTL_MS = 24 * 3_600_000;
const PASSWORD_RESET_TTL_MS = 30 * 60_000;
const MAX_FAILED_LOGINS = 10;
const LOCKOUT_MINUTES = 15;

export interface TokenResponse {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

/** Result for the controller: body to return + session to put in the cookie. */
export interface AuthResult {
  body: TokenResponse;
  session: IssuedSession;
}

export interface MeResponse {
  user: { id: string; email: string; displayName: string; emailVerified: boolean };
  tenant: { id: string; name: string; slug: string } | null;
  role: { key: string; name: string } | null;
  permissions: string[];
  memberships: { tenantId: string; tenantName: string; tenantSlug: string; role: { key: string; name: string } }[];
}

/** Identical response whether or not the account exists (anti-enumeration). */
export const GENERIC_EMAIL_RESPONSE = {
  message: 'If an account exists for that address, we have sent an email with further instructions.',
};

interface LoginLookupRow {
  user_id: string;
  password_hash: string;
  status: string;
  email_verified: boolean;
  locked_until: Date | null;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly sessions: SessionService,
    private readonly tenancy: TenancyService,
    private readonly invitations: InvitationsService,
    private readonly audit: AuditService,
    private readonly mailer: Mailer,
    private readonly config: AppConfigService,
  ) {}

  // ------------------------------------------------------------ register ---
  /**
   * Self-service sign-up creates the user AND their first workspace (as owner)
   * atomically, then emails a verification link. If the email is already
   * registered we return the same response and email the existing owner
   * instead, so the endpoint cannot be used to discover accounts.
   */
  async register(dto: RegisterDto, client: ClientMeta): Promise<{ status: number; body: { message: string } }> {
    const policyError = this.passwords.checkPolicy(dto.password, dto);
    if (policyError) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', policyError);

    // Hash first on every path so timing does not depend on account existence.
    const passwordHash = await this.passwords.hash(dto.password);

    if (dto.invitationToken) return this.registerViaInvitation(dto, dto.invitationToken, passwordHash, client);

    const verification = generateOpaqueToken();
    const userId = await this.db.anonymous(async (tx) => {
      const row = await tx.one<{ id: string | null }>('SELECT auth_register_user($1, $2, $3, false) AS id', [
        dto.email, dto.displayName, passwordHash,
      ]);
      if (!row.id) return null;
      await tx.setContext({ userId: row.id });
      const tenantId = await this.tenancy.createTenantTx(tx, dto.organizationName!);
      await this.insertVerificationTokenTx(tx, row.id, verification.hash);
      await tx.setContext({ userId: row.id, tenantId });
      await this.audit.record(tx, { action: 'auth.registered', tenantId, actorUserId: row.id, targetType: 'user', targetId: row.id, client });
      return row.id;
    });

    await this.sendMail(
      userId
        ? MailTemplates.verifyEmail(dto.email, dto.displayName, this.webUrl, verification.raw)
        : MailTemplates.accountExists(dto.email, this.webUrl),
    );
    return { status: HttpStatus.ACCEPTED, body: { message: 'Check your email to verify your account.' } };
  }

  /**
   * Joining via invitation: the invitation token was delivered to this email
   * address, which proves mailbox control, so the account starts verified and
   * no personal workspace is created.
   */
  private async registerViaInvitation(
    dto: RegisterDto, rawToken: string, passwordHash: string, client: ClientMeta,
  ): Promise<{ status: number; body: { message: string } }> {
    const inv = await this.invitations.resolveOpen(rawToken);
    if (!inv || inv.email.toLowerCase() !== dto.email) {
      throw Errors.invalidToken('This invitation is invalid, expired, or for a different email address');
    }
    await this.db.anonymous(async (tx) => {
      const row = await tx.one<{ id: string | null }>('SELECT auth_register_user($1, $2, $3, true) AS id', [
        dto.email, dto.displayName, passwordHash,
      ]);
      // The inviter already knows this address exists, so a specific error is not an enumeration leak.
      if (!row.id) throw Errors.conflict('An account with this email already exists. Sign in to accept the invitation.');
      await tx.setContext({ userId: row.id, tenantId: inv.tenant_id });
      await this.invitations.acceptTx(tx, inv, row.id, client);
      await this.audit.record(tx, {
        action: 'auth.registered', tenantId: inv.tenant_id, actorUserId: row.id, targetType: 'user', targetId: row.id,
        metadata: { via: 'invitation' }, client,
      });
    });
    return { status: HttpStatus.CREATED, body: { message: 'Account created. You can now sign in.' } };
  }

  // --------------------------------------------------------------- login ---
  async login(dto: LoginDto, client: ClientMeta): Promise<AuthResult> {
    const row = await this.db.anonymous((tx) =>
      tx.maybeOne<LoginLookupRow>('SELECT * FROM auth_lookup_login($1)', [dto.email]),
    );
    if (!row) {
      await this.passwords.verifyAgainstDummy(dto.password);
      throw Errors.invalidCredentials();
    }

    // Verify even while locked so lock state is not observable through timing.
    const locked = row.locked_until !== null && row.locked_until > new Date();
    const valid = await this.passwords.verify(row.password_hash, dto.password);
    if (!valid || locked) {
      await this.recordFailedLogin(row.user_id, locked, client);
      throw Errors.invalidCredentials();
    }
    // Past this point the caller has proven knowledge of the password, so
    // specific account-state errors no longer leak anything to an attacker.
    if (row.status !== 'active') throw new AppError(HttpStatus.FORBIDDEN, 'ACCOUNT_DISABLED', 'This account has been disabled');
    if (!row.email_verified) {
      throw new AppError(HttpStatus.FORBIDDEN, 'EMAIL_NOT_VERIFIED', 'Verify your email address before signing in');
    }

    const rehash = this.passwords.needsRehash(row.password_hash) ? await this.passwords.hash(dto.password) : null;

    const session = await this.db.withContext({ userId: row.user_id }, async (tx) => {
      await tx.exec('UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [row.user_id]);
      // Write-only: the app role may set password_hash but never read it, so
      // this must not reference the existing value (e.g. COALESCE(..., password_hash)).
      if (rehash) await tx.exec('UPDATE users SET password_hash = $2 WHERE id = $1', [row.user_id, rehash]);
      const tenantId = await this.tenancy.pickTenantTx(tx, row.user_id, dto.tenantId);
      const s = await this.sessions.create(tx, row.user_id, tenantId, client);
      await this.audit.record(tx, {
        action: 'auth.login', actorUserId: row.user_id, targetType: 'session', targetId: s.sessionId,
        metadata: rehash ? { passwordRehashed: true } : {}, client,
      });
      return s;
    });
    return this.toAuthResult(session);
  }

  private async recordFailedLogin(userId: string, alreadyLocked: boolean, client: ClientMeta): Promise<void> {
    await this.db.withContext({ userId }, async (tx) => {
      let lockedNow = false;
      if (!alreadyLocked) {
        const r = await tx.one<{ locked: boolean }>(
          `UPDATE users
              SET failed_login_count = CASE WHEN failed_login_count + 1 >= $2 THEN 0 ELSE failed_login_count + 1 END,
                  locked_until = CASE WHEN failed_login_count + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
            WHERE id = $1
        RETURNING locked_until IS NOT NULL AND locked_until > now() AS locked`,
          [userId, MAX_FAILED_LOGINS, LOCKOUT_MINUTES],
        );
        lockedNow = r.locked;
      }
      await this.audit.record(tx, {
        action: 'auth.login_failed', actorUserId: userId, targetType: 'user', targetId: userId,
        metadata: { locked: alreadyLocked || lockedNow }, client,
      });
    });
  }

  // ----------------------------------------------------- refresh / logout ---
  async refresh(rawToken: string | null, client: ClientMeta): Promise<AuthResult> {
    if (!rawToken) throw Errors.sessionExpired();
    const result = await this.sessions.rotate(rawToken, client);
    if (!result.ok) throw Errors.sessionExpired();

    // Membership may have changed since the session started; re-validate the
    // active tenant and fall back to another active membership if needed.
    const tenantId = await this.db.withContext({ userId: result.session.userId }, (tx) =>
      this.tenancy.pickTenantTx(tx, result.session.userId, result.session.tenantId),
    );
    return this.toAuthResult({ ...result.session, tenantId });
  }

  async logout(rawToken: string | null, client: ClientMeta): Promise<void> {
    if (!rawToken) return;
    const s = await this.sessions.peek(rawToken);
    if (!s) return;
    await this.db.withContext({ userId: s.userId }, async (tx) => {
      await this.sessions.revokeFamilyTx(tx, s.sessionId, 'logout');
      await this.audit.record(tx, { action: 'auth.logout', actorUserId: s.userId, targetType: 'session', targetId: s.sessionId, client });
    });
  }

  async logoutAll(auth: AuthContext, client: ClientMeta): Promise<void> {
    await this.db.withContext({ userId: auth.userId }, async (tx) => {
      const n = await this.sessions.revokeAllForUserTx(tx, 'logout_all');
      await this.audit.record(tx, { action: 'auth.logout_all', actorUserId: auth.userId, metadata: { revokedTokens: n }, client });
    });
  }

  async switchTenant(auth: AuthContext, tenantId: string, rawToken: string | null, client: ClientMeta): Promise<AuthResult> {
    if (!(await this.tenancy.isActiveMember(auth.userId, tenantId))) throw Errors.forbidden('You are not a member of that workspace');
    if (!rawToken) throw Errors.sessionExpired();
    // The cookie must belong to the same session as the access token, so a
    // stolen access token alone cannot be used to mint new refresh tokens.
    const owner = await this.sessions.peek(rawToken);
    if (!owner || owner.userId !== auth.userId || owner.sessionId !== auth.sessionId) throw Errors.sessionExpired();

    const result = await this.sessions.rotate(rawToken, client, tenantId);
    if (!result.ok) throw Errors.sessionExpired();
    await this.db.withContext({ userId: auth.userId, tenantId }, (tx) =>
      this.audit.record(tx, { action: 'auth.tenant_switched', tenantId, actorUserId: auth.userId, client }),
    );
    return this.toAuthResult(result.session);
  }

  // -------------------------------------------------- email verification ---
  async verifyEmail(rawToken: string, client: ClientMeta): Promise<{ message: string }> {
    const hash = hashOpaqueToken(rawToken);
    const userId = await this.db.anonymous(async (tx) =>
      (await tx.one<{ user_id: string | null }>('SELECT auth_resolve_email_verification_token($1) AS user_id', [hash])).user_id,
    );
    if (!userId) throw Errors.invalidToken();

    await this.db.withContext({ userId }, async (tx) => {
      const t = await tx.maybeOne<{ id: string; expires_at: Date; consumed_at: Date | null }>(
        'SELECT id, expires_at, consumed_at FROM email_verification_tokens WHERE token_hash = $1 FOR UPDATE',
        [hash],
      );
      if (!t || t.consumed_at || t.expires_at <= new Date()) throw Errors.invalidToken();
      await tx.exec('UPDATE email_verification_tokens SET consumed_at = now() WHERE id = $1', [t.id]);
      await tx.exec('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [userId]);
      await this.audit.record(tx, { action: 'auth.email_verified', actorUserId: userId, targetType: 'user', targetId: userId, client });
    });
    return { message: 'Email verified. You can now sign in.' };
  }

  async resendVerification(email: string): Promise<typeof GENERIC_EMAIL_RESPONSE> {
    const user = await this.lookupByEmail(email);
    if (user && user.status === 'active' && !user.email_verified) {
      const token = generateOpaqueToken();
      await this.db.withContext({ userId: user.user_id }, async (tx) => {
        // Only the newest link stays valid.
        await tx.exec('UPDATE email_verification_tokens SET consumed_at = now() WHERE consumed_at IS NULL');
        await this.insertVerificationTokenTx(tx, user.user_id, token.hash);
      });
      await this.sendMail(MailTemplates.verifyEmail(email, user.display_name, this.webUrl, token.raw));
    }
    return GENERIC_EMAIL_RESPONSE;
  }

  // ------------------------------------------------------ password reset ---
  async forgotPassword(email: string, client: ClientMeta): Promise<typeof GENERIC_EMAIL_RESPONSE> {
    const user = await this.lookupByEmail(email);
    if (user && user.status === 'active') {
      const token = generateOpaqueToken();
      await this.db.withContext({ userId: user.user_id }, async (tx) => {
        await tx.exec('UPDATE password_reset_tokens SET consumed_at = now() WHERE consumed_at IS NULL');
        await tx.exec(
          'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, requested_ip) VALUES ($1, $2, $3, $4)',
          [user.user_id, token.hash, new Date(Date.now() + PASSWORD_RESET_TTL_MS), client.ip],
        );
        await this.audit.record(tx, { action: 'auth.password_reset_requested', actorUserId: user.user_id, client });
      });
      await this.sendMail(MailTemplates.passwordReset(email, user.display_name, this.webUrl, token.raw));
    }
    return GENERIC_EMAIL_RESPONSE;
  }

  /**
   * Completing a reset: sets the new password, consumes every outstanding reset
   * token, revokes ALL sessions (an attacker who knew the old password is
   * signed out) and clears any lockout. Completing a reset also proves mailbox
   * control, so the email is marked verified.
   */
  async resetPassword(dto: ResetPasswordDto, client: ClientMeta): Promise<{ message: string }> {
    const hash = hashOpaqueToken(dto.token);
    const userId = await this.db.anonymous(async (tx) =>
      (await tx.one<{ user_id: string | null }>('SELECT auth_resolve_password_reset_token($1) AS user_id', [hash])).user_id,
    );
    if (!userId) throw Errors.invalidToken();

    const mail = await this.db.withContext({ userId }, async (tx) => {
      const t = await tx.maybeOne<{ id: string; expires_at: Date; consumed_at: Date | null }>(
        'SELECT id, expires_at, consumed_at FROM password_reset_tokens WHERE token_hash = $1 FOR UPDATE',
        [hash],
      );
      if (!t || t.consumed_at || t.expires_at <= new Date()) throw Errors.invalidToken();

      const user = await tx.one<{ email: string; display_name: string }>('SELECT email, display_name FROM users WHERE id = $1', [userId]);
      const policyError = this.passwords.checkPolicy(dto.password, { email: user.email, displayName: user.display_name });
      if (policyError) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', policyError);

      const newHash = await this.passwords.hash(dto.password);
      await tx.exec(
        `UPDATE users SET password_hash = $2, password_changed_at = now(), failed_login_count = 0, locked_until = NULL,
                email_verified_at = COALESCE(email_verified_at, now())
          WHERE id = $1`,
        [userId, newHash],
      );
      await tx.exec('UPDATE password_reset_tokens SET consumed_at = now() WHERE consumed_at IS NULL');
      const revoked = await this.sessions.revokeAllForUserTx(tx, 'password_reset');
      await this.audit.record(tx, {
        action: 'auth.password_reset', actorUserId: userId, targetType: 'user', targetId: userId,
        metadata: { revokedTokens: revoked }, client,
      });
      return MailTemplates.passwordChanged(user.email, user.display_name);
    });
    await this.sendMail(mail);
    return { message: 'Password updated. Please sign in with your new password.' };
  }

  // ------------------------------------------------------------------ me ---
  async me(auth: AuthContext): Promise<MeResponse> {
    const memberships = await this.tenancy.listForUser(auth.userId);
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const u = await tx.one<{ id: string; email: string; display_name: string; email_verified_at: Date | null }>(
        'SELECT id, email, display_name, email_verified_at FROM users WHERE id = $1',
        [auth.userId],
      );
      const t = auth.tenantId
        ? await tx.maybeOne<{ id: string; name: string; slug: string; role_name: string }>(
            'SELECT t.id, t.name, t.slug, (SELECT name FROM roles WHERE id = $2) AS role_name FROM tenants t WHERE t.id = $1',
            [auth.tenantId, auth.role?.id],
          )
        : null;
      return {
        user: { id: u.id, email: u.email, displayName: u.display_name, emailVerified: u.email_verified_at !== null },
        tenant: t ? { id: t.id, name: t.name, slug: t.slug } : null,
        role: auth.role && t ? { key: auth.role.key, name: t.role_name } : null,
        permissions: [...auth.permissions].sort(),
        memberships,
      };
    });
  }

  // ------------------------------------------------------------- helpers ---
  private get webUrl(): string {
    return this.config.get('APP_WEB_URL');
  }

  private async toAuthResult(session: IssuedSession): Promise<AuthResult> {
    const accessToken = await this.tokens.sign({ sub: session.userId, sid: session.sessionId, tid: session.tenantId });
    return { body: { accessToken, tokenType: 'Bearer', expiresIn: this.tokens.accessTtlSeconds }, session };
  }

  private lookupByEmail(email: string) {
    return this.db.anonymous((tx) =>
      tx.maybeOne<{ user_id: string; display_name: string; status: string; email_verified: boolean }>(
        'SELECT * FROM auth_lookup_user_by_email($1)',
        [email],
      ),
    );
  }

  private async insertVerificationTokenTx(tx: Tx, userId: string, hash: Buffer): Promise<void> {
    await tx.exec('INSERT INTO email_verification_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
      userId, hash, new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS),
    ]);
  }

  /** Mail failures are logged but never surface to the client (would leak account existence). */
  private async sendMail(message: MailMessage): Promise<void> {
    try {
      await this.mailer.send(message);
    } catch (e) {
      this.logger.error(`Failed to send "${message.subject}": ${(e as Error).message}`);
    }
  }
}
