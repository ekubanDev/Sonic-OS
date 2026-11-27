/** Pure types and constants shared by the production workflow (deterministic sandbox) and the API. No imports. */
export interface ProductionRef {
  tenantId: string;
  jobId: string;
  /** The human who started the production. Agents and tools act with THIS user's current permissions. */
  userId: string;
  /** Which start of the workflow this is (a job that needs revision can be started again). */
  runSeq: number;
  /** For a restarted job: what the person asked to change. Passed to the creative agents. */
  revisionNotes?: string;
  /** How long to wait for a human decision before sending the job back for revision. */
  approvalTimeoutSeconds?: number;
}

export const PRODUCTION_DECISION_SIGNAL = 'productionDecided';
export const PRODUCTION_STATUS_QUERY = 'productionStatus';

export interface ProductionDecisionSignal {
  kind: 'plan' | 'final';
  decision: 'approved' | 'rejected';
  approvalId: string;
}

export const productionWorkflowId = (jobId: string, runSeq: number): string => `production-${jobId}-${runSeq}`;
