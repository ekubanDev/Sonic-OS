import { ReactNode, useState } from 'react';
import { Alert, Badge, Button, Form, Modal, Spinner } from 'react-bootstrap';
import type { Clearance, ClearanceOutcome } from '../../api/catalogue';
import { ErrorAlert } from '../../components/ErrorAlert';
import { usePolling } from '../agents/shared';

/** One-shot loader with reload (no polling). */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  return usePolling(load, 0, () => false, deps);
}

export function Loading({ data, error, children }: { data: unknown; error: unknown; children: ReactNode }) {
  if (error && !data) return <ErrorAlert error={error} />;
  if (!data) return <div className="py-5 text-center"><Spinner aria-label="Loading" /></div>;
  return <>{children}</>;
}

const OUTCOME_COPY: Record<ClearanceOutcome, { bg: string; text: string }> = {
  ELIGIBLE: { bg: 'success', text: 'Rule checks passed' },
  NEEDS_REVIEW: { bg: 'warning', text: 'Needs human review' },
  BLOCKED: { bg: 'danger', text: 'Blocked' },
};

/**
 * Honest clearance status. An engine outcome (even ELIGIBLE) is NOT legal clearance:
 * only a human approval of the current clearance is shown as "Approved by …".
 */
export function ClearanceBadge({ clearance }: { clearance: Clearance | null | undefined }) {
  if (!clearance) return <Badge bg="secondary">Not evaluated</Badge>;
  if (clearance.status === 'stale') return <Badge bg="warning" text="dark">Out of date — rights changed, re-evaluate</Badge>;
  if (clearance.status === 'superseded') return <Badge bg="secondary">Superseded</Badge>;
  if (clearance.humanApproved) return <Badge bg="success">Approved by {clearance.latestReview?.reviewedByName ?? 'a reviewer'}</Badge>;
  const c = OUTCOME_COPY[clearance.outcome];
  return <Badge bg={c.bg} text={c.bg === 'warning' ? 'dark' : undefined}>{c.text}{clearance.outcome === 'ELIGIBLE' ? ' — awaiting human approval' : ''}</Badge>;
}

export const NOT_LEGAL_ADVICE = 'Automated checks and AI assessments are decision support, not legal clearance. Only a human approval of a current clearance authorises a release.';

export function Disclaimer() {
  return <Alert variant="secondary" className="small py-2">{NOT_LEGAL_ADVICE}</Alert>;
}

/** Accessible confirmation dialog for consequential actions. */
export function ConfirmDialog({ show, title, body, confirmLabel, variant = 'primary', onConfirm, onCancel, commentLabel, commentRequired }: {
  show: boolean; title: string; body: ReactNode; confirmLabel: string; variant?: string;
  onConfirm: (comment: string) => Promise<void> | void; onCancel: () => void; commentLabel?: string; commentRequired?: boolean;
}) {
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function go() {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(comment);
      setComment('');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal show={show} onHide={onCancel} aria-labelledby="confirm-title">
      <Modal.Header closeButton><Modal.Title id="confirm-title" as="h2" className="h5">{title}</Modal.Title></Modal.Header>
      <Modal.Body>
        {body}
        <ErrorAlert error={error} />
        {commentLabel && (
          <Form.Group className="mt-3" controlId="confirm-comment">
            <Form.Label>{commentLabel}</Form.Label>
            <Form.Control as="textarea" rows={3} value={comment} onChange={(e) => setComment(e.target.value)} />
          </Form.Group>
        )}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="outline-secondary" onClick={onCancel}>Cancel</Button>
        <Button variant={variant} disabled={busy || (!!commentRequired && !comment.trim())} onClick={() => void go()}>{busy && <Spinner size="sm" className="me-2" />}{confirmLabel}</Button>
      </Modal.Footer>
    </Modal>
  );
}

export const shortId = (id: string) => id.slice(0, 8);
export const pct = (bp: number) => `${(bp / 100).toFixed(2).replace(/\.00$/, '')}%`;
export const newKey = () => `web-${crypto.randomUUID()}`;
