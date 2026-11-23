import { FormEvent, useState } from 'react';
import { Badge, Button, Card, Container, Form, Modal, Spinner, Table } from 'react-bootstrap';
import { Link, useParams } from 'react-router';
import { api } from '../../api/client';
import type { Artist, ArtistDetail } from '../../api/catalogue';
import { useAuth } from '../../auth/AuthContext';
import { ErrorAlert } from '../../components/ErrorAlert';
import { StatusBadge, when } from '../agents/shared';
import { Loading, useLoad } from './shared';

/** Artist Registry: human, virtual and hybrid artists. */
export function ArtistRegistryPage() {
  const { can, me } = useAuth();
  const { data, error, reload } = useLoad(() => api<Artist[]>('/artists'), [me?.tenant?.id]);
  const [show, setShow] = useState(false);
  return (
    <Container className="py-4">
      <div className="d-flex justify-content-between align-items-center mb-3">
        <h1 className="h3 mb-0">Artist registry</h1>
        {can('catalogue:write') && <Button onClick={() => setShow(true)}>New artist</Button>}
      </div>
      <Loading data={data} error={error}>
        <Table responsive hover className="align-middle">
          <caption className="visually-hidden">Artists</caption>
          <thead><tr><th scope="col">Name</th><th scope="col">Type</th><th scope="col">Status</th><th scope="col">Created</th></tr></thead>
          <tbody>
            {data?.length === 0 && <tr><td colSpan={4} className="text-secondary">No artists yet.</td></tr>}
            {data?.map((a) => (
              <tr key={a.id}>
                <td><Link to={`/catalogue/artists/${a.id}`}>{a.name}</Link></td>
                <td><Badge bg="light" text="dark" className="border">{a.artistType}</Badge></td>
                <td><StatusBadge status={a.status} /></td>
                <td className="small">{when(a.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Loading>
      <NewArtist show={show} onClose={() => setShow(false)} onDone={() => { setShow(false); reload(); }} />
    </Container>
  );
}

function NewArtist({ show, onClose, onDone }: { show: boolean; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('');
  const [artistType, setType] = useState('human');
  const [bio, setBio] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/artists', { method: 'POST', body: { name, artistType, ...(bio ? { bio } : {}) } });
      setName(''); setBio('');
      onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal show={show} onHide={onClose} aria-labelledby="new-artist-title">
      <Form onSubmit={submit}>
        <Modal.Header closeButton><Modal.Title id="new-artist-title" as="h2" className="h5">New artist</Modal.Title></Modal.Header>
        <Modal.Body>
          <ErrorAlert error={error} />
          <Form.Group className="mb-3" controlId="artist-name"><Form.Label>Name</Form.Label><Form.Control value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} /></Form.Group>
          <Form.Group className="mb-3" controlId="artist-type"><Form.Label>Type</Form.Label>
            <Form.Select value={artistType} onChange={(e) => setType(e.target.value)}><option value="human">Human</option><option value="virtual">Virtual (AI persona)</option><option value="hybrid">Hybrid</option></Form.Select>
            <Form.Text muted>Virtual and hybrid artists need documented consent for any likeness or voice reference.</Form.Text>
          </Form.Group>
          <Form.Group controlId="artist-bio"><Form.Label>Bio</Form.Label><Form.Control as="textarea" rows={3} value={bio} onChange={(e) => setBio(e.target.value)} maxLength={5000} /></Form.Group>
        </Modal.Body>
        <Modal.Footer><Button variant="outline-secondary" onClick={onClose}>Cancel</Button><Button type="submit" disabled={busy || !name.trim()}>{busy && <Spinner size="sm" className="me-2" />}Create</Button></Modal.Footer>
      </Form>
    </Modal>
  );
}

/** Artist profile with immutable persona versions and their reference authorisation state. */
export function ArtistProfilePage() {
  const { id } = useParams();
  const { data, error } = useLoad(() => api<ArtistDetail>(`/artists/${id}`), [id]);
  return (
    <Container className="py-4">
      <div className="mb-2"><Link to="/catalogue/artists">← Artist registry</Link></div>
      <Loading data={data} error={error}>
        {data && (
          <>
            <h1 className="h3">{data.name} <Badge bg="light" text="dark" className="border fs-6">{data.artistType}</Badge></h1>
            {data.bio && <p>{data.bio}</p>}
            <h2 className="h5 mt-4">Persona versions</h2>
            {data.personas.length === 0 && <p className="text-secondary">No persona defined.</p>}
            {data.personas.map((p) => (
              <Card key={p.id} className="mb-3">
                <Card.Header>v{p.version} — {p.displayName} <StatusBadge status={p.status} /></Card.Header>
                <Card.Body>
                  <p>{p.personaSummary}</p>
                  {p.references.length > 0 && (
                    <Table size="sm" className="mb-0">
                      <caption>Reference material</caption>
                      <thead><tr><th scope="col">Kind</th><th scope="col">Description</th><th scope="col">Authorisation</th></tr></thead>
                      <tbody>{p.references.map((r) => (
                        <tr key={r.id}><td>{r.referenceKind}</td><td>{r.description ?? '—'}</td><td><StatusBadge status={r.authorizationStatus} /></td></tr>
                      ))}</tbody>
                    </Table>
                  )}
                </Card.Body>
              </Card>
            ))}
          </>
        )}
      </Loading>
    </Container>
  );
}
