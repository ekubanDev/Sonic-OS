import { useState } from 'react';
import { Alert, Badge, Button, Card, Col, Container, ListGroup, Row, Spinner, Tab, Table, Tabs } from 'react-bootstrap';
import { Link, useParams } from 'react-router';
import { api } from '../../api/client';
import type { AgentRunDetail, EvidenceReport, WorkflowEvent } from '../../api/agents';
import { useAuth } from '../../auth/AuthContext';
import { RequirePermission } from '../../auth/guards';
import { ErrorAlert } from '../../components/ErrorAlert';
import { JsonView, Section, StatusBadge, TERMINAL_RUN, usd, usePolling, when } from './shared';

/** Plain-language meaning of each provenance value. SONIC has no research tool yet, so nothing is "externally verified". */
const PROVENANCE_LABEL: Record<string, string> = {
  model_knowledge: 'Model knowledge — not verified against live or authoritative sources',
  internal_tools: 'Workspace records retrieved by SONIC tools',
  mixed: 'Model knowledge combined with workspace records',
};

interface Report {
  kind?: string;
  title?: string;
  executiveSummary?: string;
  researchBrief?: { concept?: { workingName?: string; genreFusion?: string[]; sonicPalette?: string[]; lyricalThemes?: string[]; visualIdentity?: string }; marketRationale?: string[]; targetAudiences?: string[] };
  productionPlan?: { phases?: { name: string; objective: string; agents: string[]; deliverables: string[]; requiresApproval: boolean }[] };
  risks?: string[];
  nextSteps?: string[];
  dataProvenance?: { source: string; limitations: string };
}

