/** API contract types — mirror apps/api response shapes (see docs/api/auth.md). */

export type Permission =
  | 'tenant:read' | 'tenant:update'
  | 'members:read' | 'members:invite' | 'members:manage'
  | 'roles:read' | 'roles:manage'
  | 'project:read' | 'project:create' | 'project:update' | 'project:delete' | 'project:manage'
  | 'publish:approve'
  | 'finance:read' | 'finance:approve'
  | 'audit:read'
  | 'agents:read' | 'agents:run' | 'agents:manage'
  | 'approvals:decide' | 'budgets:read' | 'budgets:manage' | 'agent_logs:read'
  | 'catalogue:read' | 'catalogue:write' | 'catalogue:archive' | 'media:upload' | 'media:download' | 'releases:manage'
  | 'rights:read' | 'rights:write' | 'rights:review' | 'consent:manage' | 'originality:read' | 'originality:run' | 'releases:authorize'
  | 'production:read' | 'production:write' | 'production:approve' | 'production_costs:read';

export interface TokenResponse {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

export interface MembershipSummary {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  role: { key: string; name: string };
}

export interface Me {
  user: { id: string; email: string; displayName: string; emailVerified: boolean };
  tenant: { id: string; name: string; slug: string } | null;
  role: { key: string; name: string } | null;
  permissions: Permission[];
  memberships: MembershipSummary[];
}

export interface Member {
  membershipId: string;
  userId: string;
  email: string;
  displayName: string;
  status: 'active' | 'suspended';
  role: { id: string; key: string; name: string; rank: number };
  joinedAt: string;
}

export interface Role {
  id: string;
  key: string;
  name: string;
  description: string;
  rank: number;
  isSystem: boolean;
  permissions: Permission[];
  memberCount: number;
}

export interface PermissionInfo {
  key: Permission;
  description: string;
}

export interface Invitation {
  id: string;
  email: string;
  role: { id: string; key: string; name: string };
  invitedBy: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface AuditEvent {
  id: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  actorName: string | null;
}

export interface ApiErrorBody {
  statusCode: number;
  error: string;
  message: string | string[];
  requestId?: string;
}
