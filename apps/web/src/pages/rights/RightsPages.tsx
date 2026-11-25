import { FormEvent, useState } from 'react';
import { Alert, Badge, Button, Card, Col, Container, Form, Modal, Row, Spinner, Tab, Table, Tabs } from 'react-bootstrap';
import { Link, useNavigate, useParams } from 'react-router';
import { api } from '../../api/client';
import type { Claim, Dispute, Holder, OriginalityAssessment, QueuedClearance, Recording, SubjectSummary, Work } from '../../api/catalogue';
import { useAuth } from '../../auth/AuthContext';
import { ErrorAlert } from '../../components/ErrorAlert';
import { JsonView, StatusBadge, when } from '../agents/shared';
import { ClearanceBadge, ConfirmDialog, Disclaimer, Loading, NOT_LEGAL_ADVICE, pct, shortId, useLoad } from '../catalogue/shared';

/** Rights registry: rights holders and every ownership claim in the workspace. */
export function RightsRegistryPage() {
  const { can, me } = useAuth();
  const holders = useLoad(() => api<Holder[]>('/rights/holders'), [me?.tenant?.id]);
  const claims = useLoad(() => api<(Claim & { subjectId: string })[]>('/rights/claims'), [me?.tenant?.id]);
  const [show, setShow] = useState(false);
  return (
    <Container className="py-4">
      <div className="d-flex justify-content-between align-items-center mb-3">
        <h1 className="h3 mb-0">Rights registry</h1>
        {can('rights:write') && <Button onClick={() => setShow(true)}>New rights holder</Button>}
      </div>
      <Tabs defaultActiveKey="claims" className="mb-3">
        <Tab eventKey="claims" title="Ownership claims">
          <Loading data={claims.data} error={claims.error}>
            <Table responsive hover className="align-middle">
              <caption className="visually-hidden">Ownership claims</caption>
              <thead><tr><th scope="col">Right</th><th scope="col">Holder</th><th scope="col">Share</th><th scope="col">Status</th><th scope="col">Item</th></tr></thead>
              <tbody>
                {claims.data?.length === 0 && <tr><td colSpan={5} className="text-secondary">No claims recorded.</td></tr>}
                {claims.data?.map((c) => (
                  <tr key={c.id}><td>{c.rightType}</td><td>{c.holderName}</td><td>{pct(c.shareBp)}</td><td><StatusBadge status={c.status} /></td><td><Link to={`/rights/subjects/${c.subjectId}`}>{shortId(c.subjectId)}</Link></td></tr>
                ))}
              </tbody>
            </Table>
          </Loading>
        </Tab>
        <Tab eventKey="holders" title="Rights holders">
          <Loading data={holders.data} error={holders.error}>
            <Table responsive hover className="align-middle">
              <caption className="visually-hidden">Rights holders</caption>
              <thead><tr><th scope="col">Legal name</th><th scope="col">Type</th><th scope="col">Country</th><th scope="col">Status</th></tr></thead>
              <tbody>
                {holders.data?.length === 0 && <tr><td colSpan={4} className="text-secondary">No holders yet.</td></tr>}
                {holders.data?.map((h) => (
                  <tr key={h.id}><td>{h.legalName} {h.isSelf && <Badge bg="info" text="dark">This workspace</Badge>}</td><td>{h.holderType}</td><td>{h.country ?? '—'}</td><td><StatusBadge status={h.status} /></td></tr>
                ))}
              </tbody>
            </Table>
          </Loading>
        </Tab>
      </Tabs>
      <NewHolder show={show} onClose={() => setShow(false)} onDone={() => { setShow(false); holders.reload(); }} />
    </Container>
  );
}

