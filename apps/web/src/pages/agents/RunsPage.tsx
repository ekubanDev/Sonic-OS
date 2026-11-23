import { FormEvent, useEffect, useState } from 'react';
import { Button, Card, Col, Container, Form, Row, Spinner, Table } from 'react-bootstrap';
import { Link, useNavigate } from 'react-router';
import { api } from '../../api/client';
import type { AgentRunSummary, AgentSummary } from '../../api/agents';
import { useAuth } from '../../auth/AuthContext';
import { RequirePermission } from '../../auth/guards';
import { ErrorAlert } from '../../components/ErrorAlert';
import { StatusBadge, TERMINAL_RUN, usd, usePolling, when } from './shared';

export const SAMPLE_OBJECTIVE = 'Research a commercially promising Afro-fusion music concept for an original SONIC OS virtual artist.';

/** Agent execution history + start a new run. */
export function RunsPage() {
  const { me } = useAuth();
  const [status, setStatus] = useState('');
  const { data, error, reload } = usePolling(
    () => api<AgentRunSummary[]>(`/agent-runs?limit=100${status ? `&status=${status}` : ''}`),
    4000, (d) => !!d?.some((r) => !TERMINAL_RUN.has(r.status)), [status, me?.tenant?.id],
  );
  return (
    <Container className="py-4">
      <h1 className="h3 mb-3">Agent execution history</h1>
      <RequirePermission permissions={['agents:run']}>
        <NewRunForm onCreated={reload} />
      </RequirePermission>
      <div className="d-flex justify-content-end mb-2">
        <Form.Select size="sm" style={{ width: 220 }} aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {['running', 'awaiting_approval', 'completed', 'completed_with_errors', 'failed', 'cancelled'].map((s) => <option key={s} value={s}>{s}</option>)}
        </Form.Select>
      </div>
      <ErrorAlert error={error} />
      {!data ? <div className="text-center"><Spinner /></div> : data.length === 0 ? <Card body className="text-secondary">No runs yet.</Card> : (
        <Card>
          <Table responsive hover className="mb-0 align-middle">
            <thead><tr><th>Started</th><th>Agent</th><th>Objective</th><th>Status</th><th className="text-end">Est.</th><th className="text-end">Actual</th><th>By</th></tr></thead>
            <tbody>
              {data.map((r) => (
                <tr key={r.id}>
                  <td className="small text-nowrap">{when(r.createdAt)}</td>
                  <td>{r.agentName}</td>
                  <td style={{ maxWidth: 380 }}><Link to={`/agents/runs/${r.id}`}>{r.objective}</Link></td>
                  <td><StatusBadge status={r.status} /></td>
                  <td className="text-end small">{usd(r.estimatedCostMicros, 2)}</td>
                  <td className="text-end small">{usd(r.actualCostMicros)}</td>
                  <td className="small">{r.initiatedByName}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </Container>
  );
}

function NewRunForm({ onCreated }: { onCreated: () => void }) {
  const navigate = useNavigate();
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [agentKey, setAgentKey] = useState('overseer');
  const [objective, setObjective] = useState(SAMPLE_OBJECTIVE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api<AgentSummary[]>('/agents').then((a) => setAgents(a.filter((x) => x.status === 'active'))).catch(() => undefined);
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // A fresh idempotency key per submit: a network retry of THIS request cannot start a second run.
      const run = await api<AgentRunSummary>('/agent-runs', { method: 'POST', body: { agentKey, objective }, headers: { 'Idempotency-Key': `web-${crypto.randomUUID()}` } });
      onCreated();
      navigate(`/agents/runs/${run.id}`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mb-4">
      <Card.Header>Start a run</Card.Header>
      <Card.Body>
        <Form onSubmit={submit}>
          <ErrorAlert error={error} />
          <Row className="g-3">
            <Col md={4}>
              <Form.Group controlId="runAgent">
                <Form.Label>Agent</Form.Label>
                <Form.Select value={agentKey} onChange={(e) => setAgentKey(e.target.value)}>
                  {agents.map((a) => <option key={a.key} value={a.key}>{a.name}{a.key === 'overseer' ? ' (plans & delegates)' : ''}</option>)}
                </Form.Select>
              </Form.Group>
            </Col>
            <Col md={8}>
              <Form.Group controlId="runObjective">
                <Form.Label>Objective</Form.Label>
                <Form.Control as="textarea" rows={2} maxLength={4000} value={objective} onChange={(e) => setObjective(e.target.value)} required />
              </Form.Group>
            </Col>
          </Row>
          <div className="d-flex justify-content-between align-items-center mt-3">
            <span className="small text-secondary">Runs above the workspace approval threshold wait for a human approver. No music is generated or published.</span>
            <Button type="submit" disabled={busy}>{busy && <Spinner size="sm" className="me-2" />}Start run</Button>
          </div>
        </Form>
      </Card.Body>
    </Card>
  );
}
