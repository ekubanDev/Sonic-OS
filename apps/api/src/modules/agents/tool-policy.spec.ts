import type { Permission } from '../rbac/permissions';
import { AgentToolGrant, decideToolRequest, ToolSpec } from './tool-policy';

const registry = new Map<string, ToolSpec>([
  ['projects.list', { key: 'projects.list', argumentsSchema: { type: 'object', additionalProperties: false, properties: { status: { type: 'string' } } } }],
  ['projects.create_draft', { key: 'projects.create_draft', argumentsSchema: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string' } } } }],
]);
const grants: AgentToolGrant[] = [
  { toolKey: 'projects.list', requiredPermission: 'project:read', requiresApproval: false, maxCallsPerTask: 2 },
  { toolKey: 'projects.create_draft', requiredPermission: 'project:create', requiresApproval: true, maxCallsPerTask: 1 },
];
const perms = (...p: Permission[]) => new Set<Permission>(p);
const decide = (tool: string, args: Record<string, unknown> = {}, p = perms('project:read', 'project:create'), priorCalls = 0, g = grants) =>
  decideToolRequest({ request: { tool, arguments: args }, registry, grants: g, initiatorPermissions: p, priorCalls });

describe('decideToolRequest', () => {
  it('allows a granted read tool', () => expect(decide('projects.list')).toEqual({ decision: 'allowed' }));
  it('requires approval for write tools', () => expect(decide('projects.create_draft', { title: 't' })).toEqual({ decision: 'approval_required' }));
  it('denies unknown tools first', () => expect(decide('db.raw_sql', { sql: 'DROP TABLE users' })).toEqual({ decision: 'denied', reason: 'unknown_tool' }));
  it('denies registered tools not on the agent allow-list', () =>
    expect(decide('projects.create_draft', { title: 't' }, undefined, 0, grants.slice(0, 1))).toEqual({ decision: 'denied', reason: 'tool_not_permitted_for_agent' }));
  it('denies schema-invalid arguments (no smuggled fields)', () => {
    expect(decide('projects.list', { status: 'draft', tenant_id: 'other' })).toEqual({ decision: 'denied', reason: 'invalid_arguments' });
    expect(decide('projects.create_draft', {})).toEqual({ decision: 'denied', reason: 'invalid_arguments' });
  });
  it('denies when the initiating user lacks the permission (even before approval)', () =>
    expect(decide('projects.create_draft', { title: 't' }, perms('project:read'))).toEqual({ decision: 'denied', reason: 'initiator_lacks_permission' }));
  it('enforces the per-task call limit', () =>
    expect(decide('projects.list', {}, undefined, 2)).toEqual({ decision: 'denied', reason: 'call_limit_exceeded' }));
});
