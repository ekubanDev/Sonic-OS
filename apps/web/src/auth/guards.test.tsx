import { screen } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { fakeMe, renderWithAuth } from '../test/renderWithAuth';
import { ProtectedRoute, RequirePermission } from './guards';

const protectedTree = (
  <Routes>
    <Route element={<ProtectedRoute permissions={['members:read']} />}>
      <Route path="/admin" element={<p>secret admin page</p>} />
    </Route>
    <Route path="/login" element={<p>login page</p>} />
  </Routes>
);

describe('route guards', () => {
  it('redirects anonymous users to /login', () => {
    renderWithAuth(protectedTree, { me: null, path: '/admin' });
    expect(screen.getByText('login page')).toBeInTheDocument();
    expect(screen.queryByText('secret admin page')).not.toBeInTheDocument();
  });

  it('shows a spinner while the session is being restored', () => {
    renderWithAuth(protectedTree, { status: 'loading', me: null, path: '/admin' });
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('blocks signed-in users lacking the permission', () => {
    renderWithAuth(protectedTree, { me: fakeMe(['project:read']), path: '/admin' });
    expect(screen.getByText(/access denied/i)).toBeInTheDocument();
    expect(screen.queryByText('secret admin page')).not.toBeInTheDocument();
  });

  it('renders for users with the permission', () => {
    renderWithAuth(protectedTree, { me: fakeMe(['members:read']), path: '/admin' });
    expect(screen.getByText('secret admin page')).toBeInTheDocument();
  });

  it('RequirePermission hides content unless every permission is held', () => {
    renderWithAuth(
      <>
        <RequirePermission permissions={['roles:read']}><p>one</p></RequirePermission>
        <RequirePermission permissions={['roles:read', 'roles:manage']}><p>two</p></RequirePermission>
      </>,
      { me: fakeMe(['roles:read']) },
    );
    expect(screen.getByText('one')).toBeInTheDocument();
    expect(screen.queryByText('two')).not.toBeInTheDocument();
  });
});
