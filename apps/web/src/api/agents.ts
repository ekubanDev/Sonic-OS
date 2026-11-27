/** Module 02 API contract types — mirror apps/api agent endpoints (see docs/api/agents.md). */

export interface AgentSummary {
  id: string;
  key: string;
  name: string;
  role: string;
  description: string;
  status: 'active' | 'inactive' | 'deprecated';
  statusReason: string | null;
  version: string;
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

export type RunStatus =
  | 'pending' | 'planning' | 'awaiting_approval' | 'running' | 'completed' | 'completed_with_errors' | 'failed' | 'cancelled';

export interface AgentRunSummary {
  id: string;
  kind: 'objective' | 'single_agent';
  objective: string;
  status: RunStatus;
  estimatedCostMicros: string;
  actualCostMicros: string;
  result: unknown;
  error: { reason?: string } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  initiatedBy: string;
  initiatedByName: string;
  agentKey: string;
  agentName: string;
}

export interface AgentTaskSummary {
  id: string;
  stepKey: string;
  purpose: string;
  dependsOn: string[];
  status: string;
  statusReason: string | null;
  estimatedCostMicros: string;
  actualCostMicros: string;
  agentKey: string;
  agentName: string;
  version: string;
  createdAt: string;
  completedAt: string | null;
}

export interface ApprovalSummary {
  id: string;
  runId?: string;
  kind: 'budget' | 'plan' | 'tool';
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  details?: Record<string, unknown>;
  requestedAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  requestedBy?: string;
  requestedByName?: string;
  objective?: string;
  decision?: string | null;
  comment?: string | null;
  decidedByName?: string | null;
}

export interface AgentRunDetail extends AgentRunSummary {
  tasks: AgentTaskSummary[];
  approvals: ApprovalSummary[];
}

export interface AttemptView {
  id: string;
  attemptNumber: number;
  kind: string;
  runtime: string;
  runtimeRunId: string | null;
  status: string;
  outputValid: boolean | null;
  rawOutputSha256: string | null;
  error: unknown;
  startedAt: string;
  finishedAt: string | null;
  provider: string | null;
  model: string | null;
  inputTokens: string | null;
  outputTokens: string | null;
  costMicros: string | null;
  pricingSource: string | null;
}

export interface ToolInvocationView {
  id: string;
  requestIndex: number;
  toolKey: string;
  arguments: unknown;
  decision: string;
  denialReason: string | null;
  status: string;
  result: unknown;
  createdAt: string;
}

export interface AgentTaskDetail extends AgentTaskSummary {
  runId: string;
  input: unknown;
  output: unknown;
  attempts: AttemptView[];
  toolInvocations: ToolInvocationView[];
}

export interface WorkflowInstance {
  id: string;
  runId: string;
  taskId: string | null;
  workflowType: 'agent_run' | 'agent_task';
  temporalWorkflowId: string;
  namespace: string;
  taskQueue: string;
  status: string;
  startedAt: string;
  closedAt: string | null;
  objective: string;
}

export interface ExecutionLog {
  id: string;
  seq: number;
  runId: string;
  taskId: string | null;
  attemptId: string | null;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface WorkflowEvent {
  id: string;
  seq: number;
  taskId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: string;
  hash: string;
}

export interface EvidenceReport {
  valid: boolean;
  chains: { table: string; rowsChecked: number; valid: boolean; firstInvalidSeq: number | null }[];
}

export interface BudgetOverview {
  policy: { id: string; monthlyLimitMicros: number; perRunLimitMicros: number; approvalThresholdMicros: number; currency: 'USD'; updatedAt: string };
  periodStart: string;
  spentMicros: number;
  reservedMicros: number;
  availableMicros: number;
  overrunMicros: number;
  reservations: { id: string; runId: string | null; taskId: string | null; productionJobId?: string | null; generationRequestId?: string | null; amountMicros: string; actualMicros: string | null; status: string; createdAt: string; settledAt: string | null }[];
  usageByModel: { runtime: string; provider: string | null; model: string | null; calls: number; inputTokens: string; outputTokens: string; costMicros: string }[];
}
