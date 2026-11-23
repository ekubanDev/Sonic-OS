import { useState } from 'react';
import { Alert, Badge, Button, ButtonGroup, Card, Container, Form, Modal, Spinner, Table } from 'react-bootstrap';
import { Link } from 'react-router';
import { api } from '../../api/client';
import type { ApprovalSummary } from '../../api/agents';
import { useAuth } from '../../auth/AuthContext';
import { ErrorAlert } from '../../components/ErrorAlert';
import { JsonView, StatusBadge, usd, usePolling, when } from './shared';

/**
 * Approval Queue — the human gate for spend, plans and write tools.
 * The server enforces who may decide (approvals:decide; not your own run
 * unless you are an owner); the UI only mirrors that to avoid dead buttons.
 */
export function ApprovalsPage() {
  const { can, me } = useAuth();
  const [filter, setFilter] = useState<'pending' | 'all'>('pending');
  const { data, error, reload } = usePolling(
    () => api<ApprovalSummary[]>(`/approvals${filter === 'pending' ? '?status=pending' : ''}`),
    5000, () => true, [filter, me?.tenant?.id],
  );
  const [deciding, setDeciding] = useState<{ approval: ApprovalSummary; decision: 'approved' | 'rejected' } | null>(null);

  const isOwner = me?.role?.key === 'owner';
  const canDecide = (a: ApprovalSummary) => can('approvals:decide') && a.status === 'pending' && (isOwner || a.requestedBy !== me?.user.id);

  return (
    <Container className="py-4">
      <div className="d-flex justify-content-between align-items-center mb-3">
        <h1 className="h3 mb-0">Approval queue</h1>
        <ButtonGroup size="sm">
          <Button variant={filter === 'pending' ? 'primary' : 'outline-primary'} onClick={() => setFilter('pending')}>Pending</Button>
          <Button variant={filter === 'all' ? 'primary' : 'outline-primary'} onClick={() => setFilter('all')}>All</Button>
        </ButtonGroup>
      </div>
      <ErrorAlert error={error} />
      {!can('approvals:decide') && <Alert variant="info">You can view approvals but not decide them.</Alert>}
      {!data ? <div className="text-center"><Spinner /></div> : data.length === 0 ? (
        <Card body className="text-secondary">No {filter === 'pending' ? 'pending ' : ''}approval requests.</Card>
      ) : (
        <Card>
          <Table responsive className="mb-0 align-middle">
            <thead>
              <tr><th>Requested</th><th>Kind</th><th>Run objective</th><th>Reason</th><th>Status</th><th className="text-end">Decision</th></tr>
            </thead>
            <tbody>
              {data.map((a) => (
                <tr key={a.id}>
                  <td className="small text-nowrap">{when(a.requestedAt)}<div className="text-secondary">by {a.requestedByName}</div></td>
                  <td><Badge bg="info" text="dark">{a.kind}</Badge></td>
                  <td style={{ maxWidth: 320 }}>
                    <Link to={`/agents/runs/${a.runId}`}>{a.objective}</Link>
                  </td>
                  <td className="small">
                    {a.reason}
                    {typeof a.details?.estimatedMicros === 'number' && <div className="text-secondary">Estimate {usd(a.details.estimatedMicros as number, 2)} (threshold {usd(a.details.thresholdMicros as number, 2)})</div>}
                  </td>
                  <td>
                    <StatusBadge status={a.status} />
                    {a.decidedByName && <div className="small text-secondary">by {a.decidedByName}</div>}
                  </td>
                  <td className="text-end text-nowrap">
                    {canDecide(a) ? (
                      <>
                        <Button size="sm" variant="success" className="me-2" onClick={() => setDeciding({ approval: a, decision: 'approved' })}>Approve</Button>
                        <Button size="sm" variant="outline-danger" onClick={() => setDeciding({ approval: a, decision: 'rejected' })}>Reject</Button>
                      </>
                    ) : a.status === 'pending' && can('approvals:decide') ? (
                      <span className="small text-secondary">Another approver must decide</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
      {deciding && <DecisionModal {...deciding} onClose={() => setDeciding(null)} onDone={() => { setDeciding(null); reload(); }} />}
    </Container>
  );
}

function DecisionModal({ approval, decision, onClose, onDone }: {
  approval: ApprovalSummary; decision: 'approved' | 'rejected'; onClose: () => void; onDone: () => void;
}) {
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api(`/approvals/${approval.id}/decision`, { method: 'POST', body: { decision, ...(comment ? { comment } : {}) } });
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal show onHide={onClose} centered size="lg">
      <Modal.Header closeButton><Modal.Title>{decision === 'approved' ? 'Approve' : 'Reject'} {approval.kind} request</Modal.Title></Modal.Header>
      <Modal.Body>
        <ErrorAlert error={error} />
        <p className="mb-2"><strong>Objective:</strong> {approval.objective}</p>
        <p className="mb-2"><strong>Reason:</strong> {approval.reason}</p>
        {approval.details && <JsonView value={approval.details} maxHeight={240} />}
        <Form.Group className="mt-3" controlId="decisionComment">
          <Form.Label>Comment (recorded in the audit trail)</Form.Label>
          <Form.Control as="textarea" rows={2} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
        </Form.Group>
        <p className="small text-secondary mt-2 mb-0">Decisions are final and recorded as immutable evidence.</p>
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button variant={decision === 'approved' ? 'success' : 'danger'} onClick={() => void submit()} disabled={busy}>
          {busy && <Spinner size="sm" className="me-2" />}{decision === 'approved' ? 'Approve' : 'Reject'}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
