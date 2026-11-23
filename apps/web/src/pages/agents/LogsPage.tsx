import { useState } from 'react';
import { Badge, Card, Container, Form, Spinner, Table } from 'react-bootstrap';
import { Link, useSearchParams } from 'react-router';
import { api } from '../../api/client';
import type { ExecutionLog } from '../../api/agents';
import { useAuth } from '../../auth/AuthContext';
import { ErrorAlert } from '../../components/ErrorAlert';
import { usePolling, when } from './shared';

const LEVEL_VARIANT: Record<string, string> = { debug: 'light', info: 'info', warn: 'warning', error: 'danger' };
const UUID_RE = /^[0-9a-f-]{36}$/i;

/** Execution logs: append-only, hash-chained agent logs (tenant-scoped). */
export function LogsPage() {
  const { me } = useAuth();
  const [params, setParams] = useSearchParams();
  const runId = params.get('runId') ?? '';
  const [level, setLevel] = useState('');
  const query = new URLSearchParams({ limit: '300', ...(UUID_RE.test(runId) ? { runId } : {}), ...(level ? { level } : {}) });
  const { data, error } = usePolling(() => api<ExecutionLog[]>(`/agent-logs?${query}`), 5000, () => true, [runId, level, me?.tenant?.id]);

  return (
    <Container className="py-4">
      <h1 className="h3 mb-3">Execution logs</h1>
      <div className="d-flex gap-2 mb-3">
        <Form.Control size="sm" placeholder="Filter by run ID" aria-label="Filter by run ID" value={runId}
          onChange={(e) => setParams(e.target.value ? { runId: e.target.value } : {})} style={{ maxWidth: 360 }} isInvalid={!!runId && !UUID_RE.test(runId)} />
        <Form.Select size="sm" aria-label="Filter by level" value={level} onChange={(e) => setLevel(e.target.value)} style={{ maxWidth: 160 }}>
          <option value="">All levels</option>
          {['info', 'warn', 'error'].map((l) => <option key={l} value={l}>{l}</option>)}
        </Form.Select>
      </div>
      <ErrorAlert error={error} />
      {!data ? <div className="text-center"><Spinner /></div> : (
        <Card>
          <Table responsive size="sm" className="mb-0 small align-middle">
            <thead><tr><th>Time</th><th>Level</th><th>Run</th><th>Message</th><th>Data</th></tr></thead>
            <tbody>
              {data.length === 0 ? <tr><td colSpan={5} className="text-secondary">No log entries.</td></tr> : data.map((l) => (
                <tr key={l.id}>
                  <td className="text-nowrap">{when(l.createdAt)}</td>
                  <td><Badge bg={LEVEL_VARIANT[l.level]} text={l.level === 'warn' || l.level === 'debug' ? 'dark' : undefined}>{l.level}</Badge></td>
                  <td><Link to={`/agents/runs/${l.runId}`}><code>{l.runId.slice(0, 8)}</code></Link>{l.taskId && <> · <Link to={`/agents/tasks/${l.taskId}`}>task</Link></>}</td>
                  <td>{l.message}</td>
                  <td style={{ maxWidth: 360 }}><code className="text-truncate d-inline-block" style={{ maxWidth: 360 }}>{JSON.stringify(l.data)}</code></td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </Container>
  );
}
