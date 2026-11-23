import { Injectable } from '@nestjs/common';
import type { Tx } from '../../database/database.service';

export interface EvidenceRef {
  tenantId: string;
  runId: string;
  taskId?: string | null;
}

/**
 * Append-only, hash-chained execution evidence (workflow_events,
 * agent_execution_logs). The chain itself is computed by a database trigger,
 * so application code cannot forge or reorder it. `dedupeKey` makes writes
 * from retried Temporal activities idempotent.
 */
@Injectable()
export class EvidenceService {
  async event(tx: Tx, ref: EvidenceRef, type: string, payload: Record<string, unknown> = {}, dedupeKey?: string): Promise<void> {
    await tx.exec(
      `INSERT INTO workflow_events (tenant_id, run_id, task_id, event_type, payload, dedupe_key)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (run_id, dedupe_key) DO NOTHING`,
      [ref.tenantId, ref.runId, ref.taskId ?? null, type, JSON.stringify(payload), dedupeKey ?? null],
    );
  }

  async log(
    tx: Tx,
    ref: EvidenceRef & { attemptId?: string | null },
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    data: Record<string, unknown> = {},
    dedupeKey?: string,
  ): Promise<void> {
    await tx.exec(
      `INSERT INTO agent_execution_logs (tenant_id, run_id, task_id, attempt_id, level, message, data, dedupe_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (run_id, dedupe_key) DO NOTHING`,
      [ref.tenantId, ref.runId, ref.taskId ?? null, ref.attemptId ?? null, level, message.slice(0, 2000), JSON.stringify(data), dedupeKey ?? null],
    );
  }
}