function NewHolder({ show, onClose, onDone }: { show: boolean; onClose: () => void; onDone: () => void }) {
  const [legalName, setName] = useState('');
  const [holderType, setType] = useState('person');
  const [country, setCountry] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api('/rights/holders', { method: 'POST', body: { holderType, legalName, ...(country ? { country: country.toUpperCase() } : {}) } });
      setName(''); setCountry('');
      onDone();
    } catch (err) { setError(err); } finally { setBusy(false); }
  }
  return (
    <Modal show={show} onHide={onClose} aria-labelledby="holder-title">
      <Form onSubmit={submit}>
        <Modal.Header closeButton><Modal.Title id="holder-title" as="h2" className="h5">New rights holder</Modal.Title></Modal.Header>
        <Modal.Body>
          <ErrorAlert error={error} />
          <Form.Group className="mb-3" controlId="holder-name"><Form.Label>Legal name</Form.Label><Form.Control value={legalName} onChange={(e) => setName(e.target.value)} required maxLength={300} /></Form.Group>
          <Form.Group className="mb-3" controlId="holder-type"><Form.Label>Type</Form.Label><Form.Select value={holderType} onChange={(e) => setType(e.target.value)}>{['person', 'company', 'collective', 'estate'].map((t) => <option key={t}>{t}</option>)}</Form.Select></Form.Group>
          <Form.Group controlId="holder-country"><Form.Label>Country (ISO code)</Form.Label><Form.Control value={country} onChange={(e) => setCountry(e.target.value)} maxLength={2} pattern="[A-Za-z]{2}" /></Form.Group>
        </Modal.Body>
        <Modal.Footer><Button variant="outline-secondary" onClick={onClose}>Cancel</Button><Button type="submit" disabled={busy || !legalName.trim()}>{busy && <Spinner size="sm" className="me-2" />}Create</Button></Modal.Footer>
      </Form>
    </Modal>
  );
}

