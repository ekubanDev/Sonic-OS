import { ReactNode } from 'react';
import { Card, Col, Container, Row } from 'react-bootstrap';

/** Centered card layout shared by the public auth pages. */
export function AuthCard({ title, children, footer }: { title: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <Container className="py-5">
      <Row className="justify-content-center">
        <Col sm={10} md={7} lg={5}>
          <div className="text-center mb-4">
            <span className="fs-3 fw-bold">SONIC OS</span>
          </div>
          <Card className="shadow-sm">
            <Card.Body className="p-4">
              <h1 className="h4 mb-4">{title}</h1>
              {children}
            </Card.Body>
            {footer && <Card.Footer className="text-center bg-body">{footer}</Card.Footer>}
          </Card>
        </Col>
      </Row>
    </Container>
  );
}
