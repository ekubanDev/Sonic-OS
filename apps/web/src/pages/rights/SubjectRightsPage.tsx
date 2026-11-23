import { FormEvent, useState } from 'react';
import { Alert, Badge, Button, Card, Col, Container, Form, ListGroup, Modal, Row, Spinner, Table } from 'react-bootstrap';
import { Link, useParams } from 'react-router';
import { api } from '../../api/client';
import type { AgentAdvice, Clearance, Holder, IntendedUse, SubjectSummary } from '../../api/catalogue';
import { useAuth } from '../../auth/AuthContext';
import { ErrorAlert } from '../../components/ErrorAlert';
import { JsonView, StatusBadge, when } from '../agents/shared';
import { ClearanceBadge, ConfirmDialog, Disclaimer, Loading, newKey, pct, useLoad } from '../catalogue/shared';

const RIGHT_TYPES = ['composition', 'lyrics', 'recording', 'performance', 'artwork', 'video', 'likeness', 'other'];

/** Ownership and Contributors for one catalogue item, plus evaluation and the human clearance decision. */
export function SubjectRightsPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const subject = useLoad(() => api<SubjectSummary>(`/rights/subjects/${id}`), [id]);
  const clearance = useLoad(() => api<{ current: Clearance | null; latest: Clearance | null }>(`/rights/subjects/${id}/clearance`), [id]);
  const holders = useLoad(() => api<Holder[]>('/rights/holders'), []);
  const [claimOpen, setClaimOpen] = useState(false);
  const [verifyId, setVerifyId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reloadAll = () => { subject.reload(); clearance.reload(); };

  async function act(path: string) {
    setError(null);
    try { await api(path, { method: 'POST' }); reloadAll(); } catch (e) { setError(e); }
  }
  const s = subject.data;
  const latest = clearance.data?.latest ?? null;
  return (
    <Container className="py-4">
      <div className="mb-2"><Link to="/rights">← Rights registry</Link></div>
      <Loading data={s} error={subject.error}>
        {s && (
          <>
            <div className="d-flex justify-content-between align-items-start mb-3">
              <div><h1 className="h3 mb-1">{s.title}</h1><div className="small text-secondary">{s.kind} · rights revision {s.rightsRevision}</div></div>
              <div className="text-end"><div className="small text-secondary mb-1">Clearance</div><ClearanceBadge clearance={latest} /></div>
            </div>
            <Disclaimer />
            <ErrorAlert error={error} />

            <Card className="mb-3">
              <Card.Header className="d-flex justify-content-between align-items-center">Ownership claims
                {can('rights:write') && <Button size="sm" onClick={() => setClaimOpen(true)}>Add claim</Button>}</Card.Header>
              <Table responsive size="sm" className="mb-0 align-middle">
                <caption className="visually-hidden">Ownership claims</caption>
                <thead><tr><th scope="col">Right</th><th scope="col">Holder</th><th scope="col">Share</th><th scope="col">Basis</th><th scope="col">Status</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
                <tbody>
                  {s.claims.length === 0 && <tr><td colSpan={6} className="text-secondary">No claims recorded.</td></tr>}
                  {s.claims.map((c) => (
                    <tr key={c.id}><td>{c.rightType}</td><td>{c.holderName}</td><td>{pct(c.shareBp)}</td><td>{c.basis}</td><td><StatusBadge status={c.status} /></td>
                      <td className="text-nowrap">
                        {can('rights:review') && c.status === 'asserted' && <Button size="sm" variant="outline-success" className="me-1" onClick={() => setVerifyId(c.id)}>Verify</Button>}
                        {can('rights:review') && c.status === 'asserted' && <Button size="sm" variant="outline-danger" onClick={() => void act(`/rights/claims/${c.id}/reject`)}>Reject</Button>}
                      </td></tr>
                  ))}
                </tbody>
              </Table>
            </Card>

            <Row className="g-3 mb-3">
              <Col lg={6}><Card className="h-100"><Card.Header>Contributors</Card.Header>
                <ListGroup variant="flush">
                  {s.contributions.length === 0 && <ListGroup.Item className="text-secondary">None recorded.</ListGroup.Item>}
                  {s.contributions.map((c) => <ListGroup.Item key={c.id}>{c.holderName} — {c.role} <Badge bg="light" text="dark" className="border">{c.creationMode.replace('_', ' ')}</Badge></ListGroup.Item>)}
                </ListGroup></Card></Col>
              <Col lg={6}><Card className="h-100"><Card.Header>Royalty splits</Card.Header>
                <ListGroup variant="flush">
                  {s.splits.length === 0 && <ListGroup.Item className="text-secondary">No split sets.</ListGroup.Item>}
                  {s.splits.map((p) => <ListGroup.Item key={p.id}>v{p.version} {p.splitKind} <StatusBadge status={p.status} /><div className="small">{p.allocations.map((a) => `${a.holderName} ${pct(a.shareBp)}`).join(' · ')}</div></ListGroup.Item>)}
                </ListGroup></Card></Col>
            </Row>

            <Card className="mb-3"><Card.Header>Evidence</Card.Header>
              <Table responsive size="sm" className="mb-0"><caption className="visually-hidden">Evidence records</caption>
                <thead><tr><th scope="col">#</th><th scope="col">Kind</th><th scope="col">Title</th><th scope="col">SHA-256</th><th scope="col">Recorded</th></tr></thead>
                <tbody>{s.evidence.length === 0 ? <tr><td colSpan={5} className="text-secondary">No evidence attached.</td></tr> : s.evidence.map((e) => <tr key={e.id}><td>{e.seq}</td><td>{e.evidenceKind}</td><td>{e.title}</td><td><code>{e.contentSha256.slice(0, 12)}…</code></td><td>{when(e.createdAt)}</td></tr>)}</tbody>
              </Table></Card>

            <ClearancePanel subjectId={s.id} clearance={latest} onChanged={reloadAll} />
            <AgentReviewPanel subjectId={s.id} />
          </>
        )}
      </Loading>
      <ClaimModal show={claimOpen} subjectId={id!} holders={holders.data ?? []} onClose={() => setClaimOpen(false)} onDone={() => { setClaimOpen(false); reloadAll(); }} />
      <ConfirmDialog show={!!verifyId} title="Verify ownership claim" confirmLabel="Verify claim" variant="success"
        body={<p className="mb-0">Verifying records that you have reviewed the supporting evidence. Verified claims count toward clearance. Total verified shares per right cannot exceed 100%.</p>}
        onCancel={() => setVerifyId(null)} onConfirm={async () => { await api(`/rights/claims/${verifyId}/verify`, { method: 'POST' }); setVerifyId(null); reloadAll(); }} />
    </Container>
  );
}

