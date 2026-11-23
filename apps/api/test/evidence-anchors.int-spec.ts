/** External evidence anchoring against real MinIO (Object Lock) + Postgres. */
import { createHash, randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { ANCHOR_STORE, S3AnchorStore } from '../src/modules/evidence-anchor/anchor-store';
import { EvidenceAnchorService } from '../src/modules/evidence-anchor/evidence-anchor.service';
import { agentHarness, waitForRun } from './support/agents';
import { bearer, createTestApp, Session, signUp, TestApp } from './support/app';
import { authFor } from './support/auth';
import { ownerPool } from './support/db';

describe('Evidence anchoring (integration, real Object Lock bucket)', () => {
  let t: TestApp;
  let owner: Pool;
  const h = agentHarness(() => t);
  let me: Session;
  let tenantId: string;
  let svc: EvidenceAnchorService;
  let runId: string;

  const mine = async () => (await t.http.get('/api/v1/evidence-anchors').set(...bearer(me)).expect(200)).body as { chainType: string; chainKey: string; headSeq: number; objectKey: string }[];
  const verify = async (s = me) => (await t.http.get('/api/v1/evidence-anchors/verify').set(...bearer(s)).expect(200)).body;
  const addEvidence = () => owner.query("INSERT INTO evidence_records (tenant_id, evidence_kind, title, content_sha256) VALUES ($1, 'other', 'doc', $2)", [tenantId, createHash('sha256').update(randomBytes(8)).digest()]);

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
    await h.startWorker();
    me = await signUp(t, 'anchorowner', 'Anchor Org');
    tenantId = (await authFor(t, me)).tenantId;
    svc = t.app.get(EvidenceAnchorService);
    await t.http.put('/api/v1/agent-budget').set(...bearer(me)).send({ monthlyLimitUsd: 100, perRunLimitUsd: 50, approvalThresholdUsd: 50 }).expect(200);
    const created = await t.http.post('/api/v1/agent-runs').set(...bearer(me)).send({ agentKey: 'market_scout', objective: 'anchor me' }).expect(201);
    runId = created.body.id;
    await waitForRun(t, me, runId, undefined, 40_000);
    await addEvidence();
    await addEvidence();
  }, 90_000);
  afterAll(async () => {
    await h.stopWorker();
    await owner.end();
    await t.close();
    await h.shutdownRuntime();
  });

  it('anchors the terminal run chains and the tenant rights chain, idempotently', async () => {
    const first = await svc.anchorPending(500);
    expect(first.anchored).toBeGreaterThanOrEqual(3);
    const list = await mine();
    expect(list.map((a) => a.chainType).sort()).toEqual(expect.arrayContaining(['agent_execution_logs', 'rights_evidence', 'workflow_events']));
    expect(list.find((a) => a.chainType === 'workflow_events')!.chainKey).toBe(runId);
    const before = (await mine()).length;
    await svc.anchorPending(500);
    expect((await mine()).length).toBe(before);
    expect(await verify()).toMatchObject({ valid: true });
  });

  it('anchor documents hold hashes and identifiers only, never evidence content', async () => {
    const a = (await mine()).find((x) => x.chainType === 'rights_evidence')!;
    const body = (await svc.store.get(a.objectKey, null))!.toString('utf8');
    expect(Object.keys(JSON.parse(body)).sort()).toEqual(['anchoredAt', 'chainKey', 'chainType', 'headHash', 'headSeq', 'prevAnchor', 'tenantId', 'v']);
    expect(body).not.toMatch(/"title"|doc/);
  });

  it('a new head produces a new anchor linked to the previous one', async () => {
    await addEvidence();
    await svc.anchorPending(500);
    const rights = (await mine()).filter((a) => a.chainType === 'rights_evidence').sort((a, b) => a.headSeq - b.headSeq);
    expect(rights.length).toBe(2);
    const doc = JSON.parse((await svc.store.get(rights[1].objectKey, null))!.toString('utf8'));
    expect(doc.prevAnchor).toEqual(expect.objectContaining({ id: expect.any(String), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }));
    expect(await verify()).toMatchObject({ valid: true });
  });

  it('Object Lock refuses deletion of an anchored version', async () => {
    const a = (await owner.query('SELECT object_key, object_version_id FROM evidence_anchors WHERE tenant_id = $1 LIMIT 1', [tenantId])).rows[0];
    const store = t.app.get<S3AnchorStore>(ANCHOR_STORE);
    await expect(store.deleteVersion(a.object_key, a.object_version_id)).rejects.toThrow();
    expect(await store.exists(a.object_key)).toBe(true);
  });

  it('detects a CONSISTENT rewrite of history that the internal chain check cannot see', async () => {
    const before = (await owner.query("SELECT seq, hash FROM evidence_records WHERE tenant_id = $1 ORDER BY seq", [tenantId])).rows;
    // Privileged attacker rewrites record 1 AND recomputes every later hash, so the chain is internally valid.
    await owner.query('BEGIN');
    await owner.query("ALTER TABLE evidence_records DISABLE TRIGGER USER");
    await owner.query("UPDATE evidence_records SET title = 'forged' WHERE tenant_id = $1 AND seq = 1", [tenantId]);
    // recompute chain using the same canonical function the verifier uses
    await owner.query(
      `DO $$ DECLARE r RECORD; prev BYTEA := NULL; BEGIN
         FOR r IN SELECT * FROM evidence_records WHERE tenant_id = '${tenantId}' ORDER BY seq LOOP
           UPDATE evidence_records SET prev_hash = prev, hash = digest(COALESCE(prev, ''::bytea) || evidence_canonical(to_jsonb(r) , r.created_at), 'sha256') WHERE id = r.id;
           SELECT hash INTO prev FROM evidence_records WHERE id = r.id;
         END LOOP; END $$`);
    await owner.query("ALTER TABLE evidence_records ENABLE TRIGGER USER");
    await owner.query('COMMIT');
    const after = (await owner.query("SELECT seq, hash FROM evidence_records WHERE tenant_id = $1 ORDER BY seq", [tenantId])).rows;
    expect(after.some((r, i) => !r.hash.equals(before[i].hash))).toBe(true);
    const v = await verify();
    expect(v.valid).toBe(false);
    expect(v.anchors.some((a: { status: string }) => a.status === 'tampered')).toBe(true);
  });

  it('a chain that already fails verification is reported and never anchored', async () => {
    const rightsCount = async () => (await mine()).filter((a) => a.chainType === 'rights_evidence').length;
    await addEvidence(); // moves the head so the chain becomes a candidate again
    await owner.query("UPDATE evidence_records SET title = 'corrupt' WHERE tenant_id = $1 AND seq = 2", [tenantId]); // breaks the hash chain
    const before = await rightsCount();
    const r = await svc.anchorPending(500);
    expect(r.skippedInvalid.some((x) => x.tenantId === tenantId && x.chainType === 'rights_evidence')).toBe(true);
    expect(await rightsCount()).toBe(before);
  });

  it('anchors are tenant-isolated', async () => {
    const other = await signUp(t, 'anchorother', 'Other Org');
    expect(await mine()).not.toEqual([]);
    expect((await t.http.get('/api/v1/evidence-anchors').set(...bearer(other)).expect(200)).body).toEqual([]);
    expect(await verify(other)).toMatchObject({ valid: true, anchorsChecked: 0 });
  });
});
