import { authCtx } from '../../test-utils/auth-context';
import { ProjectPolicy } from './project.policy';

const me = '00000000-0000-4000-8000-000000000001';
const someoneElse = '00000000-0000-4000-8000-000000000002';
const creator = authCtx({ userId: me, permissions: ['project:read', 'project:create', 'project:update', 'project:delete'] });
const manager = authCtx({ userId: me, permissions: ['project:read', 'project:manage', 'publish:approve'] });
const viewer = authCtx({ userId: me, permissions: ['project:read'] });

describe('ProjectPolicy', () => {
  it('creators edit and delete only their own projects', () => {
    expect(ProjectPolicy.canEdit(creator, { createdBy: me, status: 'draft' })).toBe(true);
    expect(ProjectPolicy.canEdit(creator, { createdBy: someoneElse, status: 'draft' })).toBe(false);
    expect(ProjectPolicy.canDelete(creator, { createdBy: someoneElse, status: 'draft' })).toBe(false);
  });

  it('project:manage edits and deletes any project', () => {
    expect(ProjectPolicy.canEdit(manager, { createdBy: someoneElse, status: 'draft' })).toBe(true);
    expect(ProjectPolicy.canDelete(manager, { createdBy: null, status: 'draft' })).toBe(true);
  });

  it('viewers cannot edit even their own projects', () => {
    expect(ProjectPolicy.canEdit(viewer, { createdBy: me, status: 'draft' })).toBe(false);
  });

  it('approval requires publish:approve in both directions', () => {
    expect(ProjectPolicy.canTransition(creator, 'in_review', 'approved')).toBe(false);
    expect(ProjectPolicy.canTransition(creator, 'approved', 'draft')).toBe(false);
    expect(ProjectPolicy.canTransition(manager, 'in_review', 'approved')).toBe(true);
    expect(ProjectPolicy.canTransition(creator, 'draft', 'in_review')).toBe(true);
  });
});
