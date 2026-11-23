import { FormEvent, useEffect, useState } from 'react';
import { Alert, Button, Form, Spinner } from 'react-bootstrap';
import { Link } from 'react-router';
import { api } from '../api/client';
import { useHashToken } from '../auth/useHashToken';
import { AuthCard } from '../components/AuthCard';
import { ErrorAlert } from '../components/ErrorAlert';
import { passwordProblem, PasswordFields } from '../components/PasswordFields';

/**
 * Verification tokens are single-use, and StrictMode/dev re-mounts would fire
 * the request twice (the second failing). De-duplicate per token at module level.
 */
const verifications = new Map<string, Promise<{ message: string }>>();
function verifyOnce(token: string) {
  if (!verifications.has(token)) {
    verifications.set(token, api<{ message: string }>('/auth/verify-email', { method: 'POST', body: { token }, noRetry: true }));
  }
  return verifications.get(token)!;
}

export function VerifyEmailPage() {
  const token = useHashToken();
  const [state, setState] = useState<{ ok: boolean; message: string } | null>(
    token ? null : { ok: false, message: 'This verification link is invalid.' },
  );

  useEffect(() => {
    if (!token) return;
    verifyOnce(token)
      .then((r) => setState({ ok: true, message: r.message }))
      .catch((e: Error) => setState({ ok: false, message: e.message }));
  }, [token]);

  return (
    <AuthCard title="Email verification">
      {!state ? (
        <div className="text-center" role="status">
          <Spinner animation="border" />
        </div>
      ) : (
        <>
          <Alert variant={state.ok ? 'success' : 'danger'}>{state.message}</Alert>
          <Link to="/login">{state.ok ? 'Sign in' : 'Back to sign in'}</Link>
        </>
      )}
    </AuthCard>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ message: string }>('/auth/forgot-password', { method: 'POST', body: { email }, noRetry: true });
      setMessage(r.message);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Reset your password" footer={<Link to="/login">Back to sign in</Link>}>
      {message ? (
        <Alert variant="info">{message}</Alert>
      ) : (
        <Form onSubmit={submit}>
          <ErrorAlert error={error} />
          <p className="text-secondary">Enter your account email and we will send you a reset link.</p>
          <Form.Group className="mb-3" controlId="forgotEmail">
            <Form.Label>Email</Form.Label>
            <Form.Control type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
          </Form.Group>
          <Button type="submit" className="w-100" disabled={busy}>
            {busy && <Spinner size="sm" className="me-2" />}Send reset link
          </Button>
        </Form>
      )}
    </AuthCard>
  );
}

export function ResetPasswordPage() {
  const token = useHashToken();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = passwordProblem(password, confirm);
    if (problem) return setError(new Error(problem));
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ message: string }>('/auth/reset-password', { method: 'POST', body: { token, password }, noRetry: true });
      setDone(r.message);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  if (!token) {
    return (
      <AuthCard title="Choose a new password">
        <Alert variant="danger">This reset link is invalid. Please request a new one.</Alert>
        <Link to="/forgot-password">Request a new link</Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Choose a new password">
      {done ? (
        <>
          <Alert variant="success">{done}</Alert>
          <Link to="/login">Sign in</Link>
        </>
      ) : (
        <Form onSubmit={submit}>
          <ErrorAlert error={error} />
          <PasswordFields password={password} confirm={confirm} onPassword={setPassword} onConfirm={setConfirm} label="New password" />
          <Alert variant="secondary" className="small">Changing your password signs you out on every device.</Alert>
          <Button type="submit" className="w-100" disabled={busy}>
            {busy && <Spinner size="sm" className="me-2" />}Update password
          </Button>
        </Form>
      )}
    </AuthCard>
  );
}
