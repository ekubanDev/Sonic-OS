import { FormEvent, useState } from 'react';
import { Alert, Button, Form, Spinner } from 'react-bootstrap';
import { Link, useLocation, useNavigate } from 'react-router';
import { api, ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { AuthCard } from '../components/AuthCard';
import { ErrorAlert } from '../components/ErrorAlert';

/** Reusable sign-in form (also embedded on the accept-invitation page). */
export function LoginForm({ onSuccess }: { onSuccess?: () => void }) {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [resent, setResent] = useState(false);

  const unverified = error instanceof ApiError && error.code === 'EMAIL_NOT_VERIFIED';

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
      onSuccess?.();
    } catch (err) {
      setError(err);
      setPassword('');
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    await api('/auth/resend-verification', { method: 'POST', body: { email }, noRetry: true }).catch(() => undefined);
    setResent(true);
  }

  return (
    <Form onSubmit={submit} noValidate={false}>
      {unverified ? (
        <Alert variant="warning">
          Please verify your email address before signing in.{' '}
          {resent ? (
            <span>A new link is on its way.</span>
          ) : (
            <Button variant="link" className="p-0 align-baseline" onClick={resend}>
              Resend verification email
            </Button>
          )}
        </Alert>
      ) : (
        <ErrorAlert error={error} />
      )}
      <Form.Group className="mb-3" controlId="email">
        <Form.Label>Email</Form.Label>
        <Form.Control type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
      </Form.Group>
      <Form.Group className="mb-3" controlId="password">
        <Form.Label>Password</Form.Label>
        <Form.Control type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
      </Form.Group>
      <div className="d-flex justify-content-between align-items-center">
        <Link to="/forgot-password">Forgot password?</Link>
        <Button type="submit" disabled={busy}>
          {busy && <Spinner size="sm" className="me-2" />}Sign in
        </Button>
      </div>
    </Form>
  );
}

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from;
  // Only same-app relative paths are honoured (no open redirect).
  const target = from && from.startsWith('/') && !from.startsWith('//') ? from : '/';

  return (
    <AuthCard title="Sign in" footer={<>New to SONIC OS? <Link to="/register">Create an account</Link></>}>
      <LoginForm onSuccess={() => navigate(target, { replace: true })} />
    </AuthCard>
  );
}
