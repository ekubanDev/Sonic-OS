import type { AuthContext } from '../common/request-context';
import type { Permission } from '../modules/rbac/permissions';

/** Builds an AuthContext for unit tests. */
export function authCtx(over: Partial<Omit<AuthContext, 'permissions'>> & { permissions?: Permission[] } = {}): AuthContext {
  return {
    userId: '00000000-0000-4000-8000-000000000001',
    sessionId: '00000000-0000-4000-8000-0000000000aa',
    tenantId: '00000000-0000-4000-8000-0000000000bb',
    membershipId: '00000000-0000-4000-8000-0000000000cc',
    role: { id: 'r', key: 'admin', rank: 80 },
    ...over,
    permissions: new Set(over.permissions ?? []),
  };
}
