import { Alert, Badge, Card, Col, Container, Row } from 'react-bootstrap';
import { useAuth } from '../auth/AuthContext';

const AREAS = ['Projects & Catalog', 'Hermes Agents', 'Rights & Approvals', 'Distribution', 'Commerce & Finance', 'System Health'];

/** The foundation control-center shell, now workspace- and role-aware. */
export function DashboardPage() {
  const { me } = useAuth();
  return (
    <Container className="py-5">
      <h1>Entertainment Control Center</h1>
      {me?.tenant ? (
        <p className="text-secondary">
          {me.tenant.name} <Badge bg="secondary">{me.role?.name}</Badge>
        </p>
      ) : (
        <Alert variant="warning">You are not an active member of any workspace. Create one from the workspace menu.</Alert>
      )}
      <Row className="g-3">
        {AREAS.map((label) => (
          <Col md={4} key={label}>
            <Card>
              <Card.Body>
                <Card.Title>{label}</Card.Title>
                <Card.Text>Not yet connected</Card.Text>
              </Card.Body>
            </Card>
          </Col>
        ))}
      </Row>
    </Container>
  );
}

export function NotFoundPage() {
  return (
    <Container className="py-5">
      <h1 className="h3">Page not found</h1>
    </Container>
  );
}
