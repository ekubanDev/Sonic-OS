import { Injectable } from '@nestjs/common';
import type { ClientMeta } from '../../common/request-context';
import { Tx } from '../../database/database.service';

export interface AuditEvent {
  action: string;
  tenantId?: string | null;
  actorUserId?: string | null;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  client?: ClientMeta;
}

/**
 * Writes audit events inside the caller's transaction, so the audit record and
 * the change it describes commit or roll back together. Never put secrets,
 * tokens or password material in `metadata`.
 */
@Injectable()
export class AuditService {
  async record(tx: Tx, e: AuditEvent): Promise<void> {
    await tx.exec(
      `INSERT INTO audit_events (tenant_id, actor_user_id, action, target_type, target_id, ip, user_agent, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        e.tenantId ?? null,
        e.actorUserId ?? null,
        e.action,
        e.targetType ?? null,
        e.targetId ?? null,
        e.client?.ip ?? null,
        e.client?.userAgent ?? null,
        JSON.stringify(e.metadata ?? {}),
      ],
    );
  }
}
