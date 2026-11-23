import { Injectable } from '@nestjs/common';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, PgError } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { OWNER_ROLE_KEY } from '../rbac/permissions';
import { EvidenceService } from './evidence.service';
import { TemporalService } from './orchestration/temporal.service';

/**
 * Human approval gates. A decision is recorded durably (immutable
 * approval_decisions row, DB-enforced "pending & unexpired") BEFORE the
 * workflow is signalled, so a lost signal cannot lose a decision.
 *
 * Separation of duties: the user who started a run cannot approve its gates
 * unless they are a workspace owner (single-owner workspaces must not deadlock).
 */
@Injectable()
export class ApprovalsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly temporal: TemporalService,
    private readonly evidence: EvidenceService,
    private readonly audit: AuditService,
  ) {}

  list(auth: AuthContext, status: string | undefined, limit: number) {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) => tx.many(
      `SELECT a.id, a.run_id AS "runId", a.task_id AS "taskId", a.kind, a.reason, a.details, a.status,
              a.requested_at AS "requestedAt", a.expires_at AS "expiresAt", a.resolved_at AS "resolvedAt",
              a.requested_by AS "requestedBy", u.display_name AS "requestedByName", r.objective,
              dec.decision, dec.comment, du.display_name AS "decidedByName", dec.decided_at AS "decidedAt"
         FROM approval_requests a
         JOIN agent_runs r ON r.id = a.run_id
         JOIN users u ON u.id = a.requested_by
         LEFT JOIN approval_decisions dec ON dec.approval_request_id = a.id
         LEFT JOIN users du ON du.id = dec.decided_by
        WHERE ($1::text IS NULL OR a.status = $1)
        ORDER BY a.requested_at DESC LIMIT $2`,
      [status ?? null, limit],
    ));
  }

  async decide(auth: AuthContext, id: string, decision: 'approved' | 'rejected', comment: string | undefined, client: ClientMeta) {
    const req = await this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const r = await tx.maybeOne<{ id: string; run_id: string; task_id: string | null; status: string; requested_by: string; temporal_workflow_id: string; kind: string; expired: boolean }>(
        `SELECT id, run_id, task_id, status, requested_by, temporal_workflow_id, kind, expires_at <= now() AS expired
           FROM approval_requests WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!r) throw Errors.notFound('Approval request');
      if (r.status !== 'pending' || r.expired) throw Errors.conflict(`Approval request is ${r.expired && r.status === 'pending' ? 'expired' : r.status}`);
      if (r.requested_by === auth.userId && auth.role?.key !== OWNER_ROLE_KEY) {
        throw Errors.forbidden('You cannot approve a request from a run you started');
      }
      try {
        await tx.savepoint(() => tx.exec(
          'INSERT INTO approval_decisions (tenant_id, approval_request_id, decided_by, decision, comment) VALUES ($1, $2, $3, $4, $5)',
          [auth.tenantId, id, auth.userId, decision, comment ?? null],
        ));
      } catch (e) {
        if (PgError.isUniqueViolation(e) || PgError.isCheckViolation(e)) throw Errors.conflict('This request has already been decided');
        throw e;
      }
      await tx.exec('UPDATE approval_requests SET status = $2, resolved_at = now() WHERE id = $1', [id, decision]);
      await this.evidence.event(tx, { tenantId: auth.tenantId!, runId: r.run_id, taskId: r.task_id }, `approval.${decision}`,
        { approvalRequestId: id, by: auth.userId, comment: comment ?? null }, `approval.decided:${id}`);
      await this.audit.record(tx, {
        action: `approval.${decision}`, tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'approval_request', targetId: id,
        metadata: { runId: r.run_id, kind: r.kind }, client,
      });
      return r;
    });
    const signalled = await this.temporal.signalApproval(req.temporal_workflow_id, { approvalRequestId: id, decision });
    return { id, status: decision, signalled };
  }
}
