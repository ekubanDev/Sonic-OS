import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';
import type { Permission } from '../modules/rbac/permissions';

/**
 * Server-side view of the caller, rebuilt from the database on every request
 * (not trusted from token claims), so role changes and revocations apply
 * immediately rather than after the access token expires.
 */
export interface AuthContext {
  userId: string;
  sessionId: string;
  /** Active tenant; null if the user has no active membership in the token's tenant. */
  tenantId: string | null;
  membershipId: string | null;
  role: { id: string; key: string; rank: number } | null;
  permissions: ReadonlySet<Permission>;
}

export interface ClientMeta {
  ip: string | null;
  userAgent: string | null;
}

export type AuthedRequest = Request & { auth?: AuthContext; id?: string };

export const IS_PUBLIC = 'sonic:isPublic';
/** Opt a route out of the global authentication guard. */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);

export const Auth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthContext => {
  const auth = ctx.switchToHttp().getRequest<AuthedRequest>().auth;
  if (!auth) throw new Error('@Auth() used on a route without authentication');
  return auth;
});

export function clientMetaFrom(req: Request): ClientMeta {
  const ua = req.headers['user-agent'];
  return {
    // req.ip honours the configured `trust proxy` setting (see bootstrap).
    ip: req.ip ?? null,
    userAgent: typeof ua === 'string' ? ua.slice(0, 512) : null,
  };
}

export const ClientInfo = createParamDecorator((_: unknown, ctx: ExecutionContext): ClientMeta =>
  clientMetaFrom(ctx.switchToHttp().getRequest<Request>()),
);
