import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Badge, Button, Card, Col, Container, Form, Modal, Row, Spinner, Table } from 'react-bootstrap';
import { api } from '../../api/client';
import type { Invitation, Member, Role } from '../../api/types';
import { useAuth } from '../../auth/AuthContext';
import { RequirePermission } from '../../auth/guards';
import { ErrorAlert } from '../../components/ErrorAlert';

/**
 * Members administration. Controls are enabled using the same rank rules the
 * server enforces (owners manage anyone else; others only lower ranks), purely
 * to avoid offering actions that would be rejected. The server is authoritative.
 */
export function MembersPage() {
  const { me, can } = useAuth();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [roles, setRoles] = useState<Role[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [removing, setRemoving] = useState<Member | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, r, i] = await Promise.all([
        api<Member[]>('/members'),
        can('roles:read') ? api<Role[]>('/roles') : Promise.resolve([]),
        can('members:invite') ? api<Invitation[]>('/invitations') : Promise.resolve([]),
      ]);
      setMembers(m);
      setRoles(r);
      setInvitations(i);
    } catch (e) {
      setError(e);
    }
  }, [can]);

  useEffect(() => {
    void load();
  }, [load, me?.tenant?.id]);

  const self = members?.find((m) => m.userId === me?.user.id);
  const isOwner = self?.role.key === 'owner';
  const myRank = self?.role.rank ?? 0;
  const canManage = (m: Member) => can('members:manage') && m.membershipId !== self?.membershipId && (isOwner || m.role.rank < myRank);
  const assignable = useMemo(() => roles.filter((r) => isOwner || (r.key !== 'owner' && r.rank < myRank)), [roles, isOwner, myRank]);

  async function mutate(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e);
    }
  }

  if (!members) {
    return error ? <Container className="py-4"><ErrorAlert error={error} /></Container> : <Container className="py-5 text-center"><Spinner /></Container>;
  }

  return (
    <Container className="py-4">
      <h1 className="h3 mb-4">Members</h1>
      <ErrorAlert error={error} />
      <Card className="mb-4">
        <Table responsive hover className="mb-0 align-middle">
          <thead>
            <tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th className="text-end">Actions</th></tr>
          </thead>
          <tbody>
            {members.map((m) => {
              const editable = canManage(m);
              return (
                <tr key={m.membershipId}>
                  <td>{m.displayName}{m.membershipId === self?.membershipId && <Badge bg="info" className="ms-2">You</Badge>}</td>
                  <td>{m.email}</td>
                  <td style={{ minWidth: 160 }}>
                    {editable && assignable.length > 0 ? (
                      <Form.Select
                        size="sm"
                        aria-label={`Role for ${m.displayName}`}
                        value={m.role.id}
                        onChange={(e) => void mutate(() => api(`/members/${m.membershipId}`, { method: 'PATCH', body: { roleId: e.target.value } }))}
                      >
                        {!assignable.some((r) => r.id === m.role.id) && <option value={m.role.id}>{m.role.name}</option>}
                        {assignable.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                      </Form.Select>
                    ) : (
                      m.role.name
                    )}
                  </td>
                  <td><Badge bg={m.status === 'active' ? 'success' : 'warning'}>{m.status}</Badge></td>
                  <td className="text-end text-nowrap">
                    {editable && (
                      <>
                        <Button
                          size="sm"
                          variant="outline-secondary"
                          className="me-2"
                          onClick={() => void mutate(() => api(`/members/${m.membershipId}`, {
                            method: 'PATCH', body: { status: m.status === 'active' ? 'suspended' : 'active' },
                          }))}
                        >
                          {m.status === 'active' ? 'Suspend' : 'Reactivate'}
                        </Button>
                        <Button size="sm" variant="outline-danger" onClick={() => setRemoving(m)}>Remove</Button>
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </Card>

      <RequirePermission permissions={['members:invite']}>
        <Row className="g-4">
          <Col lg={5}>
            <InviteForm roles={assignable} onInvited={load} />
          </Col>
          <Col lg={7}>
            <Card>
              <Card.Header>Pending invitations</Card.Header>
              {invitations.length === 0 ? (
                <Card.Body className="text-secondary">No pending invitations.</Card.Body>
              ) : (
                <Table responsive className="mb-0 align-middle">
                  <tbody>
                    {invitations.map((i) => (
                      <tr key={i.id}>
                        <td>{i.email}</td>
                        <td>{i.role.name}</td>
                        <td className="small text-secondary">expires {new Date(i.expiresAt).toLocaleDateString()}</td>
                        <td className="text-end">
                          <Button size="sm" variant="outline-danger" onClick={() => void mutate(() => api(`/invitations/${i.id}`, { method: 'DELETE' }))}>
                            Revoke
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </Card>
          </Col>
        </Row>
      </RequirePermission>

      <Modal show={!!removing} onHide={() => setRemoving(null)} centered>
        <Modal.Header closeButton><Modal.Title>Remove member</Modal.Title></Modal.Header>
        <Modal.Body>Remove <strong>{removing?.displayName}</strong> from this workspace? They lose access immediately.</Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setRemoving(null)}>Cancel</Button>
          <Button
            variant="danger"
            onClick={() => {
              const target = removing!;
              setRemoving(null);
              void mutate(() => api(`/members/${target.membershipId}`, { method: 'DELETE' }));
            }}
          >
            Remove
          </Button>
        </Modal.Footer>
      </Modal>
    </Container>
  );
}

function InviteForm({ roles, onInvited }: { roles: Role[]; onInvited: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [roleId, setRoleId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [sent, setSent] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSent(null);
    try {
      await api('/invitations', { method: 'POST', body: { email, roleId } });
      setSent(email);
      setEmail('');
      await onInvited();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <Card.Header>Invite someone</Card.Header>
      <Card.Body>
        <Form onSubmit={submit}>
          <ErrorAlert error={error} />
          {sent && <p className="text-success small">Invitation sent to {sent}.</p>}
          <Form.Group className="mb-3" controlId="inviteEmail">
            <Form.Label>Email</Form.Label>
            <Form.Control type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Form.Group>
          <Form.Group className="mb-3" controlId="inviteRole">
            <Form.Label>Role</Form.Label>
            <Form.Select value={roleId} onChange={(e) => setRoleId(e.target.value)} required>
              <option value="">Choose a role…</option>
              {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </Form.Select>
          </Form.Group>
          <Button type="submit" disabled={busy}>{busy && <Spinner size="sm" className="me-2" />}Send invitation</Button>
        </Form>
      </Card.Body>
    </Card>
  );
}
