import { Injectable } from '@nestjs/common';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, Tx } from '../../database/database.service';
import { AgentRunsService } from '../agents/agent-runs.service';

export interface AgentOutput {
  recommendedOutcome: 'ELIGIBLE' | 'NEEDS_REVIEW' | 'BLOCKED';
  riskLevel: string;
  escalate: boolean;
  evidenceRefs: { type: string; id: string }[];
  [k: string]: unknown;
}

/** Which table (and subject column) proves a cited record exists FOR THIS subject. */
const REF_CHECKS: Record<string, (id: string, subjectId: string) => [string, unknown[]]> = {
  claim: (id, s) => ['SELECT 1 FROM ownership_claims WHERE id = $1 AND subject_id = $2', [id, s]],
  grant: (id, s) => ['SELECT 1 FROM rights_grants WHERE id = $1 AND subject_id = $2', [id, s]],
  contribution: (id, s) => ['SELECT 1 FROM creative_contributions WHERE id = $1 AND subject_id = $2', [id, s]],
  dispute: (id, s) => ['SELECT 1 FROM rights_disputes WHERE id = $1 AND subject_id = $2', [id, s]],
  sample: (id, s) => ['SELECT 1 FROM sample_declarations WHERE id = $1 AND subject_id = $2', [id, s]],
  provenance: (id, s) => ['SELECT 1 FROM generation_provenance WHERE id = $1 AND subject_id = $2', [id, s]],
  evidence: (id, s) => ['SELECT 1 FROM evidence_records WHERE id = $1 AND subject_id = $2', [id, s]],
  clearance: (id, s) => ['SELECT 1 FROM rights_clearances WHERE id = $1 AND subject_id = $2', [id, s]],
  originality_result: (id, s) => ['SELECT 1 FROM originality_results r JOIN originality_assessments a ON a.id = r.assessment_id WHERE r.id = $1 AND a.subject_id = $2', [id, s]],
  // Consents and agreements belong to holders, not a single subject: existence in the tenant is the check.
  consent: (id) => ['SELECT 1 FROM consent_records WHERE id = $1 AND $2::text IS NOT NULL', [id, 'x']],
  agreement: (id) => ['SELECT 1 FROM license_agreements WHERE id = $1 AND $2::text IS NOT NULL', [id, 'x']],
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Starts Rights Verifier runs and presents their ADVICE alongside the policy
 * engine's decision. The agent has read-only tools, so nothing here can change
 * rights data; this service only reads. Presentation rules:
 *  - the recommendation is always labelled advisory;
 *  - every cited record id is checked to really exist for the item (a model
 *    can hallucinate ids; those are flagged, not trusted);
 *  - a disagreement with the policy engine, an escalation, or a bad citation
 *    puts the item in front of a human (needsHumanAttention).
 */
@Injectable()
export class RightsVerifierService {
  constructor(private readonly db: DatabaseService, private readonly runs: AgentRunsService) {}

  /** Starts a verification run. Requires agents:run (route) and rights:read (the agent's own requirement, re-checked by the worker). */
  async start(auth: AuthContext, subjectId: string, idempotencyKey: string | null, client: ClientMeta) {
    const title = await this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const s = await tx.maybeOne<{ title: string }>(
        `SELECT COALESCE(w.title, rec.title, av.title, ma.name, ar.name) AS title FROM rights_subjects s LEFT JOIN musical_works w ON w.id = s.work_id LEFT JOIN recordings rec ON rec.id = s.recording_id
           LEFT JOIN audiovisual_works av ON av.id = s.audiovisual_work_id LEFT JOIN media_assets ma ON ma.id = s.media_asset_id LEFT JOIN artists ar ON ar.id = s.artist_id WHERE s.id = $1`, [subjectId]);
      if (!s) throw Errors.notFound('Rights subject');
      return s.title;
    });
    return this.runs.create(auth, {
      agentKey: 'rights_verifier',
      objective: `Assess the rights evidence for "${title.slice(0, 200)}" and recommend a clearance outcome.`,
      context: { subjectId },
    }, idempotencyKey, client);
  }

  async list(auth: AuthContext, subjectId: string) {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      if (!(await tx.maybeOne('SELECT 1 FROM rights_subjects WHERE id = $1', [subjectId]))) throw Errors.notFound('Rights subject');
      const rows = await tx.many<{ run_id: string; task_id: string; status: string; output: AgentOutput | null; created_at: Date; completed_at: Date | null; initiated_by: string; by_name: string; version: string }>(
        `SELECT r.id AS run_id, t.id AS task_id, r.status, t.output, r.created_at, r.completed_at, r.initiated_by, u.display_name AS by_name, v.version
           FROM agent_runs r JOIN agent_tasks t ON t.run_id = r.id AND t.purpose = 'single' JOIN agent_versions v ON v.id = t.agent_version_id
           JOIN agent_definitions d ON d.id = v.agent_id AND d.key = 'rights_verifier' JOIN users u ON u.id = r.initiated_by
          WHERE r.input -> 'context' ->> 'subjectId' = $1 ORDER BY r.created_at DESC LIMIT 20`, [subjectId]);
      const engine = await tx.maybeOne<{ id: string; outcome: string; status: string }>(
        'SELECT id, outcome, status FROM rights_clearances WHERE subject_id = $1 ORDER BY created_at DESC LIMIT 1', [subjectId]);

      return Promise.all(rows.map(async (r) => {
        const out = r.output;
        const refCheck = out ? await this.checkRefs(tx, subjectId, out.evidenceRefs ?? []) : { invalid: [] as { type: string; id: string }[] };
        const disagrees = !!(out && engine && engine.status === 'current' && out.recommendedOutcome !== engine.outcome);
        return {
          runId: r.run_id, taskId: r.task_id, status: r.status, agentVersion: r.version, startedBy: r.by_name, createdAt: r.created_at, completedAt: r.completed_at,
          advisoryOnly: true as const,
          assessment: out,
          invalidReferences: refCheck.invalid,
          policyEngine: engine ? { clearanceId: engine.id, outcome: engine.outcome, status: engine.status } : null,
          disagreesWithPolicy: disagrees,
          needsHumanAttention: !!out && (out.escalate || disagrees || refCheck.invalid.length > 0),
        };
      }));
    });
  }

  private async checkRefs(tx: Tx, subjectId: string, refs: { type: string; id: string }[]) {
    const invalid: { type: string; id: string }[] = [];
    for (const ref of refs.slice(0, 60)) {
      const check = REF_CHECKS[ref.type];
      if (!check || !UUID_RE.test(ref.id) || !(await tx.maybeOne(...check(ref.id, subjectId)))) invalid.push(ref);
    }
    return { invalid };
  }
}
