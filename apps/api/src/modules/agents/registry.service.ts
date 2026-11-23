import { Injectable } from '@nestjs/common';
import type { Tx } from '../../database/database.service';
import { isPermission, Permission } from '../rbac/permissions';
import type { AgentToolGrant } from './tool-policy';

export interface AgentVersionSpec {
  agentId: string;
  agentKey: string;
  agentName: string;
  agentStatus: 'active' | 'inactive' | 'deprecated';
  versionId: string;
  version: string;
  instructions: string;
  modelConfig: { route?: string };
  inputSchema: object;
  outputSchema: object;
  requiredPermissions: Permission[];
  maxTaskBudgetMicros: number;
  timeoutSeconds: number;
  maxToolRounds: number;
  tools: AgentToolGrant[];
}

export interface AgentSummary {
  id: string;
  key: string;
  name: string;
  role: string;
  description: string;
  status: string;
  statusReason: string | null;
  version: string;
  versionId: string;
  modelRoute: string | null;
  maxTaskBudgetMicros: number;
  timeoutSeconds: number;
  requiredPermissions: string[];
  capabilities: string[];
  tools: { toolKey: string; requiredPermission: string | null; requiresApproval: boolean; maxCallsPerTask: number }[];
  inputSchema: object;
  outputSchema: object;
  health: { status: 'healthy' | 'degraded' | 'idle' | 'inactive'; runs24h: number; failures24h: number; lastRunAt: string | null };
}

const SPEC_SELECT = `
  SELECT d.id AS agent_id, d.key AS agent_key, d.name AS agent_name, d.status AS agent_status,
         v.id AS version_id, v.version, v.instructions, v.model_config, v.input_schema, v.output_schema,
         v.required_permissions, v.max_task_budget_micros, v.timeout_seconds, v.max_tool_rounds,
         COALESCE((SELECT json_agg(json_build_object('toolKey', t.tool_key, 'requiredPermission', t.required_permission,
                   'requiresApproval', t.requires_approval, 'maxCallsPerTask', t.max_calls_per_task))
                   FROM agent_tool_permissions t WHERE t.agent_version_id = v.id), '[]') AS tools
    FROM agent_versions v JOIN agent_definitions d ON d.id = v.agent_id`;

interface SpecRow {
  agent_id: string; agent_key: string; agent_name: string; agent_status: AgentVersionSpec['agentStatus'];
  version_id: string; version: string; instructions: string; model_config: { route?: string };
  input_schema: object; output_schema: object; required_permissions: string[];
  max_task_budget_micros: string; timeout_seconds: number; max_tool_rounds: number; tools: AgentToolGrant[];
}

const toSpec = (r: SpecRow): AgentVersionSpec => ({
  agentId: r.agent_id, agentKey: r.agent_key, agentName: r.agent_name, agentStatus: r.agent_status,
  versionId: r.version_id, version: r.version, instructions: r.instructions, modelConfig: r.model_config,
  inputSchema: r.input_schema, outputSchema: r.output_schema,
  requiredPermissions: r.required_permissions.filter(isPermission),
  maxTaskBudgetMicros: Number(r.max_task_budget_micros), timeoutSeconds: r.timeout_seconds, maxToolRounds: r.max_tool_rounds,
  tools: r.tools,
});

/** Read-only access to the agent catalogue (seeded by migration, immutable to the app role). */
@Injectable()
export class AgentRegistryService {
  async specByVersionId(tx: Tx, versionId: string): Promise<AgentVersionSpec | null> {
    const row = await tx.maybeOne<SpecRow>(`${SPEC_SELECT} WHERE v.id = $1`, [versionId]);
    return row ? toSpec(row) : null;
  }

  async currentSpecByKey(tx: Tx, key: string): Promise<AgentVersionSpec | null> {
    const row = await tx.maybeOne<SpecRow>(`${SPEC_SELECT} WHERE d.key = $1 AND v.is_current`, [key]);
    return row ? toSpec(row) : null;
  }

  /** Trusted roster given to the Overseer so it only plans with real agents. */
  async roster(tx: Tx): Promise<{ key: string; name: string; role: string; status: string; capabilities: string[] }[]> {
    return tx.many(
      `SELECT d.key, d.name, d.role, d.status,
              COALESCE((SELECT array_agg(c.capability ORDER BY c.capability) FROM agent_capabilities c WHERE c.agent_version_id = v.id), '{}') AS capabilities
         FROM agent_definitions d JOIN agent_versions v ON v.agent_id = d.id AND v.is_current
        WHERE d.key <> 'overseer'
        ORDER BY d.status, d.key`,
    );
  }

  /** Registry view with health derived from the tenant's recent runs (RLS-scoped). */
  async list(tx: Tx): Promise<AgentSummary[]> {
    const rows = await tx.many<SpecRow & {
      role: string; description: string; status_reason: string | null; capabilities: string[];
      runs24h: number; failures24h: number; last_run_at: Date | null;
    }>(
      `${SPEC_SELECT.replace('SELECT d.id AS agent_id,', `SELECT d.id AS agent_id, d.role, d.description, d.status_reason,
         COALESCE((SELECT array_agg(c.capability ORDER BY c.capability) FROM agent_capabilities c WHERE c.agent_version_id = v.id), '{}') AS capabilities,
         (SELECT count(*)::int FROM agent_tasks t WHERE t.agent_version_id = v.id AND t.created_at > now() - interval '24 hours') AS runs24h,
         (SELECT count(*)::int FROM agent_tasks t WHERE t.agent_version_id = v.id AND t.status = 'failed' AND t.created_at > now() - interval '24 hours') AS failures24h,
         (SELECT max(t.created_at) FROM agent_tasks t WHERE t.agent_version_id = v.id) AS last_run_at,`)}
       WHERE v.is_current ORDER BY (d.status = 'active') DESC, d.key`,
    );
    return rows.map((r) => {
      const spec = toSpec(r);
      const health: AgentSummary['health']['status'] =
        spec.agentStatus !== 'active' ? 'inactive'
          : r.runs24h === 0 ? 'idle'
          : r.failures24h / r.runs24h > 0.25 ? 'degraded' : 'healthy';
      return {
        id: spec.agentId, key: spec.agentKey, name: spec.agentName, role: r.role, description: r.description,
        status: spec.agentStatus, statusReason: r.status_reason, version: spec.version, versionId: spec.versionId,
        modelRoute: spec.modelConfig.route ?? null, maxTaskBudgetMicros: spec.maxTaskBudgetMicros, timeoutSeconds: spec.timeoutSeconds,
        requiredPermissions: spec.requiredPermissions, capabilities: r.capabilities, tools: spec.tools,
        inputSchema: spec.inputSchema, outputSchema: spec.outputSchema,
        health: { status: health, runs24h: r.runs24h, failures24h: r.failures24h, lastRunAt: r.last_run_at?.toISOString() ?? null },
      };
    });
  }
}
