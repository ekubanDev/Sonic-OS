import { useEffect, useState } from 'react';
import { Alert, Button, Spinner } from 'react-bootstrap';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useHashToken } from '../auth/useHashToken';
import { AuthCard } from '../components/AuthCard';
import { LoginForm } from './LoginPage';
import type { InviteState } from './RegisterPage';

interface Preview {
  tenantName: string;
  roleName: string;
  email: string;
}

/**
 * Accept-invitation landing page. The token (from the URL fragment) is held in
 * component state, so the user can sign in inline without losing it.
 */
export function AcceptInvitePage() {
  const token = useHashToken();
  const { status, me, switchTenant } = useAuth();
  const navigate = useNavigate();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(token ? null : 'This invitation link is invalid.');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    api<Preview>('/invitations/preview', { method: 'POST', body: { token }, noRetry: true })
      .then(setPreview)
      .catch((e) => setError(errorMessage(e)));
  }, [token]);

  async function accept() {
    setBusy(true);
    try {
      const { tenantId } = await api<{ tenantId: string }>('/invitations/accept', { method: 'POST', body: { token } });
      await switchTenant(tenantId);
      navigate('/', { replace: true });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  if (error) {
    return (
      <AuthCard title="Invitation">
        <Alert variant="danger">{error}</Alert>
        <Link to="/">Go to SONIC OS</Link>
      </AuthCard>
    );
  }
  if (!preview || status === 'loading') {
    return (
      <AuthCard title="Invitation">
        <div className="text-center" role="status"><Spinner animation="border" /></div>
      </AuthCard>
    );
  }

  const intro = (
    <p>
      You have been invited to join <strong>{preview.tenantName}</strong> as <strong>{preview.roleName}</strong>.
    </p>
  );

  if (status === 'authenticated') {
    const mismatch = me?.user.email.toLowerCase() !== preview.email.toLowerCase();
    return (
      <AuthCard title={`Join ${preview.tenantName}`}>
        {intro}
        {mismatch ? (
          <Alert variant="warning">
            This invitation was sent to <strong>{preview.email}</strong>, but you are signed in as {me?.user.email}. Sign out and use the
            invited account.
          </Alert>
        ) : (
          <Button onClick={accept} disabled={busy} className="w-100">
            {busy && <Spinner size="sm" className="me-2" />}Accept invitation
          </Button>
        )}
      </AuthCard>
    );
  }

  const registerState: InviteState = { invitationToken: token!, email: preview.email, tenantName: preview.tenantName };
  return (
    <AuthCard title={`Join ${preview.tenantName}`}>
      {intro}
      <p className="text-secondary small mb-3">
        New to SONIC OS?{' '}
        <Link to="/register" state={registerState}>
          Create an account for {preview.email}
        </Link>
      </p>
      <hr />
      <p className="mb-3">Already have an account? Sign in to accept:</p>
      <LoginForm />
    </AuthCard>
  );
}
