import type { AuthContext } from '../../common/request-context';
import { OWNER_ROLE_KEY, Permission } from './permissions';

/**
 * Anti-privilege-escalation rules. Kept as pure functions so every rule is
 * unit tested in isolation. Rank: owner=100 > admin=80 > manager=60 >
 * creator=40 > viewer=10; custom roles are 1..99.
 *
 * Invariants enforced:
 *  1. Nobody changes their own role or membership status (prevents self-promotion
 *     and accidental self-lockout).
 *  2. Non-owners may only act on members ranked strictly below themselves.
 *  3. Non-owners may only grant roles ranked strictly below themselves; only an
 *     owner may grant the owner role.
 *  4. A custom role may only contain permissions its creator already holds,
 *     closing the "create a rank-79 role with finance:approve" loophole.
 */
export interface RoleRef {
  key: string;
  rank: number;
}

const isOwner = (actor: AuthContext): boolean => actor.role?.key === OWNER_ROLE_KEY;

export function canManageMember(actor: AuthContext, target: { membershipId: string; role: RoleRef }): boolean {
  if (!actor.role || actor.membershipId === target.membershipId) return false;
  if (isOwner(actor)) return true;
  return target.role.rank < actor.role.rank;
}

export function canAssignRole(actor: AuthContext, role: RoleRef): boolean {
  if (!actor.role) return false;
  if (isOwner(actor)) return true;
  return role.key !== OWNER_ROLE_KEY && role.rank < actor.role.rank;
}

/** Can the actor create/edit/delete a custom role at `rank` holding `permissions`? */
export function canDefineRole(actor: AuthContext, rank: number, permissions: readonly Permission[]): boolean {
  if (!actor.role) return false;
  if (!isOwner(actor) && rank >= actor.role.rank) return false;
  return permissions.every((p) => actor.permissions.has(p));
}
