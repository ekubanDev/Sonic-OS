import { useEffect, useState } from 'react';
import { Card, Container, Spinner, Table } from 'react-bootstrap';
import { api } from '../../api/client';
import type { AuditEvent } from '../../api/types';
import { useAuth } from '../../auth/AuthContext';
import { ErrorAlert } from '../../components/ErrorAlert';

export function AuditPage() {
  const { me } = useAuth();
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api<AuditEvent[]>('/audit-events?limit=100').then(setEvents).catch(setError);
  }, [me?.tenant?.id]);

  return (
    <Container className="py-4">
      <h1 className="h3 mb-4">Audit log</h1>
      <ErrorAlert error={error} />
      {!events ? (
        !error && <div className="text-center"><Spinner /></div>
      ) : (
        <Card>
          <Table responsive size="sm" className="mb-0">
            <thead>
              <tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th></tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id}>
                  <td className="text-nowrap small">{new Date(e.createdAt).toLocaleString()}</td>
                  <td>{e.actorName ?? '—'}</td>
                  <td><code>{e.action}</code></td>
                  <td className="small text-secondary">{e.targetType ? `${e.targetType} ${e.targetId?.slice(0, 8) ?? ''}` : ''}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </Container>
  );
}
