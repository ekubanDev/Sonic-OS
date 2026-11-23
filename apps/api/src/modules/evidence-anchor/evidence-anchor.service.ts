import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AuthContext } from '../../common/request-context';
import { AppConfigService } from '../../config/app-config.service';
import { DatabaseService, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { ANCHOR_STORE, AnchorStore } from './anchor-store';

type ChainType = 'workflow_events' | 'agent_execution_logs' | 'rights_evidence';

interface Candidate { tenant_id: string; chain_type: ChainType; chain_key: string; head_seq: string; head_hash: Buffer }

export type AnchorStatus =
  | 'consistent'          // the live chain still matches what was anchored outside the database
  | 'tampered'            // history at the anchored position differs from the external anchor
  | 'rows_missing'        // rows the anchor vouches for no longer exist
  | 'anchor_modified'     // the externally stored document no longer matches its recorded hash
  | 'anchor_missing'      // the external object cannot be found
  | 'link_broken';        // this anchor's recorded predecessor does not match the previous anchor

export interface AnchorDocument {
  v: 1; tenantId: string; chainType: ChainType; chainKey: string; headSeq: number; headHash: string;
  prevAnchor: { id: string; sha256: string } | null; anchoredAt: string;
}

/** Stable serialisation so the document hash is reproducible. */
const serialise = (d: AnchorDocument): Buffer => Buffer.from(JSON.stringify({
  v: d.v, tenantId: d.tenantId, chainType: d.chainType, chainKey: d.chainKey, headSeq: d.headSeq, headHash: d.headHash, prevAnchor: d.prevAnchor, anchoredAt: d.anchoredAt,
}), 'utf8');

/**
 * Anchors evidence-chain heads outside the database and verifies the live chains against them.
 * See database/017 for the threat this closes (a consistent rewrite of a whole chain).
 *
 * Safety rules:
 *  - a chain is verified BEFORE it is anchored: a chain that is already broken is never
 *    immortalised (it is reported instead);
 *  - the external object is written BEFORE the database row, so a database row never
 *    points at something that does not exist (a retry after a crash is idempotent: the
 *    key contains the head hash, and an existing anchor is not rewritten);
 *  - anchors contain hashes and ids only, never evidence content.
 */
@Injectable()
export class EvidenceAnchorService {
  private readonly logger = new Logger(EvidenceAnchorService.name);
  private ready?: Promise<void>;

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly config: AppConfigService,
    @Inject(ANCHOR_STORE) readonly store: AnchorStore,
  ) {}

  private ensureReady(): Promise<void> {
    this.ready ??= this.store.ensureReady().catch((e) => { this.ready = undefined; throw e; });
    return this.ready;
  }

  /** Anchors every chain whose head is new. Safe to run repeatedly and from several workers. */
  async anchorPending(limit = 100): Promise<{ anchored: number; skippedInvalid: { tenantId: string; chainType: string; chainKey: string }[] }> {
    await this.ensureReady();
    const candidates = await this.db.anonymous((tx) => tx.many<Candidate>('SELECT * FROM evidence_anchor_candidates($1)', [limit]));
    let anchored = 0;
    const skippedInvalid: { tenantId: string; chainType: string; chainKey: string }[] = [];
    for (const c of candidates) {
      try {
        const ok = await this.anchorOne(c);
        if (ok === 'anchored') anchored++;
        else if (ok === 'invalid') skippedInvalid.push({ tenantId: c.tenant_id, chainType: c.chain_type, chainKey: c.chain_key });
      } catch (e) {
        this.logger.warn(`anchoring ${c.chain_type}/${c.chain_key} failed: ${(e as Error).message}`);
      }
    }
    return { anchored, skippedInvalid };
  }

  private async anchorOne(c: Candidate): Promise<'anchored' | 'invalid' | 'skipped'> {
    const ctx = { tenantId: c.tenant_id };
    const prep = await this.db.withContext(ctx, async (tx) => {
      if (!(await this.chainIsValid(tx, c.chain_type, c.chain_key))) return null;
      const prev = await tx.maybeOne<{ id: string; anchor_sha256: Buffer }>(
        'SELECT id, anchor_sha256 FROM evidence_anchors WHERE chain_type = $1 AND chain_key = $2 ORDER BY head_seq DESC LIMIT 1', [c.chain_type, c.chain_key]);
      return { prev };
    });
    if (!prep) {
      this.logger.error(`evidence chain ${c.chain_type}/${c.chain_key} of tenant ${c.tenant_id} FAILED verification; not anchoring`);
      return 'invalid';
    }
    const doc: AnchorDocument = {
      v: 1, tenantId: c.tenant_id, chainType: c.chain_type, chainKey: c.chain_key, headSeq: Number(c.head_seq), headHash: c.head_hash.toString('hex'),
      prevAnchor: prep.prev ? { id: prep.prev.id, sha256: prep.prev.anchor_sha256.toString('hex') } : null, anchoredAt: new Date().toISOString(),
    };
    const body = serialise(doc);
    const digest = createHash('sha256').update(body).digest();
    const key = `anchors/t/${c.tenant_id}/${c.chain_type}/${c.chain_key}/${String(doc.headSeq).padStart(10, '0')}-${doc.headHash.slice(0, 16)}.json`;
    const retainUntil = new Date(Date.now() + this.config.get('ANCHOR_RETENTION_DAYS') * 86_400_000);
    const mode = this.config.get('ANCHOR_LOCK_MODE');

    // 1) external, write-once copy first
    const put = await this.store.put(key, body, retainUntil, mode);
    // 2) then the database record
    await this.db.withContext(ctx, async (tx) => {
      const n = await tx.exec(
        `INSERT INTO evidence_anchors (tenant_id, chain_type, chain_key, head_seq, head_hash, prev_anchor_id, prev_anchor_sha256, anchor_sha256, object_key, object_version_id, lock_mode, retain_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (tenant_id, chain_type, chain_key, head_seq) DO NOTHING`,
        [c.tenant_id, c.chain_type, c.chain_key, doc.headSeq, c.head_hash, prep.prev?.id ?? null, prep.prev?.anchor_sha256 ?? null, digest, key, put.versionId, mode, retainUntil]);
      if (n === 1) await this.audit.record(tx, { action: 'evidence.anchored', tenantId: c.tenant_id, targetType: c.chain_type, targetId: c.chain_key, metadata: { headSeq: doc.headSeq, objectKey: key, lockMode: mode } });
    });
    return 'anchored';
  }

  private async chainIsValid(tx: Tx, type: ChainType, key: string): Promise<boolean> {
    if (type === 'rights_evidence') return (await tx.one<{ valid: boolean }>('SELECT valid FROM verify_rights_evidence()')).valid;
    const rows = await tx.many<{ table_name: string; valid: boolean }>('SELECT table_name, valid FROM verify_run_evidence($1)', [key]);
    return rows.filter((r) => r.table_name === type).every((r) => r.valid);
  }

  /**
   * Verifies the tenant's recorded anchors against (a) the external write-once copy and
   * (b) the LIVE chains. Detects a history rewrite even when the rewritten chain is
   * internally consistent.
   */
  async verify(auth: AuthContext, limit = 200) {
    await this.ensureReady();
    const anchors = await this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) => tx.many<{
      id: string; chain_type: ChainType; chain_key: string; head_seq: string; head_hash: Buffer; prev_anchor_id: string | null; prev_anchor_sha256: Buffer | null;
      anchor_sha256: Buffer; object_key: string; object_version_id: string | null; anchored_at: Date; lock_mode: string; retain_until: Date;
    }>(
      `SELECT id, chain_type, chain_key, head_seq, head_hash, prev_anchor_id, prev_anchor_sha256, anchor_sha256, object_key, object_version_id, anchored_at, lock_mode, retain_until
         FROM evidence_anchors ORDER BY chain_type, chain_key, head_seq LIMIT $1`, [limit]));
    const results = [];
    const byChain = new Map<string, (typeof anchors)[number]>();
    for (const a of anchors) {
      const chainId = `${a.chain_type}:${a.chain_key}`;
      const prev = byChain.get(chainId);
      let status: AnchorStatus = 'consistent';
      const doc = await this.store.get(a.object_key, a.object_version_id);
      if (!doc) status = 'anchor_missing';
      else if (!createHash('sha256').update(doc).digest().equals(a.anchor_sha256)) status = 'anchor_modified';
      else if ((prev?.id ?? null) !== a.prev_anchor_id || (prev && !a.prev_anchor_sha256?.equals(prev.anchor_sha256))) status = 'link_broken';
      else {
        const live = await this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) => this.liveHash(tx, a.chain_type, a.chain_key, Number(a.head_seq)));
        status = live === undefined ? 'rows_missing' : live.equals(a.head_hash) ? 'consistent' : 'tampered';
      }
      byChain.set(chainId, a);
      results.push({
        id: a.id, chainType: a.chain_type, chainKey: a.chain_key, headSeq: Number(a.head_seq), headHash: a.head_hash.toString('hex'), status,
        anchoredAt: a.anchored_at, lockMode: a.lock_mode, retainUntil: a.retain_until, objectKey: a.object_key,
      });
    }
    return { valid: results.every((r) => r.status === 'consistent'), anchorsChecked: results.length, anchors: results };
  }

  async list(auth: AuthContext, limit = 100) {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) => tx.many(
      `SELECT id, chain_type AS "chainType", chain_key AS "chainKey", head_seq::int AS "headSeq", encode(head_hash, 'hex') AS "headHash", lock_mode AS "lockMode",
              retain_until AS "retainUntil", anchored_at AS "anchoredAt", object_key AS "objectKey" FROM evidence_anchors ORDER BY anchored_at DESC LIMIT $1`, [limit]));
  }

  /** The hash currently stored at an anchored position, or undefined if that row no longer exists. */
  private async liveHash(tx: Tx, type: ChainType, key: string, seq: number): Promise<Buffer | undefined> {
    const row = type === 'rights_evidence'
      ? await tx.maybeOne<{ hash: Buffer }>('SELECT hash FROM evidence_records WHERE tenant_id = app_current_tenant_id() AND seq = $1', [seq])
      : await tx.maybeOne<{ hash: Buffer }>(`SELECT hash FROM ${type === 'workflow_events' ? 'workflow_events' : 'agent_execution_logs'} WHERE run_id = $1 AND seq = $2`, [key, seq]);
    return row?.hash;
  }
}
