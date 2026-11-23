import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { authCtx } from '../../test-utils/auth-context';
import { AppError } from '../../common/errors';
import { PermissionsGuard } from './permissions.guard';
import { Permission } from './permissions';

function run(required: Permission[] | undefined, auth: ReturnType<typeof authCtx> | undefined) {
  const reflector = { getAllAndOverride: () => required } as unknown as Reflector;
  const ctx = {
    getHandler: () => null,
    getClass: () => null,
    switchToHttp: () => ({ getRequest: () => ({ auth }) }),
  } as unknown as ExecutionContext;
  return () => new PermissionsGuard(reflector).canActivate(ctx);
}
const code = (fn: () => unknown) => {
  try { fn(); return 'allowed'; } catch (e) { return (e as AppError).code; }
};

describe('PermissionsGuard', () => {
  it('passes routes without requirements', () => expect(run(undefined, authCtx())()).toBe(true));
  it('requires ALL listed permissions', () => {
    const auth = authCtx({ permissions: ['members:read'] });
    expect(code(run(['members:read'], auth))).toBe('allowed');
    expect(code(run(['members:read', 'members:manage'], auth))).toBe('FORBIDDEN');
  });
  it('demands an active tenant', () => {
    expect(code(run(['members:read'], authCtx({ tenantId: null, role: null, permissions: ['members:read'] })))).toBe('TENANT_REQUIRED');
  });
  it('rejects unauthenticated requests', () => expect(code(run(['members:read'], undefined))).toBe('UNAUTHENTICATED'));
});
