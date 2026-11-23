import React from 'react';
import { createRoot } from 'react-dom/client';
import { Container, Navbar, Card, Row, Col, Badge } from 'react-bootstrap';
import 'bootstrap/dist/css/bootstrap.min.css';

function App() {
  return <><Navbar bg="dark" data-bs-theme="dark"><Container><Navbar.Brand>SONIC OS</Navbar.Brand><Badge bg="secondary">Foundation</Badge></Container></Navbar>
    <Container className="py-5"><h1>Entertainment Control Center</h1><p className="text-secondary">Foundation shell — live operational metrics will be wired in subsequent modules.</p>
      <Row className="g-3">{['Projects & Catalog','Hermes Agents','Rights & Approvals','Distribution','Commerce & Finance','System Health'].map(label => <Col md={4} key={label}><Card><Card.Body><Card.Title>{label}</Card.Title><Card.Text>Not yet connected</Card.Text></Card.Body></Card></Col>)}</Row>
    </Container></>;
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