/** Run details: live status, tasks, approvals, final report, evidence and event chain. */
export function RunDetailPage() {
  const { id } = useParams();
  const { can, me } = useAuth();
  const { data: run, error, reload } = usePolling(
    () => api<AgentRunDetail>(`/agent-runs/${id}`), 2500, (d) => !d || !TERMINAL_RUN.has(d.status), [id],
  );
  const [cancelError, setCancelError] = useState<unknown>(null);

  if (error && !run) return <Container className="py-4"><ErrorAlert error={error} /></Container>;
  if (!run) return <Container className="py-5 text-center"><Spinner /></Container>;

  const canCancel = !TERMINAL_RUN.has(run.status) && can('agents:run') && (run.initiatedBy === me?.user.id || can('agents:manage'));
  const pending = run.approvals.filter((a) => a.status === 'pending');

  async function cancel() {
    setCancelError(null);
    try {
      await api(`/agent-runs/${run!.id}/cancel`, { method: 'POST' });
      reload();
    } catch (e) {
      setCancelError(e);
    }
  }

  return (
    <Container className="py-4">
      <div className="mb-2"><Link to="/agents/runs">← Execution history</Link></div>
      <div className="d-flex justify-content-between align-items-start mb-3">
        <div>
          <h1 className="h4 mb-1">{run.objective}</h1>
          <div className="small text-secondary">
            {run.agentName} · {run.kind.replace('_', ' ')} · started {when(run.createdAt)} by {run.initiatedByName}
          </div>
        </div>
        <div className="text-end">
          <div className="fs-5"><StatusBadge status={run.status} /></div>
          <div className="small">Est. {usd(run.estimatedCostMicros, 2)} · Actual <strong>{usd(run.actualCostMicros)}</strong></div>
          {canCancel && <Button size="sm" variant="outline-danger" className="mt-2" onClick={() => void cancel()}>Cancel run</Button>}
        </div>
      </div>
      <ErrorAlert error={cancelError} />
      {pending.length > 0 && (
        <Alert variant="warning">
          Waiting for human approval: {pending.map((a) => a.reason).join('; ')}. <Link to="/agents/approvals">Open the approval queue</Link>
        </Alert>
      )}
      {run.error?.reason && <Alert variant="danger">{run.error.reason}</Alert>}

      <Tabs defaultActiveKey={run.result ? 'result' : 'tasks'} className="mb-3">
        <Tab eventKey="tasks" title={`Tasks (${run.tasks.length})`}>
          <Card>
            <Table responsive hover className="mb-0 align-middle">
              <thead><tr><th>Step</th><th>Agent</th><th>Depends on</th><th>Status</th><th className="text-end">Cost</th></tr></thead>
              <tbody>
                {run.tasks.map((t) => (
                  <tr key={t.id}>
                    <td><Link to={`/agents/tasks/${t.id}`}><code>{t.stepKey}</code></Link> <Badge bg="light" text="dark" className="border">{t.purpose}</Badge></td>
                    <td>{t.agentName} <span className="small text-secondary">v{t.version}</span></td>
                    <td className="small">{t.dependsOn.join(', ') || '—'}</td>
                    <td><StatusBadge status={t.status} />{t.statusReason && <div className="small text-secondary">{t.statusReason}</div>}</td>
                    <td className="text-end small">{usd(t.actualCostMicros)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
          <Section title="Approvals">
            {run.approvals.length === 0 ? <p className="text-secondary small">No approvals were required.</p> : (
              <ListGroup>
                {run.approvals.map((a) => (
                  <ListGroup.Item key={a.id} className="d-flex justify-content-between">
                    <span><Badge bg="info" text="dark">{a.kind}</Badge> {a.reason}</span>
                    <span><StatusBadge status={a.status} /> <span className="small text-secondary">{when(a.resolvedAt ?? a.requestedAt)}</span></span>
                  </ListGroup.Item>
                ))}
              </ListGroup>
            )}
          </Section>
        </Tab>
        {run.result != null && (
          <Tab eventKey="result" title="Result">
            {(run.result as Report).kind === 'report' ? <ReportView report={run.result as Report} /> : <JsonView value={run.result} maxHeight={600} />}
          </Tab>
        )}
        <Tab eventKey="evidence" title="Evidence">
          <RequirePermission permissions={['agent_logs:read']}>
            <EvidencePanel runId={run.id} live={!TERMINAL_RUN.has(run.status)} />
          </RequirePermission>
          {!can('agent_logs:read') && <p className="text-secondary">Requires the agent_logs:read permission.</p>}
        </Tab>
      </Tabs>
    </Container>
  );
}

function List({ items }: { items?: string[] }) {
  return items?.length ? <ul className="mb-2">{items.map((x, i) => <li key={i}>{x}</li>)}</ul> : <p className="text-secondary">—</p>;
}

/** Renders the Overseer's final report. All content is model output, rendered as plain text. */
function ReportView({ report }: { report: Report }) {
  const c = report.researchBrief?.concept;
  return (
    <>
      <Card className="mb-3">
        <Card.Body>
          <h2 className="h5">{report.title}</h2>
          <p className="mb-0">{report.executiveSummary}</p>
        </Card.Body>
      </Card>
      {report.dataProvenance && (
        <Alert variant={report.dataProvenance.source === 'model_knowledge' ? 'warning' : 'secondary'} className="small">
          <strong>{PROVENANCE_LABEL[report.dataProvenance.source] ?? report.dataProvenance.source}.</strong> {report.dataProvenance.limitations}
          {report.dataProvenance.source === 'model_knowledge' && ' No live market data or external sources were consulted; treat figures and trends as unverified.'}
        </Alert>
      )}
      <Row className="g-3 mb-3">
        <Col lg={6}>
          <Card className="h-100"><Card.Header>Research brief — concept</Card.Header><Card.Body>
            <h3 className="h6">{c?.workingName}</h3>
            <div className="mb-2">{c?.genreFusion?.map((g) => <Badge key={g} bg="primary" className="me-1">{g}</Badge>)}</div>
            <div className="small fw-semibold">Sonic palette</div><List items={c?.sonicPalette} />
            <div className="small fw-semibold">Lyrical themes</div><List items={c?.lyricalThemes} />
            <div className="small fw-semibold">Visual identity</div><p>{c?.visualIdentity}</p>
          </Card.Body></Card>
        </Col>
        <Col lg={6}>
          <Card className="h-100"><Card.Header>Market rationale &amp; audiences</Card.Header><Card.Body>
            <List items={report.researchBrief?.marketRationale} />
            <div className="small fw-semibold">Target audiences</div><List items={report.researchBrief?.targetAudiences} />
          </Card.Body></Card>
        </Col>
      </Row>
      <Card className="mb-3"><Card.Header>Proposed production plan</Card.Header>
        <Table responsive className="mb-0 small">
          <thead><tr><th>Phase</th><th>Objective</th><th>Agents</th><th>Deliverables</th><th>Approval</th></tr></thead>
          <tbody>
            {report.productionPlan?.phases?.map((p, i) => (
              <tr key={i}><td className="fw-semibold">{p.name}</td><td>{p.objective}</td><td>{p.agents.join(', ')}</td><td>{p.deliverables.join('; ')}</td><td>{p.requiresApproval ? 'Required' : '—'}</td></tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Row className="g-3">
        <Col md={6}><Card><Card.Header>Risks</Card.Header><Card.Body><List items={report.risks} /></Card.Body></Card></Col>
        <Col md={6}><Card><Card.Header>Next steps</Card.Header><Card.Body><List items={report.nextSteps} /></Card.Body></Card></Col>
      </Row>
    </>
  );
}

function EvidencePanel({ runId, live }: { runId: string; live: boolean }) {
  const { data: events } = usePolling(() => api<WorkflowEvent[]>(`/agent-runs/${runId}/events`), 3000, () => live, [runId, live]);
  const [report, setReport] = useState<EvidenceReport | null>(null);
  const [error, setError] = useState<unknown>(null);
  async function verify() {
    setError(null);
    try {
      setReport(await api<EvidenceReport>(`/agent-runs/${runId}/evidence`));
    } catch (e) {
      setError(e);
    }
  }
  return (
    <>
      <div className="d-flex align-items-center gap-3 mb-3">
        <Button size="sm" variant="outline-primary" onClick={() => void verify()}>Verify evidence chain</Button>
        {report && (report.valid
          ? <span className="text-success small">✓ Intact — {report.chains.map((c) => `${c.table}: ${c.rowsChecked} rows`).join(', ')}</span>
          : <span className="text-danger small">✗ Tampering detected — {report.chains.filter((c) => !c.valid).map((c) => `${c.table} at seq ${c.firstInvalidSeq}`).join(', ')}</span>)}
      </div>
      <ErrorAlert error={error} />
      <Card>
        <Table responsive size="sm" className="mb-0 small">
          <thead><tr><th>#</th><th>Time</th><th>Event</th><th>Payload</th><th>Hash</th></tr></thead>
          <tbody>
            {events?.map((e) => (
              <tr key={e.id}>
                <td>{e.seq}</td><td className="text-nowrap">{when(e.createdAt)}</td><td><code>{e.eventType}</code></td>
                <td style={{ maxWidth: 420 }}><span className="text-truncate d-inline-block" style={{ maxWidth: 420 }}>{JSON.stringify(e.payload)}</span></td>
                <td><code>{e.hash.slice(0, 12)}…</code></td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </>
  );
}
