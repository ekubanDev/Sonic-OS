import type { AuthContext } from '../../common/request-context';

/**
 * Resource-level authorisation for projects. Route guards answer "may this
 * role touch projects at all?"; this policy answers "may this user touch THIS
 * project in THIS way?". Tenant isolation is not checked here — RLS already
 * guarantees the project belongs to the caller's active tenant.
 */
export const PROJECT_STATUSES = ['draft', 'in_production', 'in_review', 'approved', 'archived'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** Statuses whose transition is an irreversible business decision requiring explicit approval rights. */
const APPROVAL_STATUSES: ReadonlySet<ProjectStatus> = new Set(['approved']);

export interface ProjectRef {
  createdBy: string | null;
  status: ProjectStatus;
}

export const ProjectPolicy = {
  canEdit(auth: AuthContext, project: ProjectRef): boolean {
    if (auth.permissions.has('project:manage')) return true;
    return auth.permissions.has('project:update') && project.createdBy === auth.userId;
  },

  canDelete(auth: AuthContext, project: ProjectRef): boolean {
    if (auth.permissions.has('project:manage')) return true;
    return auth.permissions.has('project:delete') && project.createdBy === auth.userId;
  },

  /**
   * Moving into, or out of, an approval status requires publish:approve —
   * a creator cannot self-approve their own work, nor un-approve it.
   */
  canTransition(auth: AuthContext, from: ProjectStatus, to: ProjectStatus): boolean {
    if (from === to) return true;
    if (APPROVAL_STATUSES.has(to) || APPROVAL_STATUSES.has(from)) return auth.permissions.has('publish:approve');
    return true;
  },
};
