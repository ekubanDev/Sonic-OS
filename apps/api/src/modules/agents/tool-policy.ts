import type { Permission } from '../rbac/permissions';
import { validateAgainst } from './output-validator';
import type { ToolRequest } from './prompting';

/**
 * Server-side policy for agent tool requests — a pure function, so every
 * rule is unit tested. Evaluation order is deny-first:
 *
 *   unknown tool → not on the agent's allow-list → invalid arguments →
 *   initiating user lacks the permission → per-task call limit →
 *   approval required → allowed
 *
 * "Initiator" permissions are re-read at execution time, so revoking a
 * user's access also stops agents acting on their behalf mid-run.
 */
export interface AgentToolGrant {
  toolKey: string;
  requiredPermission: Permission | null;
  requiresApproval: boolean;
  maxCallsPerTask: number;
}

export interface ToolSpec {
  key: string;
  argumentsSchema: object;
}

export type ToolDecision =
  | { decision: 'allowed' }
  | { decision: 'approval_required' }
  | { decision: 'denied'; reason: DenialReason };

export type DenialReason =
  | 'unknown_tool'
  | 'tool_not_permitted_for_agent'
  | 'invalid_arguments'
  | 'initiator_lacks_permission'
  | 'call_limit_exceeded';

export interface PolicyInput {
  request: ToolRequest;
  registry: ReadonlyMap<string, ToolSpec>;
  grants: readonly AgentToolGrant[];
  initiatorPermissions: ReadonlySet<Permission>;
  /** Calls of this tool already made (or approved) earlier in the same task. */
  priorCalls: number;
}

export function decideToolRequest(p: PolicyInput): ToolDecision {
  const spec = p.registry.get(p.request.tool);
  if (!spec) return { decision: 'denied', reason: 'unknown_tool' };
  const grant = p.grants.find((g) => g.toolKey === p.request.tool);
  if (!grant) return { decision: 'denied', reason: 'tool_not_permitted_for_agent' };
  if (!validateAgainst(spec.argumentsSchema, p.request.arguments).valid) return { decision: 'denied', reason: 'invalid_arguments' };
  if (grant.requiredPermission && !p.initiatorPermissions.has(grant.requiredPermission)) {
    return { decision: 'denied', reason: 'initiator_lacks_permission' };
  }
  if (p.priorCalls >= grant.maxCallsPerTask) return { decision: 'denied', reason: 'call_limit_exceeded' };
  return grant.requiresApproval ? { decision: 'approval_required' } : { decision: 'allowed' };
}
