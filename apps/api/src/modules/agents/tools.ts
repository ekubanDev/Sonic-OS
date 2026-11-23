import type { AuthContext } from '../../common/request-context';
import type { Tx } from '../../database/database.service';
import type { ToolSpec } from './tool-policy';

/**
 * SONIC-side tools that agents may REQUEST. Hermes never runs these: SONIC
 * executes them after policy checks, inside the tenant's RLS context and as
 * the initiating user. Module 02 deliberately ships only:
 *  - one read tool  (projects.list)
 *  - one write tool (projects.create_draft), always behind human approval.
 * No publishing, financial or unrestricted database tools exist.
 */
export interface ToolContext {
  tx: Tx;
  initiator: AuthContext;
  runId: string;
  taskId: string;
}

export interface SonicTool extends ToolSpec {
  description: string;
  execute(ctx: ToolContext, args: Record<string, unknown>): Promise<unknown>;
}

const projectsList: SonicTool = {
  key: 'projects.list',
  description: 'List up to 50 projects in the current workspace (id, title, status).',
  argumentsSchema: {
    type: 'object', additionalProperties: false,
    properties: { status: { enum: ['draft', 'in_production', 'in_review', 'approved', 'archived'] } },
  },
  async execute({ tx }, args) {
    // RLS scopes this to the tenant; no tenant filter needed (or trusted from the model).
    return tx.many(
      'SELECT id, title, status FROM projects WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT 50',
      [(args.status as string | undefined) ?? null],
    );
  },
};

const projectsCreateDraft: SonicTool = {
  key: 'projects.create_draft',
  description: 'Create a DRAFT project in the workspace. Requires human approval.',
  argumentsSchema: {
    type: 'object', additionalProperties: false, required: ['title'],
    properties: { title: { type: 'string', minLength: 1, maxLength: 200 } },
  },
  async execute({ tx, initiator }, args) {
    return tx.one(
      "INSERT INTO projects (tenant_id, title, created_by, status) VALUES ($1, $2, $3, 'draft') RETURNING id, title, status",
      [initiator.tenantId, args.title, initiator.userId],
    );
  },
};

export const SONIC_TOOLS: ReadonlyMap<string, SonicTool> = new Map([projectsList, projectsCreateDraft].map((t) => [t.key, t]));