function ClaimModal({ show, subjectId, holders, onClose, onDone }: { show: boolean; subjectId: string; holders: Holder[]; onClose: () => void; onDone: () => void }) {
  const [rightType, setRightType] = useState('composition');
  const [holderId, setHolderId] = useState('');
  const [percent, setPercent] = useState('100');
  const [basis, setBasis] = useState('authorship');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api('/rights/claims', { method: 'POST', body: { subjectId, rightType, holderId, shareBp: Math.round(Number(percent) * 100), basis } });
      onDone();
    } catch (err) { setError(err); } finally { setBusy(false); }
  }
  return (
    <Modal show={show} onHide={onClose} aria-labelledby="claim-title">
      <Form onSubmit={submit}>
        <Modal.Header closeButton><Modal.Title id="claim-title" as="h2" className="h5">Add ownership claim</Modal.Title></Modal.Header>
        <Modal.Body>
          <ErrorAlert error={error} />
          <Alert variant="secondary" className="small py-2">A new claim is only <em>asserted</em>. A reviewer must verify it against evidence before it counts.</Alert>
          <Form.Group className="mb-3" controlId="claim-right"><Form.Label>Right</Form.Label><Form.Select value={rightType} onChange={(e) => setRightType(e.target.value)}>{RIGHT_TYPES.map((r) => <option key={r}>{r}</option>)}</Form.Select></Form.Group>
          <Form.Group className="mb-3" controlId="claim-holder"><Form.Label>Holder</Form.Label>
            <Form.Select value={holderId} onChange={(e) => setHolderId(e.target.value)} required><option value="">Select…</option>{holders.map((h) => <option key={h.id} value={h.id}>{h.legalName}</option>)}</Form.Select></Form.Group>
          <Form.Group className="mb-3" controlId="claim-share"><Form.Label>Share (%)</Form.Label><Form.Control type="number" min={0.01} max={100} step={0.01} value={percent} onChange={(e) => setPercent(e.target.value)} required /></Form.Group>
          <Form.Group controlId="claim-basis"><Form.Label>Basis</Form.Label>
            <Form.Select value={basis} onChange={(e) => setBasis(e.target.value)}>{['authorship', 'assignment', 'work_for_hire', 'licence_in', 'commissioned', 'other'].map((b) => <option key={b}>{b}</option>)}</Form.Select></Form.Group>
        </Modal.Body>
        <Modal.Footer><Button variant="outline-secondary" onClick={onClose}>Cancel</Button><Button type="submit" disabled={busy || !holderId}>{busy && <Spinner size="sm" className="me-2" />}Add claim</Button></Modal.Footer>
      </Form>
    </Modal>
  );
}

