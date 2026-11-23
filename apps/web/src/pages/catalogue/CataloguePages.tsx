import { useState } from 'react';
import { Button, Card, Col, Container, Row, Spinner, Tab, Table, Tabs } from 'react-bootstrap';
import { Link, useNavigate, useParams } from 'react-router';
import { api } from '../../api/client';
import type { Asset, Recording, RecordingDetail, SubjectKind, Work } from '../../api/catalogue';
import { useAuth } from '../../auth/AuthContext';
import { ErrorAlert } from '../../components/ErrorAlert';
import { StatusBadge, when } from '../agents/shared';
import { Disclaimer, Loading, shortId, useLoad } from './shared';
import { UploadPanel } from './UploadPanel';

/** Opens (creating if needed) the rights subject for a catalogue item, then navigates to its rights page. */
export function OpenRightsButton({ kind, entityId }: { kind: SubjectKind; entityId: string }) {
  const { can } = useAuth();
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!can('rights:read')) return null;
  async function open() {
    setBusy(true);
    try {
      const s = await api<{ id: string }>('/rights/subjects', { method: 'POST', body: { kind, entityId } });
      nav(`/rights/subjects/${s.id}`);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }
  return <><Button size="sm" variant="outline-primary" disabled={busy} onClick={() => void open()}>{busy && <Spinner size="sm" className="me-1" />}Rights &amp; clearance</Button><ErrorAlert error={error} /></>;
}

/** Music catalogue: compositions and recordings. */
export function MusicCataloguePage() {
  const { me } = useAuth();
  const works = useLoad(() => api<Work[]>('/catalogue/works'), [me?.tenant?.id]);
  const recs = useLoad(() => api<Recording[]>('/catalogue/recordings'), [me?.tenant?.id]);
  return (
    <Container className="py-4">
      <h1 className="h3 mb-3">Music catalogue</h1>
      <Tabs defaultActiveKey="recordings" className="mb-3">
        <Tab eventKey="recordings" title="Recordings">
          <Loading data={recs.data} error={recs.error}>
            <Table responsive hover className="align-middle">
              <caption className="visually-hidden">Recordings</caption>
              <thead><tr><th scope="col">Title</th><th scope="col">Artist</th><th scope="col">Composition</th><th scope="col">ISRC</th><th scope="col">Status</th></tr></thead>
              <tbody>
                {recs.data?.length === 0 && <tr><td colSpan={5} className="text-secondary">No recordings yet.</td></tr>}
                {recs.data?.map((r) => (
                  <tr key={r.id}><td><Link to={`/catalogue/recordings/${r.id}`}>{r.title}</Link></td><td>{r.artistName ?? '—'}</td><td>{r.workTitle ?? '—'}</td><td>{r.isrc ?? '—'}</td><td><StatusBadge status={r.status} /></td></tr>
                ))}
              </tbody>
            </Table>
          </Loading>
        </Tab>
        <Tab eventKey="works" title="Compositions">
          <Loading data={works.data} error={works.error}>
            <Table responsive hover className="align-middle">
              <caption className="visually-hidden">Compositions</caption>
              <thead><tr><th scope="col">Title</th><th scope="col">ISWC</th><th scope="col">Language</th><th scope="col">Status</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
              <tbody>
                {works.data?.length === 0 && <tr><td colSpan={5} className="text-secondary">No compositions yet.</td></tr>}
                {works.data?.map((w) => (
                  <tr key={w.id}><td>{w.title}</td><td>{w.iswc ?? '—'}</td><td>{w.language ?? '—'}</td><td><StatusBadge status={w.status} /></td><td><OpenRightsButton kind="work" entityId={w.id} /></td></tr>
                ))}
              </tbody>
            </Table>
          </Loading>
        </Tab>
      </Tabs>
    </Container>
  );
}

