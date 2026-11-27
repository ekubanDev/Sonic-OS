import { Injectable, Logger } from '@nestjs/common';
import { Tx, DatabaseService } from '../../database/database.service';

interface OutboxRow {
  id: string; tenant_id: string; event_type: string; aggregate_type: string; aggregate_id: string | null;
  payload: Record<string, unknown>; dedupe_key: string; attempts: number;
}
interface NotificationDraft { kind: string; severity: 'info' | 'warning' | 'critical'; title: string; body: string; link: string | null }

const MAX_ATTEMPTS = 8;
const LEASE_SECONDS = 60;

const REASON_COPY: Record<string, string> = {
  rights_changed: 'Rights data for one of its recordings or compositions changed, so the clearance it was authorized under is out of date.',
  clearance_superseded: 'The clearance it was authorized under was replaced by a new evaluation.',
  approval_withdrawn: 'A reviewer withdrew approval of one of the clearances it was authorized under.',
  migration_unverified: 'Its original authorization could not be tied to current clearances.',
};

/**
 * Maps an event to a notification. Pure, so it is unit-testable. Unknown event types return null:
 * this consumer ignores events it does not understand (other consumers may handle them).
 * Payloads hold identifiers and short reasons only; nothing here includes rights evidence content.
 */
export function notificationFor(e: Pick<OutboxRow, 'event_type' | 'payload'>): NotificationDraft | null {
  const p = e.payload as { title?: string; reason?: string; newStatus?: string; remediation?: boolean };
  const title = String(p.title ?? 'A release').slice(0, 200);
  switch (e.event_type) {
    case 'release.authorization_invalidated':
      return p.remediation
        ? { kind: e.event_type, severity: 'critical', title: `Remediation needed: "${title}"`, body: `${REASON_COPY[p.reason ?? ''] ?? 'Its legal basis is no longer valid.'} It had already been used commercially. Review it, withdraw it downstream if needed, and re-clear and re-authorize before any further use.`, link: null }
        : { kind: e.event_type, severity: 'warning', title: `Release suspended: "${title}"`, body: `${REASON_COPY[p.reason ?? ''] ?? 'Its legal basis is no longer valid.'} It cannot be used commercially until it is cleared again and re-authorized by a person.`, link: null };
    case 'release.authorized':
      return { kind: e.event_type, severity: 'info', title: 'Release authorized', body: 'A release was authorized by a person. Nothing is distributed automatically.', link: null };
    case 'release.remediation_resolved':
      return { kind: e.event_type, severity: 'info', title: 'Release remediation resolved', body: 'A remediation was closed. The release stays suspended until it is cleared again and re-authorized.', link: null };
    case 'production.plan_awaiting_approval':
      return { kind: e.event_type, severity: 'info', title: `Production plan awaiting approval: "${title}"`, body: 'A production plan is ready. Review its provider, estimated cost and maximum exposure; nothing is spent until a person approves it.', link: null };
    case 'production.awaiting_final_approval':
      return { kind: e.event_type, severity: 'info', title: `Production ready for review: "${title}"`, body: 'Generated audio, quality checks and the rights review are ready. A person must choose a variant and give final approval before it is added to the catalogue.', link: null };
    case 'production.completed':
      return { kind: e.event_type, severity: 'info', title: `Production completed: "${title}"`, body: 'The approved result was registered in the catalogue as a draft. It has no rights clearance yet.', link: null };
    case 'production.needs_revision':
      return { kind: e.event_type, severity: 'warning', title: `Production needs revision: "${title}"`, body: String((e.payload as { reason?: string }).reason ?? 'The production was sent back for revision.').slice(0, 500), link: null };
    case 'production.failed':
      return { kind: e.event_type, severity: 'critical', title: `Production failed: "${title}"`, body: String((e.payload as { reason?: string }).reason ?? 'The production stopped.').slice(0, 500), link: null };
    case 'production.cancelled':
      return { kind: e.event_type, severity: 'info', title: `Production cancelled: "${title}"`, body: 'The production was cancelled. Provider jobs were stopped where possible and unspent budget was released.', link: null };
    default:
      return null;
  }
}

/**
 * At-least-once delivery of outbox events to the in-app notification consumer.
 *
 * Exactly-once EFFECT comes from idempotency: notifications are unique per event, and the
 * notification insert and the "delivered" mark commit in one transaction. A crash before that
 * commit means the lease expires and the event is delivered again, which is harmless.
 */
@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);
  constructor(private readonly db: DatabaseService) {}

  async dispatch(limit = 50): Promise<{ delivered: number; failed: number }> {
    const events = await this.db.anonymous((tx) => tx.many<OutboxRow>('SELECT * FROM outbox_claim($1, $2)', [limit, LEASE_SECONDS]));
    let delivered = 0;
    let failed = 0;
    for (const e of events) {
      try {
        await this.db.withContext({ tenantId: e.tenant_id }, async (tx) => {
          await this.deliver(tx, e);
          await tx.exec('SELECT outbox_complete($1)', [e.id]);
        });
        delivered++;
      } catch (err) {
        failed++;
        this.logger.warn(`outbox event ${e.id} (${e.event_type}) attempt ${e.attempts} failed: ${(err as Error).message}`);
        await this.db.anonymous((tx) => tx.exec('SELECT outbox_fail($1, $2, $3)', [e.id, (err as Error).message, MAX_ATTEMPTS])).catch(() => undefined);
      }
    }
    return { delivered, failed };
  }

  private async deliver(tx: Tx, e: OutboxRow): Promise<void> {
    const n = notificationFor(e);
    if (!n) return;
    await tx.exec(
      `INSERT INTO notifications (tenant_id, outbox_event_id, kind, severity, title, body, link) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, outbox_event_id) DO NOTHING`,
      [e.tenant_id, e.id, n.kind, n.severity, n.title, n.body, n.link]);
  }
}