const today = () => new Date().toISOString().slice(0, 10);

function ClearancePanel({ subjectId, clearance, onChanged }: { subjectId: string; clearance: Clearance | null; onChanged: () => void }) {
  const { can } = useAuth();
  const [uses, setUses] = useState('streaming');
  const [territories, setTerritories] = useState('WORLD');
  const [commercial, setCommercial] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [decision, setDecision] = useState<'approve' | 'reject' | 'request_evidence' | null>(null);

  async function evaluate(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    const intendedUse: IntendedUse = { uses: uses.split(',').map((x) => x.trim()).filter(Boolean), territories: territories.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean), from: today(), to: null, commercial };
    try {
      await api('/rights/clearances', { method: 'POST', headers: { 'Idempotency-Key': newKey() }, body: { subjectId, intendedUse } });
      onChanged();
    } catch (err) { setError(err); } finally { setBusy(false); }
  }
  return (
    <Card className="mb-3">
      <Card.Header>Rights clearance</Card.Header>
      <Card.Body>
        <ErrorAlert error={error} />
        {clearance ? (
          <>
            <p className="mb-2"><ClearanceBadge clearance={clearance} /> <span className="small text-secondary">policy {clearance.policyVersion} · evaluated {when(clearance.createdAt)}</span></p>
            <p>{clearance.explanation}</p>
            {clearance.findings.length > 0 && (
              <ListGroup className="mb-3">
                {clearance.findings.map((f, i) => (
                  <ListGroup.Item key={i}><Badge bg={f.severity === 'BLOCK' ? 'danger' : f.severity === 'REVIEW' ? 'warning' : 'secondary'} text={f.severity === 'REVIEW' ? 'dark' : undefined}>{f.severity}</Badge> <code>{f.code}</code> {f.message}</ListGroup.Item>
                ))}
              </ListGroup>
            )}
            {clearance.latestReview && <p className="small">Last human decision: <strong>{clearance.latestReview.decision.replace('_', ' ')}</strong> by {clearance.latestReview.reviewedByName ?? 'reviewer'} — {clearance.latestReview.comment ?? 'no comment'}</p>}
            {can('rights:review') && clearance.status === 'current' && clearance.outcome !== 'BLOCKED' && !clearance.humanApproved && (
              <div className="d-flex gap-2 mb-3">
                <Button variant="success" onClick={() => setDecision('approve')}>Approve</Button>
                <Button variant="outline-danger" onClick={() => setDecision('reject')}>Reject</Button>
                <Button variant="outline-secondary" onClick={() => setDecision('request_evidence')}>Request evidence</Button>
              </div>
            )}
            {clearance.outcome === 'BLOCKED' && <Alert variant="danger" className="py-2">Blocked items cannot be approved. Resolve the blocking findings and re-evaluate.</Alert>}
            <hr />
          </>
        ) : <p className="text-secondary">This item has not been evaluated yet.</p>}
        {can('rights:write') && (
          <Form onSubmit={evaluate}>
            <Row className="g-2 align-items-end">
              <Col md={4}><Form.Group controlId="eval-uses"><Form.Label>Intended uses</Form.Label><Form.Control value={uses} onChange={(e) => setUses(e.target.value)} /><Form.Text muted>Comma separated, e.g. streaming, sync</Form.Text></Form.Group></Col>
              <Col md={3}><Form.Group controlId="eval-terr"><Form.Label>Territories</Form.Label><Form.Control value={territories} onChange={(e) => setTerritories(e.target.value)} /></Form.Group></Col>
              <Col md={2}><Form.Check id="eval-commercial" label="Commercial" checked={commercial} onChange={(e) => setCommercial(e.target.checked)} /></Col>
              <Col md={3}><Button type="submit" variant="outline-primary" disabled={busy}>{busy && <Spinner size="sm" className="me-2" />}{clearance ? 'Re-evaluate' : 'Evaluate'}</Button></Col>
            </Row>
          </Form>
        )}
      </Card.Body>
      <ConfirmDialog show={!!decision} title={decision === 'approve' ? 'Approve clearance' : decision === 'reject' ? 'Reject clearance' : 'Request more evidence'}
        confirmLabel={decision === 'approve' ? 'Approve' : decision === 'reject' ? 'Reject' : 'Request evidence'} variant={decision === 'approve' ? 'success' : 'primary'}
        commentLabel={decision === 'approve' ? 'Comment (optional)' : 'Comment (required)'} commentRequired={decision !== 'approve'}
        body={<p className="mb-0">{decision === 'approve' ? 'Your approval is recorded against this exact evaluation. It becomes invalid automatically if rights data changes. It does not itself publish anything.' : 'Your decision is recorded in the audit trail.'}</p>}
        onCancel={() => setDecision(null)}
        onConfirm={async (comment) => { await api(`/rights/clearances/${clearance!.id}/review`, { method: 'POST', body: { decision, ...(comment ? { comment } : {}) } }); setDecision(null); onChanged(); }} />
    </Card>
  );
}

