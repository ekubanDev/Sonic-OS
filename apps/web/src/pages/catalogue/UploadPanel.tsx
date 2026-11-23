import { FormEvent, useState } from 'react';
import { Alert, Button, Card, Col, Form, Row, Spinner } from 'react-bootstrap';
import { api } from '../../api/client';
import type { Asset, UploadAuthorization } from '../../api/catalogue';
import { ErrorAlert } from '../../components/ErrorAlert';
import { newKey } from './shared';

const KINDS = ['audio', 'stem', 'lyrics', 'image', 'video', 'document', 'other'];

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Three-step upload: create asset → presigned PUT (signed for this exact size/type/hash) → ask the
 * SERVER to verify. The asset is only "verified" if the server's own checks pass.
 */
export function UploadPanel({ onDone }: { onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState('audio');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file) return;
    setBusy(true); setError(null); setDone(null);
    try {
      setStep('Hashing file…');
      const sha256 = await sha256Hex(file);
      setStep('Registering asset…');
      const key = newKey();
      const asset = await api<Asset>('/catalogue/assets', { method: 'POST', headers: { 'Idempotency-Key': key }, body: { name: name || file.name, assetKind: kind } });
      setStep('Authorising upload…');
      const auth = await api<UploadAuthorization>(`/catalogue/assets/${asset.id}/uploads`, {
        method: 'POST', headers: { 'Idempotency-Key': newKey() }, body: { filename: file.name, mimeType: file.type || 'application/octet-stream', sizeBytes: file.size, sha256 },
      });
      setStep('Uploading to quarantine…');
      const put = await fetch(auth.upload.url, { method: 'PUT', headers: auth.upload.headers, body: file });
      if (!put.ok) throw new Error(`Storage rejected the upload (${put.status})`);
      setStep('Server verification…');
      await api(`/catalogue/assets/uploads/${auth.uploadId}/complete`, { method: 'POST' });
      setDone(`${file.name} verified by the server.`);
      setFile(null); setName('');
      onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false); setStep('');
    }
  }
  return (
    <Card className="mb-4">
      <Card.Header>Upload</Card.Header>
      <Card.Body>
        <Form onSubmit={submit}>
          <ErrorAlert error={error} />
          {done && <Alert variant="success" className="py-2">{done}</Alert>}
          <Row className="g-3 align-items-end">
            <Col md={4}><Form.Group controlId="upload-file"><Form.Label>File</Form.Label><Form.Control type="file" onChange={(e) => setFile((e.target as HTMLInputElement).files?.[0] ?? null)} /></Form.Group></Col>
            <Col md={3}><Form.Group controlId="upload-name"><Form.Label>Name</Form.Label><Form.Control value={name} placeholder={file?.name} onChange={(e) => setName(e.target.value)} /></Form.Group></Col>
            <Col md={2}><Form.Group controlId="upload-kind"><Form.Label>Kind</Form.Label><Form.Select value={kind} onChange={(e) => setKind(e.target.value)}>{KINDS.map((k) => <option key={k}>{k}</option>)}</Form.Select></Form.Group></Col>
            <Col md={3}><Button type="submit" disabled={!file || busy}>{busy && <Spinner size="sm" className="me-2" />}{busy ? step : 'Upload'}</Button></Col>
          </Row>
        </Form>
      </Card.Body>
    </Card>
  );
}
