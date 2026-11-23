import { authCtx } from '../../test-utils/auth-context';
import { canAssignRole, canDefineRole, canManageMember } from './role-hierarchy';

const owner = authCtx({ role: { id: 'o', key: 'owner', rank: 100 }, permissions: ['members:manage', 'finance:approve'] });
const admin = authCtx({ role: { id: 'a', key: 'admin', rank: 80 }, permissions: ['members:manage', 'roles:manage', 'project:read'] });
const target = (key: string, rank: number, membershipId = 'other') => ({ membershipId, role: { key, rank } });

describe('role hierarchy (anti-escalation)', () => {
  describe('canManageMember', () => {
    it('admin can manage lower-ranked members', () => expect(canManageMember(admin, target('creator', 40))).toBe(true));
    it('admin cannot manage peers or superiors', () => {
      expect(canManageMember(admin, target('admin', 80))).toBe(false);
      expect(canManageMember(admin, target('owner', 100))).toBe(false);
    });
    it('owner can manage anyone else, including other owners', () => expect(canManageMember(owner, target('owner', 100))).toBe(true));
    it('nobody can manage their own membership', () => {
      expect(canManageMember(owner, target('owner', 100, owner.membershipId!))).toBe(false);
      expect(canManageMember(admin, target('admin', 80, admin.membershipId!))).toBe(false);
    });
    it('no role → no rights', () => expect(canManageMember(authCtx({ role: null }), target('viewer', 10))).toBe(false));
  });

  describe('canAssignRole', () => {
    it('admin can grant roles below admin', () => expect(canAssignRole(admin, { key: 'manager', rank: 60 })).toBe(true));
    it('admin cannot grant admin or owner', () => {
      expect(canAssignRole(admin, { key: 'admin', rank: 80 })).toBe(false);
      expect(canAssignRole(admin, { key: 'owner', rank: 100 })).toBe(false);
    });
    it('owner can grant owner', () => expect(canAssignRole(owner, { key: 'owner', rank: 100 })).toBe(true));
  });

  describe('canDefineRole', () => {
    it('allows a lower-ranked role with a subset of the actor\'s permissions', () =>
      expect(canDefineRole(admin, 50, ['project:read'])).toBe(true));
    it('blocks roles at or above the actor\'s rank', () => expect(canDefineRole(admin, 80, [])).toBe(false));
    it('blocks permissions the actor does not hold (e.g. admin minting finance:approve)', () =>
      expect(canDefineRole(admin, 10, ['finance:approve'])).toBe(false));
    it('owner may define any rank below 100 with permissions they hold', () =>
      expect(canDefineRole(owner, 99, ['finance:approve'])).toBe(true));
  });
});