/** Advisory Rights Verifier output. Never changes rights data; shown with explicit labelling. */
function AgentReviewPanel({ subjectId }: { subjectId: string }) {
  const { can } = useAuth();
  const list = useLoad(() => (can('rights:read', 'agents:read') ? api<AgentAdvice[]>(`/rights/subjects/${subjectId}/agent-reviews`) : Promise.resolve([] as AgentAdvice[])), [subjectId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function start() {
    setBusy(true); setError(null);
    try { await api(`/rights/subjects/${subjectId}/agent-review`, { method: 'POST', headers: { 'Idempotency-Key': newKey() } }); list.reload(); } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return (
    <Card className="mb-3">
      <Card.Header className="d-flex justify-content-between align-items-center">Rights Verifier (AI, advisory only)
        {can('agents:run', 'rights:read') && <Button size="sm" variant="outline-primary" disabled={busy} onClick={() => void start()}>{busy && <Spinner size="sm" className="me-1" />}Request AI review</Button>}</Card.Header>
      <Card.Body>
        <ErrorAlert error={error} />
        <p className="small text-secondary">The agent reads recorded facts and can flag gaps. It cannot change ownership, approve a clearance or authorise a release.</p>
        {list.data?.length === 0 && <p className="text-secondary mb-0">No AI reviews yet.</p>}
        {list.data?.map((a) => (
          <div key={a.runId} className="mb-3">
            <div><Link to={`/agents/runs/${a.runId}`}>Run {a.runId.slice(0, 8)}</Link> <StatusBadge status={a.status} /> <span className="small text-secondary">{when(a.createdAt)}</span></div>
            {a.disagreesWithPolicy && <Alert variant="warning" className="py-1 my-2 small">The agent's view differs from the deterministic policy — a human should look.</Alert>}
            {a.invalidReferences && a.invalidReferences.length > 0 && <Alert variant="danger" className="py-1 my-2 small">The agent cited records that do not exist; treat this advice as unreliable.</Alert>}
            {a.advice != null && <JsonView value={a.advice} maxHeight={240} />}
          </div>
        ))}
      </Card.Body>
    </Card>
  );
}