/** Clearance review queue: stale items need re-evaluation; others need a human decision. */
export function ClearanceQueuePage() {
  const { can, me } = useAuth();
  const { data, error, reload } = useLoad(() => api<QueuedClearance[]>('/rights/clearances'), [me?.tenant?.id]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  async function reevaluate() {
    setBusy(true); setErr(null);
    try { await api('/rights/clearances/reevaluate', { method: 'POST' }); reload(); } catch (e) { setErr(e); } finally { setBusy(false); }
  }
  return (
    <Container className="py-4">
      <div className="d-flex justify-content-between align-items-center mb-3">
        <h1 className="h3 mb-0">Clearance review queue</h1>
        {can('rights:write') && <Button variant="outline-primary" disabled={busy} onClick={() => void reevaluate()}>{busy && <Spinner size="sm" className="me-2" />}Re-evaluate out-of-date items</Button>}
      </div>
      <Disclaimer />
      <ErrorAlert error={err} />
      <Loading data={data} error={error}>
        <Table responsive hover className="align-middle">
          <caption className="visually-hidden">Clearances awaiting action</caption>
          <thead><tr><th scope="col">Item</th><th scope="col">Status</th><th scope="col">Findings</th><th scope="col">Evaluated</th><th scope="col"><span className="visually-hidden">Open</span></th></tr></thead>
          <tbody>
            {data?.length === 0 && <tr><td colSpan={5} className="text-secondary">Nothing is waiting for review.</td></tr>}
            {data?.map((c) => (
              <tr key={c.id}>
                <td>{c.subjectTitle} <span className="small text-secondary">({c.subjectKind})</span></td>
                <td><ClearanceBadge clearance={c} /></td>
                <td className="small">{c.findings.filter((f) => f.severity !== 'INFO').length} to look at</td>
                <td className="small">{when(c.createdAt)}</td>
                <td><Link to={`/rights/subjects/${c.subjectId}`}>Review</Link></td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Loading>
    </Container>
  );
}

type DisputeRow = Dispute & { subjectId: string; subjectTitle: string };

/** Rights disputes: open and resolved. An open dispute blocks clearance. */
export function DisputesPage() {
  const { can, me } = useAuth();
  const [status, setStatus] = useState('open');
  const { data, error, reload } = useLoad(() => api<DisputeRow[]>(`/rights/disputes${status ? `?status=${status}` : ''}`), [status, me?.tenant?.id]);
  const [resolving, setResolving] = useState<{ d: DisputeRow; outcome: 'resolved' | 'dismissed' } | null>(null);
  return (
    <Container className="py-4">
      <h1 className="h3 mb-3">Rights disputes</h1>
      <Alert variant="secondary" className="small py-2">While a dispute is open, the affected item is blocked from clearance.</Alert>
      <Form.Group className="mb-3" controlId="dispute-status" style={{ maxWidth: 240 }}>
        <Form.Label>Status</Form.Label>
        <Form.Select value={status} onChange={(e) => setStatus(e.target.value)}><option value="open">Open</option><option value="under_review">Under review</option><option value="resolved">Resolved</option><option value="dismissed">Dismissed</option><option value="">All</option></Form.Select>
      </Form.Group>
      <Loading data={data} error={error}>
        <Table responsive hover className="align-middle">
          <caption className="visually-hidden">Disputes</caption>
          <thead><tr><th scope="col">Item</th><th scope="col">Reason</th><th scope="col">Status</th><th scope="col">Opened</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
          <tbody>
            {data?.length === 0 && <tr><td colSpan={5} className="text-secondary">No disputes.</td></tr>}
            {data?.map((d) => (
              <tr key={d.id}>
                <td><Link to={`/rights/subjects/${d.subjectId}`}>{d.subjectTitle}</Link></td><td style={{ maxWidth: 420 }}>{d.reason}{d.resolution && <div className="small text-secondary">Resolution: {d.resolution}</div>}</td>
                <td><StatusBadge status={d.status} /></td><td className="small">{when(d.openedAt)}</td>
                <td className="text-nowrap">{can('rights:review') && (d.status === 'open' || d.status === 'under_review') && <>
                  <Button size="sm" variant="outline-success" className="me-1" onClick={() => setResolving({ d, outcome: 'resolved' })}>Resolve</Button>
                  <Button size="sm" variant="outline-secondary" onClick={() => setResolving({ d, outcome: 'dismissed' })}>Dismiss</Button></>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Loading>
      <ConfirmDialog show={!!resolving} title={resolving?.outcome === 'resolved' ? 'Resolve dispute' : 'Dismiss dispute'} confirmLabel={resolving?.outcome === 'resolved' ? 'Resolve' : 'Dismiss'}
        commentLabel="Resolution (required)" commentRequired
        body={<p className="mb-0">Resolving a dispute lifts the clearance block on the next evaluation. The resolution is recorded in the audit trail.</p>}
        onCancel={() => setResolving(null)}
        onConfirm={async (resolution) => { await api(`/rights/disputes/${resolving!.d.id}/resolve`, { method: 'POST', body: { status: resolving!.outcome, resolution } }); setResolving(null); reload(); }} />
    </Container>
  );
}

/** Mirrors the database CHECK on originality_results.finding. There is deliberately no "original" or "cleared" value. */
const FINDING_COPY: Record<string, string> = {
  match_found: 'Match found — needs human review',
  high_similarity: 'High similarity to a reference item — needs human review',
  moderate_similarity: 'Moderate similarity to a reference item — worth a look',
  no_match_found_in_corpus: 'No match found in the reference collection that was checked (not a finding of originality)',
  inconclusive: 'Inconclusive',
  not_run: 'Not run — required reference data or tooling is not available',
  inconsistency: 'Inconsistency in the recorded information',
  requirement_unmet: 'A requirement is not met',
  ok: 'Consistent with the recorded information',
};
const ADVERSE = new Set(['match_found', 'high_similarity', 'moderate_similarity', 'inconsistency', 'requirement_unmet']);

/** Originality assessments. Results describe what was checked, never that something "is original". */
export function OriginalityPage() {
  const { can, me } = useAuth();
  const list = useLoad(() => api<OriginalityAssessment[]>('/originality/assessments'), [me?.tenant?.id]);
  const [open, setOpen] = useState<string | null>(null);
  const detail = useLoad(() => (open ? api<OriginalityAssessment>(`/originality/assessments/${open}`) : Promise.resolve(null)), [open]);
  const [subjectId, setSubjectId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function run(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await api('/originality/assessments', { method: 'POST', headers: { 'Idempotency-Key': `web-${crypto.randomUUID()}` }, body: { subjectId } }); setSubjectId(''); list.reload(); } catch (err) { setError(err); } finally { setBusy(false); }
  }
  return (
    <Container className="py-4">
      <h1 className="h3 mb-3">Originality assessments</h1>
      <Alert variant="warning" className="small py-2"><strong>Not a finding of originality.</strong> {NOT_LEGAL_ADVICE} Each result lists the reference collections it was checked against; anything outside them was not checked.</Alert>
      {can('originality:run') && (
        <Form onSubmit={run} className="d-flex gap-2 align-items-end mb-3">
          <Form.Group controlId="orig-subject" className="flex-grow-1" style={{ maxWidth: 420 }}><Form.Label>Rights item id</Form.Label><Form.Control value={subjectId} onChange={(e) => setSubjectId(e.target.value)} placeholder="UUID from the item's rights page" pattern="[0-9a-fA-F-]{36}" required /></Form.Group>
          <Button type="submit" disabled={busy}>{busy && <Spinner size="sm" className="me-2" />}Run assessment</Button>
        </Form>
      )}
      <ErrorAlert error={error} />
      <Row className="g-3">
        <Col lg={6}>
          <Loading data={list.data} error={list.error}>
            <Table responsive hover className="align-middle">
              <caption className="visually-hidden">Assessments</caption>
              <thead><tr><th scope="col">Item</th><th scope="col">Status</th><th scope="col">Run</th></tr></thead>
              <tbody>
                {list.data?.length === 0 && <tr><td colSpan={3} className="text-secondary">No assessments yet.</td></tr>}
                {list.data?.map((a) => (
                  <tr key={a.id}><td><Button variant="link" className="p-0" onClick={() => setOpen(a.id)}>{shortId(a.subjectId)}</Button></td><td><StatusBadge status={a.status} />{a.stale && <Badge bg="warning" text="dark" className="ms-1">out of date</Badge>}</td><td className="small">{when(a.createdAt)}</td></tr>
                ))}
              </tbody>
            </Table>
          </Loading>
        </Col>
        <Col lg={6}>
          {detail.data && (
            <Card><Card.Header>Assessment {shortId(detail.data.id)} {detail.data.stale && <Badge bg="warning" text="dark">out of date — rights changed since</Badge>}</Card.Header>
              <Card.Body>
                {detail.data.results?.map((r) => (
                  <div key={r.id} className="mb-3">
                    <div><strong>{r.method}</strong> <span className="small text-secondary">v{r.methodVersion}</span> <Badge bg={r.finding === 'not_run' ? 'secondary' : ADVERSE.has(r.finding) ? 'warning' : 'light'} text="dark" className="border">{FINDING_COPY[r.finding] ?? r.finding}</Badge></div>
                    <div className="small">{r.summary}</div>
                    <div className="small text-secondary">Checked against: {r.referenceCorpusLabel}</div>
                  </div>
                ))}
              </Card.Body></Card>
          )}
        </Col>
      </Row>
    </Container>
  );
}

/** Provenance Explorer: how an item was made (AI model, licence terms, human involvement) and the evidence trail. */
export function ProvenanceExplorerPage() {
  const params = useParams();
  const nav = useNavigate();
  const { me } = useAuth();
  const recs = useLoad(() => api<Recording[]>('/catalogue/recordings'), [me?.tenant?.id]);
  const works = useLoad(() => api<Work[]>('/catalogue/works'), [me?.tenant?.id]);
  const subjectId = params.subjectId;
  const subject = useLoad(() => (subjectId ? api<SubjectSummary>(`/rights/subjects/${subjectId}`) : Promise.resolve(null)), [subjectId]);
  const chain = useLoad(() => api<{ valid: boolean; rowsChecked?: number; firstInvalidSeq?: number | null }>('/rights/evidence-chain'), [me?.tenant?.id]);
  const [error, setError] = useState<unknown>(null);
  async function pick(value: string) {
    if (!value) return;
    const [kind, entityId] = value.split(':');
    try { const s = await api<{ id: string }>('/rights/subjects', { method: 'POST', body: { kind, entityId } }); nav(`/rights/provenance/${s.id}`); } catch (e) { setError(e); }
  }
  return (
    <Container className="py-4">
      <h1 className="h3 mb-3">Provenance explorer</h1>
      <ErrorAlert error={error} />
      <Form.Group className="mb-3" controlId="prov-pick" style={{ maxWidth: 420 }}>
        <Form.Label>Item</Form.Label>
        <Form.Select value="" onChange={(e) => void pick(e.target.value)}>
          <option value="">Choose a recording or composition…</option>
          {recs.data?.map((r) => <option key={r.id} value={`recording:${r.id}`}>Recording — {r.title}</option>)}
          {works.data?.map((w) => <option key={w.id} value={`work:${w.id}`}>Composition — {w.title}</option>)}
        </Form.Select>
      </Form.Group>
      {chain.data && (chain.data.valid
        ? <Alert variant="success" className="py-2 small">Rights evidence chain verified (hash chain intact{chain.data.rowsChecked != null ? `, ${chain.data.rowsChecked} records` : ''}).</Alert>
        : <Alert variant="danger" className="py-2 small">Rights evidence chain FAILED verification{chain.data.firstInvalidSeq != null ? ` at record ${chain.data.firstInvalidSeq}` : ''}. Treat evidence as untrusted and escalate.</Alert>)}
      {subject.data && (
        <>
          <h2 className="h5">{subject.data.title}</h2>
          {subject.data.provenance.length === 0 && <p className="text-secondary">No generation provenance recorded for this item.</p>}
          {subject.data.provenance.map((p) => (
            <Card key={p.id} className="mb-3">
              <Card.Header>{p.provider} / {p.modelName}{p.modelVersion ? ` ${p.modelVersion}` : ''} <span className="small text-secondary">{when(p.generatedAt)}</span></Card.Header>
              <Card.Body>
                <dl className="row mb-2 small">
                  <dt className="col-sm-3">Human involvement</dt><dd className="col-sm-9">{p.humanInvolvement}</dd>
                  <dt className="col-sm-3">Model licence</dt><dd className="col-sm-9">{p.licenseName ?? 'No licence recorded'}</dd>
                  <dt className="col-sm-3">Commercial use</dt><dd className="col-sm-9">{p.commercialUse ?? 'unknown'}</dd>
                  <dt className="col-sm-3">Output ownership</dt><dd className="col-sm-9">{p.outputOwnership ?? 'unknown'} <span className="text-secondary">(separate from commercial use)</span></dd>
                  <dt className="col-sm-3">Fingerprint</dt><dd className="col-sm-9"><code>{p.fingerprint.slice(0, 16)}…</code></dd>
                  {p.agentRunId && <><dt className="col-sm-3">Agent run</dt><dd className="col-sm-9"><Link to={`/agents/runs/${p.agentRunId}`}>{shortId(p.agentRunId)}</Link></dd></>}
                </dl>
                <JsonView value={{ sourceInputs: p.sourceInputs, parameters: p.parameters }} maxHeight={180} />
              </Card.Body>
            </Card>
          ))}
          <Link to={`/rights/subjects/${subject.data.id}`}>Open rights &amp; clearance →</Link>
        </>
      )}
    </Container>
  );
}
