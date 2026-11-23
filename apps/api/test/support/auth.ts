import type { AuthContext } from '../../src/common/request-context';
import { Permission } from '../../src/modules/rbac/permissions';
import { bearer, Session, TestApp } from './app';

/** Builds a service-level AuthContext for a signed-in test user from /auth/me. */
export async function authFor(t: TestApp, s: Session): Promise<AuthContext> {
  const me = (await t.http.get('/api/v1/auth/me').set(...bearer(s)).expect(200)).body;
  return {
    userId: me.user.id, sessionId: '00000000-0000-0000-0000-000000000000', tenantId: me.tenant.id, membershipId: null,
    role: { id: 'role', key: me.role.key, rank: 0 }, permissions: new Set<Permission>(me.permissions),
  };
}
