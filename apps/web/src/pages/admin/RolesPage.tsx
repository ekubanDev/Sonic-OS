import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, Container, Form, Spinner, Table } from 'react-bootstrap';
import { api } from '../../api/client';
import type { Permission, PermissionInfo, Role } from '../../api/types';
import { useAuth } from '../../auth/AuthContext';
import { RequirePermission } from '../../auth/guards';
import { ErrorAlert } from '../../components/ErrorAlert';

/** Permission matrix (roles × permissions) plus custom-role management. */
export function RolesPage() {
  const { me } = useAuth();
  const [roles, setRoles] = useState<Role[] | null>(null);
  const [permissions, setPermissions] = useState<PermissionInfo[]>([]);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      const [r, p] = await Promise.all([api<Role[]>('/roles'), api<PermissionInfo[]>('/roles/permissions')]);
      setRoles(r);
      setPermissions(p);
    } catch (e) {
      setError(e);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, me?.tenant?.id]);

  async function remove(role: Role) {
    setError(null);
    try {
      await api(`/roles/${role.id}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      setError(e);
    }
  }

  if (!roles) return error ? <Container className="py-4"><ErrorAlert error={error} /></Container> : <Container className="py-5 text-center"><Spinner /></Container>;

  return (
    <Container className="py-4">
      <h1 className="h3 mb-4">Roles &amp; permissions</h1>
      <ErrorAlert error={error} />
      <Card className="mb-4">
        <Table responsive bordered size="sm" className="mb-0 text-center align-middle">
          <thead>
            <tr>
              <th className="text-start">Permission</th>
              {roles.map((r) => (
                <th key={r.id}>
                  {r.name}
                  <div className="small fw-normal text-secondary">
                    {r.isSystem ? 'system' : 'custom'} · rank {r.rank} · {r.memberCount} member{r.memberCount === 1 ? '' : 's'}
                  </div>
                  <RequirePermission permissions={['roles:manage']}>
                    {!r.isSystem && (
                      <Button size="sm" variant="link" className="text-danger p-0" onClick={() => void remove(r)} disabled={r.memberCount > 0}>
                        delete
                      </Button>
                    )}
                  </RequirePermission>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {permissions.map((p) => (
              <tr key={p.key}>
                <td className="text-start">
                  <code>{p.key}</code>
                  <div className="small text-secondary">{p.description}</div>
                </td>
                {roles.map((r) => (
                  <td key={r.id} aria-label={`${r.name} ${r.permissions.includes(p.key) ? 'has' : 'lacks'} ${p.key}`}>
                    {r.permissions.includes(p.key) ? <Badge bg="success">✓</Badge> : <span className="text-secondary">–</span>}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <RequirePermission permissions={['roles:manage']}>
        <CreateRoleForm permissions={permissions} onCreated={load} />
      </RequirePermission>
    </Container>
  );
}

function CreateRoleForm({ permissions, onCreated }: { permissions: PermissionInfo[]; onCreated: () => Promise<void> }) {
  const { me } = useAuth();
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [rank, setRank] = useState(20);
  const [selected, setSelected] = useState<Set<Permission>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // A custom role may only contain permissions the creator holds (server-enforced).
  const grantable = permissions.filter((p) => me?.permissions.includes(p.key));

  function toggle(p: Permission) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/roles', { method: 'POST', body: { key, name, rank, permissions: [...selected] } });
      setKey('');
      setName('');
      setSelected(new Set());
      await onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <Card.Header>Create a custom role</Card.Header>
      <Card.Body>
        <Form onSubmit={submit}>
          <ErrorAlert error={error} />
          <div className="d-flex gap-3 flex-wrap mb-3">
            <Form.Group controlId="roleName">
              <Form.Label>Name</Form.Label>
              <Form.Control value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
            </Form.Group>
            <Form.Group controlId="roleKey">
              <Form.Label>Key</Form.Label>
              <Form.Control value={key} onChange={(e) => setKey(e.target.value.toLowerCase())} pattern="[a-z][a-z0-9_]{1,39}" required />
            </Form.Group>
            <Form.Group controlId="roleRank" style={{ width: 120 }}>
              <Form.Label>Rank</Form.Label>
              <Form.Control type="number" min={1} max={99} value={rank} onChange={(e) => setRank(Number(e.target.value))} required />
            </Form.Group>
          </div>
          <Form.Text muted className="d-block mb-2">Rank must be below your own. Higher-ranked members can manage lower-ranked ones.</Form.Text>
          <div className="mb-3" style={{ columns: 2 }}>
            {grantable.map((p) => (
              <Form.Check key={p.key} id={`perm-${p.key}`} label={p.key} checked={selected.has(p.key)} onChange={() => toggle(p.key)} />
            ))}
          </div>
          <Button type="submit" disabled={busy}>{busy && <Spinner size="sm" className="me-2" />}Create role</Button>
        </Form>
      </Card.Body>
    </Card>
  );
}
