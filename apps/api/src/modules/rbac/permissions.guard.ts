import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Errors } from '../../common/errors';
import { AuthedRequest } from '../../common/request-context';
import { Permission, REQUIRED_PERMISSIONS } from './permissions';

/**
 * Global guard, runs after JwtAuthGuard. Routes without @RequirePermissions
 * only need authentication; routes with it need an active tenant membership
 * granting all listed permissions. Deny-by-default: any missing piece → 403.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(REQUIRED_PERMISSIONS, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!required || required.length === 0) return true;

    const auth = ctx.switchToHttp().getRequest<AuthedRequest>().auth;
    if (!auth) throw Errors.unauthenticated();
    if (!auth.tenantId || !auth.role) throw Errors.tenantRequired();
    if (!required.every((p) => auth.permissions.has(p))) throw Errors.forbidden();
    return true;
  }
}
