import { SetMetadata } from '@nestjs/common';

/**
 * Permission catalogue. MUST match the permission seeds in `database/` (004, 007, …); the unit test
 * `permissions.spec.ts` parses the migration and fails on drift.
 */
export const PERMISSIONS = [
  'tenant:read',
  'tenant:update',
  'members:read',
  'members:invite',
  'members:manage',
  'roles:read',
  'roles:manage',
  'project:read',
  'project:create',
  'project:update',
  'project:delete',
  'project:manage',
  'publish:approve',
  'finance:read',
  'finance:approve',
  'audit:read',
  // Module 02 — agent orchestration (007_agent_seed.sql)
  'agents:read',
  'agents:run',
  'agents:manage',
  'approvals:decide',
  'budgets:read',
  'budgets:manage',
  'agent_logs:read',
  // Module 03 — catalogue (009_catalogue_rls.sql)
  'catalogue:read',
  'catalogue:write',
  'catalogue:archive',
  'media:upload',
  'media:download',
  'releases:manage',
  // Module 03 — rights (012_rights_rls.sql)
  'rights:read',
  'rights:write',
  'rights:review',
  'consent:manage',
  'originality:read',
  'originality:run',
  'releases:authorize',
  // Module 04 — production (022_production_rls.sql)
  'production:read',
  'production:write',
  'production:approve',
  'production_costs:read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const isPermission = (v: string): v is Permission => (PERMISSIONS as readonly string[]).includes(v);

export const REQUIRED_PERMISSIONS = 'sonic:requiredPermissions';

/**
 * Route-level RBAC. The caller must have an active membership in their active
 * tenant AND hold *every* listed permission. Resource-level checks (ownership
 * etc.) are layered on top inside services via policy objects.
 */
export const RequirePermissions = (...permissions: Permission[]): MethodDecorator & ClassDecorator =>
  SetMetadata(REQUIRED_PERMISSIONS, permissions);

export const OWNER_ROLE_KEY = 'owner';
