import { FormEvent, useEffect, useState } from 'react';
import { Alert, Button, Card, Col, Container, Form, InputGroup, ProgressBar, Row, Spinner, Table } from 'react-bootstrap';
import { Link } from 'react-router';
import { api } from '../../api/client';
import type { BudgetOverview } from '../../api/agents';
import { useAuth } from '../../auth/AuthContext';
import { RequirePermission } from '../../auth/guards';
import { ErrorAlert } from '../../components/ErrorAlert';
import { StatusBadge, usd, usePolling, when } from './shared';

/** Budget management: month-to-date spend, active reservations, per-model usage and limits. */
export function BudgetPage() {
  const { me } = useAuth();
  const { data, error, reload } = usePolling(() => api<BudgetOverview>('/agent-budget'), 10_000, () => true, [me?.tenant?.id]);
  if (error && !data) return <Container className="py-4"><ErrorAlert error={error} /></Container>;
  if (!data) return <Container className="py-5 text-center"><Spinner /></Container>;

  const limit = data.policy.monthlyLimitMicros || 1;
  const spentPct = Math.min(100, (data.spentMicros / limit) * 100);
  const reservedPct = Math.min(100 - spentPct, (data.reservedMicros / limit) * 100);

  return (
    <Container className="py-4">
      <h1 className="h3 mb-3">Agent budget</h1>
      <Row className="g-3 mb-4">
        {[
          ['Spent this month', usd(data.spentMicros, 2)],
          ['Reserved (in flight)', usd(data.reservedMicros, 2)],
          ['Available', usd(data.availableMicros, 2)],
          ['Monthly limit', usd(data.policy.monthlyLimitMicros, 2)],
        ].map(([label, value]) => (
          <Col sm={6} lg={3} key={label}>
            <Card body><div className="small text-secondary">{label}</div><div className="fs-4 fw-semibold">{value}</div></Card>
          </Col>
        ))}
      </Row>
      <ProgressBar className="mb-1" style={{ height: 12 }} aria-label="Monthly budget usage">
        <ProgressBar now={spentPct} variant={spentPct > 85 ? 'danger' : 'primary'} key="spent" />
        <ProgressBar now={reservedPct} variant="warning" key="reserved" />
      </ProgressBar>
      <div className="small text-secondary mb-2">Period from {data.periodStart}. Reservations are released or settled at actual cost when each task ends.</div>
      {data.overrunMicros > 0 && (
        <Alert variant="warning" className="py-2 small">
          {usd(data.overrunMicros)} was spent above task reservations this month. The model provider cannot cap tokens per request, so a single call can exceed its reservation;
          overruns are always recorded and counted against the monthly limit.
        </Alert>
      )}

      <Row className="g-4">
        <Col lg={5}>
          <PolicyCard overview={data} onSaved={reload} />
        </Col>
        <Col lg={7}>
          <Card className="mb-4">
            <Card.Header>Usage by model (this month)</Card.Header>
            <Table responsive size="sm" className="mb-0 small">
              <thead><tr><th>Runtime</th><th>Model</th><th className="text-end">Calls</th><th className="text-end">Tokens in/out</th><th className="text-end">Cost</th></tr></thead>
              <tbody>
                {data.usageByModel.length === 0 ? <tr><td colSpan={5} className="text-secondary">No usage yet.</td></tr> : data.usageByModel.map((u, i) => (
                  <tr key={i}><td>{u.runtime}</td><td>{u.provider}/{u.model}</td><td className="text-end">{u.calls}</td><td className="text-end">{u.inputTokens} / {u.outputTokens}</td><td className="text-end">{usd(u.costMicros)}</td></tr>
                ))}
              </tbody>
            </Table>
          </Card>
          <Card>
            <Card.Header>Recent reservations</Card.Header>
            <Table responsive size="sm" className="mb-0 small">
              <thead><tr><th>Created</th><th>Run</th><th>Status</th><th className="text-end">Reserved</th><th className="text-end">Actual</th></tr></thead>
              <tbody>
                {data.reservations.map((r) => (
                  <tr key={r.id}>
                    <td className="text-nowrap">{when(r.createdAt)}</td>
                    <td>{r.runId
                      ? <Link to={`/agents/runs/${r.runId}`}><code>{r.runId.slice(0, 8)}</code></Link>
                      : <span title="Provider generation spend for a production job"><code>job {(r.productionJobId ?? '').slice(0, 8)}</code></span>}</td>
                    <td><StatusBadge status={r.status} /></td>
                    <td className="text-end">{usd(r.amountMicros, 2)}</td>
                    <td className="text-end">{r.actualMicros === null ? '—' : usd(r.actualMicros)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
        </Col>
      </Row>
    </Container>
  );
}

function PolicyCard({ overview, onSaved }: { overview: BudgetOverview; onSaved: () => void }) {
  const { can } = useAuth();
  const toUsd = (m: number) => (m / 1_000_000).toFixed(2);
  const [monthly, setMonthly] = useState(toUsd(overview.policy.monthlyLimitMicros));
  const [perRun, setPerRun] = useState(toUsd(overview.policy.perRunLimitMicros));
  const [threshold, setThreshold] = useState(toUsd(overview.policy.approvalThresholdMicros));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const editable = can('budgets:manage');

  useEffect(() => {
    setMonthly(toUsd(overview.policy.monthlyLimitMicros));
    setPerRun(toUsd(overview.policy.perRunLimitMicros));
    setThreshold(toUsd(overview.policy.approvalThresholdMicros));
  }, [overview.policy.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await api('/agent-budget', { method: 'PUT', body: { monthlyLimitUsd: Number(monthly), perRunLimitUsd: Number(perRun), approvalThresholdUsd: Number(threshold) } });
      setSaved(true);
      onSaved();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const field = (id: string, label: string, value: string, set: (v: string) => void, help: string) => (
    <Form.Group className="mb-3" controlId={id}>
      <Form.Label>{label}</Form.Label>
      <InputGroup>
        <InputGroup.Text>$</InputGroup.Text>
        <Form.Control type="number" min={0} step="0.01" value={value} onChange={(e) => set(e.target.value)} disabled={!editable} required />
      </InputGroup>
      <Form.Text muted>{help}</Form.Text>
    </Form.Group>
  );

  return (
    <Card>
      <Card.Header>Limits</Card.Header>
      <Card.Body>
        <Form onSubmit={submit}>
          <ErrorAlert error={error} />
          {saved && <Alert variant="success" className="py-2">Budget updated (recorded in the audit log).</Alert>}
          {field('monthly', 'Monthly limit', monthly, setMonthly, 'Hard cap on agent spend per calendar month.')}
          {field('perRun', 'Per-run limit', perRun, setPerRun, 'Plans estimated above this are rejected before delegation.')}
          {field('threshold', 'Approval threshold', threshold, setThreshold, 'Runs estimated above this wait for a human approver.')}
          <RequirePermission permissions={['budgets:manage']}>
            <Button type="submit" disabled={busy}>{busy && <Spinner size="sm" className="me-2" />}Save limits</Button>
          </RequirePermission>
          {!editable && <div className="small text-secondary">Only workspace owners can change budget limits.</div>}
        </Form>
      </Card.Body>
    </Card>
  );
}
