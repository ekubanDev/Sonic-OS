import { useEffect, useState } from 'react';
import { Accordion, Badge, Card, Col, Container, Row, Spinner } from 'react-bootstrap';
import { api } from '../../api/client';
import type { AgentSummary } from '../../api/agents';
import { useAuth } from '../../auth/AuthContext';
import { ErrorAlert } from '../../components/ErrorAlert';
import { JsonView, StatusBadge, usd } from './shared';

export function AgentRegistryPage() {
  const { me } = useAuth();
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api<AgentSummary[]>('/agents').then(setAgents).catch(setError);
  }, [me?.tenant?.id]);

  return (
    <Container className="py-4">
      <h1 className="h3 mb-1">Agent registry</h1>
      <p className="text-secondary">
        {agents ? `${agents.filter((a) => a.status === 'active').length} operational of ${agents.length} registered agents.` : ' '}
        Agent definitions are versioned and immutable; inactive agents cannot be scheduled.
      </p>
      <ErrorAlert error={error} />
      {!agents ? <div className="text-center"><Spinner /></div> : (
        <Row className="g-3">
          {agents.map((a) => (
            <Col lg={6} key={a.id}>
              <Card className={a.status === 'active' ? '' : 'opacity-75'}>
                <Card.Body>
                  <div className="d-flex justify-content-between">
                    <div>
                      <Card.Title className="mb-0">{a.name}</Card.Title>
                      <div className="small text-secondary"><code>{a.key}</code> · v{a.version} · {a.role}</div>
                    </div>
                    <div className="text-end">
                      <StatusBadge status={a.status} /> <StatusBadge status={a.health.status} />
                    </div>
                  </div>
                  <Card.Text className="mt-2 mb-2">{a.description}</Card.Text>
                  {a.statusReason && <div className="small text-warning-emphasis mb-2">{a.statusReason}</div>}
                  <div className="small d-flex flex-wrap gap-3 mb-2">
                    <span>Budget/task <strong>{usd(a.maxTaskBudgetMicros, 2)}</strong></span>
                    <span>Timeout <strong>{a.timeoutSeconds}s</strong></span>
                    <span>Model route <strong>{a.modelRoute ?? 'default'}</strong></span>
                    <span>Runs 24h <strong>{a.health.runs24h}</strong> ({a.health.failures24h} failed)</span>
                  </div>
                  <div className="small mb-1">
                    Requires: {a.requiredPermissions.map((p) => <Badge key={p} bg="light" text="dark" className="me-1 border">{p}</Badge>)}
                  </div>
                  <div className="small mb-2">
                    Tools: {a.tools.length === 0 ? <span className="text-secondary">none</span> : a.tools.map((t) => (
                      <Badge key={t.toolKey} bg={t.requiresApproval ? 'warning' : 'light'} text="dark" className="me-1 border">
                        {t.toolKey}{t.requiresApproval ? ' (approval)' : ''}
                      </Badge>
                    ))}
                  </div>
                  <Accordion flush>
                    <Accordion.Item eventKey="schemas">
                      <Accordion.Header>Capabilities &amp; schemas</Accordion.Header>
                      <Accordion.Body className="px-0">
                        <div className="small mb-2">{a.capabilities.join(', ') || 'No capabilities declared'}</div>
                        <div className="small fw-semibold">Input schema</div>
                        <JsonView value={a.inputSchema} maxHeight={200} />
                        <div className="small fw-semibold mt-2">Output schema</div>
                        <JsonView value={a.outputSchema} maxHeight={200} />
                      </Accordion.Body>
                    </Accordion.Item>
                  </Accordion>
                </Card.Body>
              </Card>
            </Col>
          ))}
        </Row>
      )}
    </Container>
  );
}