/** Recording details: versions, assets and the current clearance status. */
export function RecordingDetailPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const rec = useLoad(() => api<RecordingDetail>(`/catalogue/recordings/${id}`), [id]);
  return (
    <Container className="py-4">
      <div className="mb-2"><Link to="/catalogue">← Music catalogue</Link></div>
      <Loading data={rec.data} error={rec.error}>
        {rec.data && (
          <>
            <div className="d-flex justify-content-between align-items-start mb-3">
              <div>
                <h1 className="h3 mb-1">{rec.data.title}</h1>
                <div className="small text-secondary">{rec.data.artistName ?? 'No artist'} · {rec.data.workTitle ?? 'No composition'} · ISRC {rec.data.isrc ?? '—'}</div>
              </div>
              <div className="text-end"><StatusBadge status={rec.data.status} /><div className="mt-2"><OpenRightsButton kind="recording" entityId={rec.data.id} /></div></div>
            </div>
            {can('rights:read') && <p className="small text-secondary">Clearance status for this recording is shown on its Rights &amp; clearance page.</p>}
            <Disclaimer />
            <Row className="g-3">
              <Col lg={7}>
                <Card><Card.Header>Versions</Card.Header>
                  <Table size="sm" className="mb-0"><caption className="visually-hidden">Recording versions</caption>
                    <thead><tr><th scope="col">#</th><th scope="col">Kind</th><th scope="col">Duration</th><th scope="col">Created</th></tr></thead>
                    <tbody>{rec.data.versions.length === 0 ? <tr><td colSpan={4} className="text-secondary">No versions.</td></tr> : rec.data.versions.map((v) => (
                      <tr key={v.id}><td>v{v.version}</td><td>{v.versionKind}</td><td>{v.durationMs ? `${Math.round(v.durationMs / 1000)}s` : '—'}</td><td>{when(v.createdAt)}</td></tr>
                    ))}</tbody>
                  </Table>
                </Card>
              </Col>
              <Col lg={5}>
                <Card><Card.Header>Assets</Card.Header>
                  <Table size="sm" className="mb-0"><caption className="visually-hidden">Assets</caption>
                    <thead><tr><th scope="col">Name</th><th scope="col">Kind</th><th scope="col">Status</th></tr></thead>
                    <tbody>{rec.data.assets.length === 0 ? <tr><td colSpan={3} className="text-secondary">No assets.</td></tr> : rec.data.assets.map((a) => (
                      <tr key={a.id}><td><Link to={`/catalogue/assets?recordingId=${rec.data!.id}`}>{a.name}</Link></td><td>{a.assetKind}</td><td><StatusBadge status={a.status} /></td></tr>
                    ))}</tbody>
                  </Table>
                </Card>
              </Col>
            </Row>
          </>
        )}
      </Loading>
    </Container>
  );
}

/** Media asset library with server-verified uploads. */
export function MediaLibraryPage() {
  const { can, me } = useAuth();
  const { data, error, reload } = useLoad(() => api<Asset[]>('/catalogue/assets'), [me?.tenant?.id]);
  const [downloadError, setDownloadError] = useState<unknown>(null);
  async function download(id: string) {
    setDownloadError(null);
    try {
      const r = await api<{ url: string }>(`/catalogue/assets/${id}/download-url`);
      window.open(r.url, '_blank', 'noopener,noreferrer');
    } catch (e) {
      setDownloadError(e);
    }
  }
  return (
    <Container className="py-4">
      <h1 className="h3 mb-3">Media asset library</h1>
      {can('media:upload') && <UploadPanel onDone={reload} />}
      <ErrorAlert error={downloadError} />
      <Loading data={data} error={error}>
        <Table responsive hover className="align-middle">
          <caption className="visually-hidden">Media assets</caption>
          <thead><tr><th scope="col">Name</th><th scope="col">Kind</th><th scope="col">Status</th><th scope="col">Id</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
          <tbody>
            {data?.length === 0 && <tr><td colSpan={5} className="text-secondary">No assets yet.</td></tr>}
            {data?.map((a) => (
              <tr key={a.id}>
                <td>{a.name}</td><td>{a.assetKind}</td><td><StatusBadge status={a.status} /></td><td><code>{shortId(a.id)}</code></td>
                <td>{can('media:download') && a.status !== 'archived' && <Button size="sm" variant="outline-secondary" onClick={() => void download(a.id)}>Download</Button>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
        <p className="small text-secondary">Uploads stay in quarantine until the server verifies their size, SHA-256 and detected file type. Only verified files can be used as evidence or release material.</p>
      </Loading>
    </Container>
  );
}
