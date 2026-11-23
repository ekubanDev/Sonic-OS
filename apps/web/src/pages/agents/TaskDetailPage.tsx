import { Badge, Card, Col, Container, Row, Spinner, Table } from 'react-bootstrap';
import { Link, useParams } from 'react-router';
import { api } from '../../api/client';
import type { AgentTaskDetail } from '../../api/agents';
import { ErrorAlert } from '../../components/ErrorAlert';
import { JsonView, Section, StatusBadge, usd, usePolling, when } from './shared';

const OPEN = new Set(['pending', 'running', 'awaiting_approval']);

/** Task details: input/output, every runtime attempt with usage, and every tool decision. */
export function TaskDetailPage() {
  const { id } = useParams();
  const { data: task, error } = usePolling(() => api<AgentTaskDetail>(`/agent-tasks/${id}`), 2500, (d) => !d || OPEN.has(d.status), [id]);
  if (error && !task) return <Container className="py-4"><ErrorAlert error={error} /></Container>;
  if (!task) return <Container className="py-5 text-center"><Spinner /></Container>;

  return (
    <Container className="py-4">
      <div className="mb-2"><Link to={`/agents/runs/${task.runId}`}>← Run</Link></div>
      <div className="d-flex justify-content-between mb-3">
        <div>
          <h1 className="h4 mb-1"><code>{task.stepKey}</code> — {task.agentName} <span className="small text-secondary">v{task.version}</span></h1>
          <div className="small text-secondary">{task.purpose} task · created {when(task.createdAt)} · completed {when(task.completedAt)}</div>
        </div>
        <div className="text-end">
          <StatusBadge status={task.status} />
          <div className="small">Reserved {usd(task.estimatedCostMicros, 2)} · Actual <strong>{usd(task.actualCostMicros)}</strong></div>
        </div>
      </div>
      {task.statusReason && <p className="text-danger small">{task.statusReason}</p>}

      <Section title={`Runtime attempts (${task.attempts.length})`}>
        <Card>
          <Table responsive size="sm" className="mb-0 small align-middle">
            <thead><tr><th>#</th><th>Kind</th><th>Status</th><th>Output</th><th>Model</th><th className="text-end">Tokens in/out</th><th className="text-end">Cost</th><th>Runtime run</th></tr></thead>
            <tbody>
              {task.attempts.map((a) => (
                <tr key={a.id}>
                  <td>{a.attemptNumber}</td>
                  <td>{a.kind}</td>
                  <td><StatusBadge status={a.status} /></td>
                  <td>{a.outputValid === null ? '—' : a.outputValid ? <Badge bg="success">valid</Badge> : <Badge bg="danger">rejected</Badge>}</td>
                  <td>{a.provider ? `${a.provider}/${a.model}` : '—'}{a.pricingSource === 'fallback' && <Badge bg="warning" text="dark" className="ms-1">fallback price</Badge>}</td>
                  <td className="text-end">{a.inputTokens ?? '—'} / {a.outputTokens ?? '—'}</td>
                  <td className="text-end">{usd(a.costMicros)}</td>
                  <td><code title={a.rawOutputSha256 ?? ''}>{a.runtime}:{a.runtimeRunId?.slice(0, 14) ?? '—'}</code></td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      </Section>

      <Section title={`Tool requests (${task.toolInvocations.length})`}>
        {task.toolInvocations.length === 0 ? <p className="small text-secondary">This task made no tool requests.</p> : (
          <Card>
            <Table responsive size="sm" className="mb-0 small align-middle">
              <thead><tr><th>Tool</th><th>Arguments</th><th>Decision</th><th>Status</th><th>Result</th></tr></thead>
              <tbody>
                {task.toolInvocations.map((i) => (
                  <tr key={i.id}>
                    <td><code>{i.toolKey}</code></td>
                    <td style={{ maxWidth: 220 }}><code className="text-truncate d-inline-block" style={{ maxWidth: 220 }}>{JSON.stringify(i.arguments)}</code></td>
                    <td><StatusBadge status={i.decision} />{i.denialReason && <div className="text-secondary">{i.denialReason}</div>}</td>
                    <td><StatusBadge status={i.status} /></td>
                    <td style={{ maxWidth: 300 }}><code className="text-truncate d-inline-block" style={{ maxWidth: 300 }}>{JSON.stringify(i.result)}</code></td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
        )}
      </Section>

      <Row className="g-3">
        <Col lg={6}><Section title="Input"><JsonView value={task.input} /></Section></Col>
        <Col lg={6}><Section title="Validated output"><JsonView value={task.output} /></Section></Col>
      </Row>
    </Container>
  );
}
