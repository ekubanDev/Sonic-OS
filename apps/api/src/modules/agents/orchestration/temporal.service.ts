import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { WorkflowIdReusePolicy } from '@temporalio/common';
import { AppConfigService } from '../../../config/app-config.service';
import { PRODUCTION_DECISION_SIGNAL, ProductionDecisionSignal, ProductionRef, productionWorkflowId } from '../../production/orchestration/types';
import { APPROVAL_SIGNAL, ApprovalDecisionSignal, runWorkflowId, STATUS_QUERY } from './types';

/**
 * Temporal client used by the API process. Workflows are referenced by NAME
 * so the API never loads workflow code. The connection is lazy: the API
 * starts (and serves non-agent routes) even if Temporal is down.
 */
@Injectable()
export class TemporalService implements OnModuleDestroy {
  private readonly logger = new Logger(TemporalService.name);
  private connection?: Connection;
  private client?: Client;

  constructor(private readonly config: AppConfigService) {}

  get taskQueue(): string {
    return this.config.get('TEMPORAL_TASK_QUEUE');
  }

  async getClient(): Promise<Client> {
    if (!this.client) {
      this.connection = await Connection.connect({ address: this.config.get('TEMPORAL_ADDRESS'), connectTimeout: '5s' });
      this.client = new Client({ connection: this.connection, namespace: this.config.get('TEMPORAL_NAMESPACE') });
    }
    return this.client;
  }

  /** Idempotent: a duplicate start for the same run is treated as success. */
  async startRun(tenantId: string, runId: string): Promise<void> {
    const client = await this.getClient();
    try {
      await client.workflow.start('agentRunWorkflow', {
        taskQueue: this.taskQueue,
        workflowId: runWorkflowId(runId),
        args: [{ tenantId, runId }],
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        workflowExecutionTimeout: '7 days',
      });
    } catch (e) {
      if (e instanceof WorkflowExecutionAlreadyStartedError) return;
      throw e;
    }
  }

  // ------------------------------------------------------------ production ---
  /** Starts the production workflow for one run of a job. Idempotent per (job, runSeq). */
  async startProduction(ref: ProductionRef): Promise<void> {
    const client = await this.getClient();
    try {
      await client.workflow.start('productionWorkflow', {
        taskQueue: this.taskQueue,
        workflowId: productionWorkflowId(ref.jobId, ref.runSeq),
        args: [ref],
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        workflowExecutionTimeout: '14 days',
      });
    } catch (e) {
      if (e instanceof WorkflowExecutionAlreadyStartedError) return;
      throw e;
    }
  }

  /** Is the workflow for this run still executing? (false when it never started, or has finished.) */
  async productionRunning(jobId: string, runSeq: number): Promise<boolean> {
    try {
      const d = await (await this.getClient()).workflow.getHandle(productionWorkflowId(jobId, runSeq)).describe();
      return d.status.name === 'RUNNING';
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return false;
      throw e;
    }
  }

  /** The decision is already durable in the database; the workflow also re-reads it when its wait times out. */
  async signalProductionDecision(jobId: string, runSeq: number, signal: ProductionDecisionSignal): Promise<boolean> {
    try {
      await (await this.getClient()).workflow.getHandle(productionWorkflowId(jobId, runSeq)).signal(PRODUCTION_DECISION_SIGNAL, signal);
      return true;
    } catch (e) {
      this.logger.warn(`Production signal to job ${jobId} failed: ${(e as Error).message}`);
      return false;
    }
  }

  async cancelProduction(jobId: string, runSeq: number): Promise<boolean> {
    try {
      await (await this.getClient()).workflow.getHandle(productionWorkflowId(jobId, runSeq)).cancel();
      return true;
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return false;
      throw e;
    }
  }

  /** Requests cancellation; returns false if the workflow does not exist. */
  async cancelRun(runId: string): Promise<boolean> {
    const client = await this.getClient();
    try {
      await client.workflow.getHandle(runWorkflowId(runId)).cancel();
      return true;
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return false;
      throw e;
    }
  }

  async signalApproval(workflowId: string, signal: ApprovalDecisionSignal): Promise<boolean> {
    try {
      const client = await this.getClient();
      await client.workflow.getHandle(workflowId).signal(APPROVAL_SIGNAL, signal);
      return true;
    } catch (e) {
      // The decision is already durable in the DB; the workflow reconciles it
      // when its approval timer fires (resolveExpiredApproval).
      this.logger.warn(`Approval signal to ${workflowId} failed: ${(e as Error).message}`);
      return false;
    }
  }

  async describe(workflowId: string): Promise<{ status: string; historyLength: number; live?: unknown } | null> {
    try {
      const client = await this.getClient();
      const handle = client.workflow.getHandle(workflowId);
      const d = await handle.describe();
      let live: unknown;
      if (d.status.name === 'RUNNING') live = await handle.query(STATUS_QUERY).catch(() => undefined);
      return { status: d.status.name, historyLength: d.historyLength, live };
    } catch {
      return null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.connection?.close();
  }
}
