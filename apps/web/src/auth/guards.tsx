import { ReactNode } from 'react';
import { Alert, Container, Spinner } from 'react-bootstrap';
import { Navigate, Outlet, useLocation } from 'react-router';
import type { Permission } from '../api/types';
import { useAuth } from './AuthContext';

/**
 * Route guards. These shape the UI only; every protected API call is
 * independently authorised server-side, so bypassing them in devtools yields
 * nothing but 401/403 responses.
 */

export function FullPageSpinner() {
  return (
    <Container className="py-5 text-center" role="status" aria-label="Loading">
      <Spinner animation="border" />
    </Container>
  );
}

/** Requires a signed-in user; otherwise redirects to /login, remembering the destination. */
export function ProtectedRoute({ permissions = [] }: { permissions?: Permission[] }) {
  const { status, can } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <FullPageSpinner />;
  if (status === 'anonymous') return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (permissions.length > 0 && !can(...permissions)) {
    return (
      <Container className="py-5">
        <Alert variant="warning">
          <Alert.Heading>Access denied</Alert.Heading>
          You do not have permission to view this page in the current workspace.
        </Alert>
      </Container>
    );
  }
  return <Outlet />;
}

/** For login/register pages: signed-in users are sent to the dashboard. */
export function GuestOnlyRoute() {
  const { status } = useAuth();
  if (status === 'loading') return <FullPageSpinner />;
  if (status === 'authenticated') return <Navigate to="/" replace />;
  return <Outlet />;
}

/** Renders children only when the user holds every listed permission. */
export function RequirePermission({ permissions, children }: { permissions: Permission[]; children: ReactNode }) {
  const { can } = useAuth();
  return can(...permissions) ? <>{children}</> : null;
}
