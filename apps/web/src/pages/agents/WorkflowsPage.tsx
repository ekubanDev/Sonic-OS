import { Card, Container, Spinner, Table } from 'react-bootstrap';
import { Link } from 'react-router';
import { api } from '../../api/client';
import type { WorkflowInstance } from '../../api/agents';
import { useAuth } from '../../auth/AuthContext';
import { ErrorAlert } from '../../components/ErrorAlert';
import { StatusBadge, usePolling, when } from './shared';

/** Workflow monitor: every Temporal workflow SONIC started in this workspace. */
export function WorkflowsPage() {
  const { me } = useAuth();
  const { data, error } = usePolling(
    () => api<WorkflowInstance[]>('/agent-workflows?limit=200'), 4000,
    (d) => !!d?.some((w) => w.status === 'running'), [me?.tenant?.id],
  );
  const running = data?.filter((w) => w.status === 'running').length ?? 0;
  return (
    <Container className="py-4">
      <h1 className="h3 mb-1">Workflow monitor</h1>
      <p className="text-secondary">{data ? `${running} running · ${data.length} recent` : ' '} Durable Temporal workflows; each agent task runs as a child workflow of its run.</p>
      <ErrorAlert error={error} />
      {!data ? <div className="text-center"><Spinner /></div> : (
        <Card>
          <Table responsive hover size="sm" className="mb-0 small align-middle">
            <thead><tr><th>Workflow ID</th><th>Type</th><th>Run objective</th><th>Status</th><th>Started</th><th>Closed</th><th>Queue</th></tr></thead>
            <tbody>
              {data.map((w) => (
                <tr key={w.id}>
                  <td><code>{w.temporalWorkflowId}</code></td>
                  <td>{w.workflowType === 'agent_run' ? 'run' : 'task'}</td>
                  <td style={{ maxWidth: 320 }}>
                    <Link to={w.taskId ? `/agents/tasks/${w.taskId}` : `/agents/runs/${w.runId}`} className="text-truncate d-inline-block" style={{ maxWidth: 320 }}>{w.objective}</Link>
                  </td>
                  <td><StatusBadge status={w.status} /></td>
                  <td className="text-nowrap">{when(w.startedAt)}</td>
                  <td className="text-nowrap">{when(w.closedAt)}</td>
                  <td><code>{w.namespace}/{w.taskQueue}</code></td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </Container>
  );
}
