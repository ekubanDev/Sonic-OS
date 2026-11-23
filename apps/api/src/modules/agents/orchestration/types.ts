/**
 * Contract between Temporal workflows and activities.
 *
 * TYPES ONLY. Workflow code runs in Temporal's deterministic sandbox and must
 * not import Node, Nest, database or network modules; it imports this file
 * with `import type`. All side effects (DB writes, Hermes calls, clocks used
 * for business decisions) live in activities.
 */

export interface TaskRef {
  tenantId: string;
  runId: string;
  taskId: string;
}

export interface RunRef {
  tenantId: string;
  runId: string;
}

export interface TaskSpecForWorkflow {
  agentKey: string;
  purpose: 'plan' | 'step' | 'report' | 'single';
  timeoutSeconds: number;
  maxToolRounds: number;
  heartbeatSeconds: number;
  alreadyTerminal: boolean;
}

export type ReservationOutcome =
  | { kind: 'reserved'; amountMicros: number }
  | { kind: 'approval_required'; amountMicros: number; thresholdMicros: number };

export interface ToolResultForPrompt {
  tool: string;
  status: 'succeeded' | 'failed' | 'denied' | 'rejected';
  result: unknown;
}

export type AttemptOutcome =
  | { kind: 'final'; attemptId: string; result: unknown }
  | { kind: 'tool_requests'; attemptId: string; requests: { tool: string; arguments: Record<string, unknown> }[] }
  | { kind: 'invalid'; attemptId: string; errors: string[] };

export interface AttemptArgs extends TaskRef {
  attemptNumber: number;
  kind: 'initial' | 'tool_followup' | 'repair';
  toolResults: ToolResultForPrompt[];
  repairErrors: string[];
}

export interface ToolEvaluation {
  index: number;
  tool: string;
  decision: 'allowed' | 'approval_required' | 'denied';
  reason?: string;
}

export interface ApprovalGateArgs extends RunRef {
  taskId: string | null;
  kind: 'budget' | 'plan' | 'tool';
  gateKey: string;
  reason: string;
  details: Record<string, unknown>;
  workflowId: string;
}

export interface ApprovalDecisionSignal {
  approvalRequestId: string;
  decision: 'approved' | 'rejected';
}

export interface PlanStep {
  taskId: string;
  key: string;
  agentKey: string;
  dependsOn: string[];
  skipped: boolean;
  skipReason?: string;
}

export interface PreparedPlan {
  steps: PlanStep[];
  estimateMicros: number;
  approvalRequired: boolean;
  thresholdMicros: number;
}

export interface StepOutcome {
  key: string;
  status: 'completed' | 'failed' | 'skipped' | 'cancelled';
  reason?: string;
}

export type RunCompletionStatus = 'completed' | 'completed_with_errors' | 'failed' | 'cancelled';

/** Activity surface. Implemented by AgentActivities (activities.ts). */
export interface AgentActivitiesApi {
  beginRun(ref: RunRef): Promise<{ kind: 'objective' | 'single_agent'; firstTaskId: string; alreadyTerminal: boolean }>;
  recordWorkflow(ref: RunRef & { taskId: string | null; workflowId: string; type: 'agent_run' | 'agent_task' }): Promise<void>;
  beginTask(ref: TaskRef): Promise<TaskSpecForWorkflow>;
  reserveTaskBudget(ref: TaskRef): Promise<ReservationOutcome>;
  runAttempt(args: AttemptArgs): Promise<AttemptOutcome>;
  evaluateToolRequests(ref: TaskRef & { attemptId: string; requests: { tool: string; arguments: Record<string, unknown> }[] }): Promise<ToolEvaluation[]>;
  executeTools(ref: TaskRef & {
    attemptId: string;
    requests: { tool: string; arguments: Record<string, unknown> }[];
    evaluations: ToolEvaluation[];
    approvals: Record<number, { approvalRequestId: string; approved: boolean }>;
  }): Promise<ToolResultForPrompt[]>;
  requestApproval(args: ApprovalGateArgs): Promise<{ approvalRequestId: string; expiresInMs: number; alreadyDecided: 'approved' | 'rejected' | null }>;
  resolveExpiredApproval(ref: RunRef & { approvalRequestId: string }): Promise<'approved' | 'rejected' | 'expired'>;
  resumeAfterApproval(ref: RunRef & { taskId: string | null }): Promise<void>;
  completeTask(ref: TaskRef & { result: unknown }): Promise<void>;
  failTask(ref: TaskRef & { reason: string; detail?: string }): Promise<void>;
  cancelTask(ref: TaskRef): Promise<void>;
  settleTaskBudget(ref: TaskRef): Promise<void>;
  preparePlan(ref: RunRef & { planTaskId: string }): Promise<PreparedPlan>;
  skipTask(ref: TaskRef & { reason: string }): Promise<void>;
  createReportTask(ref: RunRef & { outcomes: StepOutcome[] }): Promise<{ taskId: string }>;
  completeRun(ref: RunRef & { status: RunCompletionStatus; resultTaskId?: string; reason?: string }): Promise<void>;
}

export const APPROVAL_SIGNAL = 'approvalDecided';
export const STATUS_QUERY = 'status';

export const runWorkflowId = (runId: string): string => `agent-run-${runId}`;
export const taskWorkflowId = (taskId: string): string => `agent-task-${taskId}`;

/** Non-retryable failure types: retrying cannot change the outcome. */
export const NON_RETRYABLE = [
  'BudgetExceeded', 'PolicyViolation', 'InvalidOutput', 'ApprovalRejected', 'ApprovalExpired',
  'AgentInactive', 'InitiatorUnauthorized', 'RuntimeRejected', 'RuntimeTimeout', 'RuntimeFailed', 'NotFound', 'InvalidPlan',
];
