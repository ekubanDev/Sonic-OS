import { FormEvent, useState } from 'react';
import { Alert, Button, Form, Spinner } from 'react-bootstrap';
import { Link, useLocation } from 'react-router';
import { api } from '../api/client';
import { AuthCard } from '../components/AuthCard';
import { ErrorAlert } from '../components/ErrorAlert';
import { passwordProblem, PasswordFields } from '../components/PasswordFields';

export interface InviteState {
  invitationToken: string;
  email: string;
  tenantName: string;
}

export function RegisterPage() {
  const invite = (useLocation().state as InviteState | null) ?? null;
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState(invite?.email ?? '');
  const [organizationName, setOrganizationName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = passwordProblem(password, confirm);
    if (problem) {
      setError(new Error(problem));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body = invite
        ? { email, password, displayName, invitationToken: invite.invitationToken }
        : { email, password, displayName, organizationName };
      const res = await api<{ message: string }>('/auth/register', { method: 'POST', body, noRetry: true });
      setDone(res.message);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <AuthCard title={invite ? 'Account created' : 'Check your email'}>
        <Alert variant="success">{done}</Alert>
        <Link to="/login">Go to sign in</Link>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title={invite ? `Join ${invite.tenantName}` : 'Create your account'}
      footer={<>Already have an account? <Link to="/login">Sign in</Link></>}
    >
      <Form onSubmit={submit}>
        <ErrorAlert error={error} />
        <Form.Group className="mb-3" controlId="displayName">
          <Form.Label>Your name</Form.Label>
          <Form.Control value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={120} required autoFocus />
        </Form.Group>
        <Form.Group className="mb-3" controlId="regEmail">
          <Form.Label>Email</Form.Label>
          <Form.Control
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            readOnly={!!invite}
            maxLength={254}
            required
          />
        </Form.Group>
        {!invite && (
          <Form.Group className="mb-3" controlId="organizationName">
            <Form.Label>Workspace name</Form.Label>
            <Form.Control
              value={organizationName}
              onChange={(e) => setOrganizationName(e.target.value)}
              placeholder="e.g. your label, studio or artist name"
              maxLength={120}
              required
            />
            <Form.Text muted>You will be the owner of this workspace.</Form.Text>
          </Form.Group>
        )}
        <PasswordFields password={password} confirm={confirm} onPassword={setPassword} onConfirm={setConfirm} />
        <Button type="submit" className="w-100" disabled={busy}>
          {busy && <Spinner size="sm" className="me-2" />}Create account
        </Button>
      </Form>
    </AuthCard>
  );
}
