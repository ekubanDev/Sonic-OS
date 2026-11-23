import { FormEvent, useState } from 'react';
import { Badge, Button, Container, Form, Modal, Nav, Navbar, NavDropdown, Spinner } from 'react-bootstrap';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { RequirePermission } from '../auth/guards';
import { ErrorAlert } from './ErrorAlert';

function NewWorkspaceModal({ show, onHide }: { show: boolean; onHide: () => void }) {
  const { switchTenant } = useAuth();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const t = await api<{ id: string }>('/tenants', { method: 'POST', body: { name } });
      await switchTenant(t.id);
      setName('');
      onHide();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal show={show} onHide={onHide} centered>
      <Form onSubmit={submit}>
        <Modal.Header closeButton>
          <Modal.Title>New workspace</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <ErrorAlert error={error} />
          <Form.Group controlId="workspaceName">
            <Form.Label>Workspace name</Form.Label>
            <Form.Control value={name} onChange={(e) => setName(e.target.value)} maxLength={120} required autoFocus />
          </Form.Group>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={onHide}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy && <Spinner size="sm" className="me-2" />}Create</Button>
        </Modal.Footer>
      </Form>
    </Modal>
  );
}

export function AppLayout() {
  const { me, logout, switchTenant } = useAuth();
  const navigate = useNavigate();
  const [showNew, setShowNew] = useState(false);

  async function signOut(everywhere = false) {
    if (everywhere) await api('/auth/logout-all', { method: 'POST' }).catch(() => undefined);
    await logout();
    navigate('/login', { replace: true });
  }

  return (
    <>
      <Navbar bg="dark" data-bs-theme="dark" expand="md">
        <Container>
          <Navbar.Brand as={NavLink} to="/">SONIC OS</Navbar.Brand>
          <Navbar.Toggle aria-controls="main-nav" />
          <Navbar.Collapse id="main-nav">
            <Nav className="me-auto">
              <Nav.Link as={NavLink} to="/" end>Dashboard</Nav.Link>
              <RequirePermission permissions={['catalogue:read']}>
                <NavDropdown title="Catalogue" id="catalogue-nav">
                  <NavDropdown.Item as={NavLink} to="/catalogue" end>Music catalogue</NavDropdown.Item>
                  <NavDropdown.Item as={NavLink} to="/catalogue/artists">Artists</NavDropdown.Item>
                  <NavDropdown.Item as={NavLink} to="/catalogue/assets">Media library</NavDropdown.Item>
                </NavDropdown>
              </RequirePermission>
              <RequirePermission permissions={['rights:read']}>
                <NavDropdown title="Rights" id="rights-nav">
                  <NavDropdown.Item as={NavLink} to="/rights" end>Rights registry</NavDropdown.Item>
                  <NavDropdown.Item as={NavLink} to="/rights/clearances">Clearance queue</NavDropdown.Item>
                  <NavDropdown.Item as={NavLink} to="/rights/disputes">Disputes</NavDropdown.Item>
                  <NavDropdown.Item as={NavLink} to="/rights/provenance">Provenance</NavDropdown.Item>
                  <RequirePermission permissions={['originality:read']}>
                    <NavDropdown.Item as={NavLink} to="/rights/originality">Originality</NavDropdown.Item>
                  </RequirePermission>
                </NavDropdown>
              </RequirePermission>
              <RequirePermission permissions={['agents:read']}>
                <NavDropdown title="Agents" id="agents-nav">
                  <NavDropdown.Item as={NavLink} to="/agents/runs" end>Execution history</NavDropdown.Item>
                  <NavDropdown.Item as={NavLink} to="/agents/approvals">Approval queue</NavDropdown.Item>
                  <NavDropdown.Item as={NavLink} to="/agents/workflows">Workflow monitor</NavDropdown.Item>
                  <NavDropdown.Item as={NavLink} to="/agents" end>Agent registry</NavDropdown.Item>
                  <RequirePermission permissions={['budgets:read']}>
                    <NavDropdown.Item as={NavLink} to="/agents/budget">Budget</NavDropdown.Item>
                  </RequirePermission>
                  <RequirePermission permissions={['agent_logs:read']}>
                    <NavDropdown.Item as={NavLink} to="/agents/logs">Execution logs</NavDropdown.Item>
                  </RequirePermission>
                </NavDropdown>
              </RequirePermission>
              <RequirePermission permissions={['members:read']}>
                <NavDropdown title="Administration" id="admin-nav">
                  <NavDropdown.Item as={NavLink} to="/admin/members">Members</NavDropdown.Item>
                  <RequirePermission permissions={['roles:read']}>
                    <NavDropdown.Item as={NavLink} to="/admin/roles">Roles &amp; permissions</NavDropdown.Item>
                  </RequirePermission>
                  <RequirePermission permissions={['audit:read']}>
                    <NavDropdown.Item as={NavLink} to="/admin/audit">Audit log</NavDropdown.Item>
                  </RequirePermission>
                </NavDropdown>
              </RequirePermission>
            </Nav>
            <Nav>
              <NavDropdown title={me?.tenant?.name ?? 'No workspace'} id="tenant-switcher" align="end">
                <NavDropdown.Header>Workspaces</NavDropdown.Header>
                {me?.memberships.map((m) => (
                  <NavDropdown.Item
                    key={m.tenantId}
                    active={m.tenantId === me.tenant?.id}
                    onClick={() => m.tenantId !== me.tenant?.id && void switchTenant(m.tenantId).then(() => navigate('/'))}
                  >
                    {m.tenantName} <Badge bg="secondary" className="ms-1">{m.role.name}</Badge>
                  </NavDropdown.Item>
                ))}
                <NavDropdown.Divider />
                <NavDropdown.Item onClick={() => setShowNew(true)}>+ New workspace</NavDropdown.Item>
              </NavDropdown>
              <NavDropdown title={me?.user.displayName ?? 'Account'} id="user-menu" align="end">
                <NavDropdown.ItemText className="small text-secondary">{me?.user.email}</NavDropdown.ItemText>
                <NavDropdown.Divider />
                <NavDropdown.Item onClick={() => void signOut()}>Sign out</NavDropdown.Item>
                <NavDropdown.Item onClick={() => void signOut(true)}>Sign out of all devices</NavDropdown.Item>
              </NavDropdown>
            </Nav>
          </Navbar.Collapse>
        </Container>
      </Navbar>
      <main>
        <Outlet />
      </main>
      <NewWorkspaceModal show={showNew} onHide={() => setShowNew(false)} />
    </>
  );
}
