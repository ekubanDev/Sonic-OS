import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenStore } from '../api/client';
import { AuthProvider } from '../auth/AuthContext';
import { mockFetch, tokenBody } from '../test/fetchMock';
import { fakeMe } from '../test/renderWithAuth';
import { LoginPage } from './LoginPage';

function renderLogin(from?: string) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/login', state: from ? { from } : null }]}>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/" element={<p>dashboard</p>} />
          <Route path="/admin/members" element={<p>members page</p>} />
          <Route path="*" element={<p>elsewhere</p>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
}

async function fillAndSubmit(password = 'violet-tempo-harbor-91') {
  await userEvent.type(screen.getByLabelText('Email'), 'me@example.test');
  await userEvent.type(screen.getByLabelText('Password'), password);
  await userEvent.click(screen.getByRole('button', { name: /sign in/i }));
}

describe('LoginPage (with real AuthProvider)', () => {
  afterEach(() => tokenStore.set(null));

  it('signs in, loads the profile and returns to the original destination', async () => {
    const m = mockFetch({
      'POST /auth/refresh': { status: 401, body: { error: 'SESSION_EXPIRED' } },
      'POST /auth/login': { status: 200, body: tokenBody('tok') },
      'GET /auth/me': { status: 200, body: fakeMe(['members:read']) },
    });
    renderLogin('/admin/members');
    await fillAndSubmit();
    expect(await screen.findByText('members page')).toBeInTheDocument();
    expect(tokenStore.get()).toBe('tok');
    expect(m.count('POST /auth/login')).toBe(1);
  });

  it('refuses open redirects to other origins', async () => {
    mockFetch({
      'POST /auth/refresh': { status: 401 },
      'POST /auth/login': { status: 200, body: tokenBody() },
      'GET /auth/me': { status: 200, body: fakeMe() },
    });
    renderLogin('//evil.example/phish');
    await fillAndSubmit();
    expect(await screen.findByText('dashboard')).toBeInTheDocument();
  });

  it('shows a generic error and clears the password on bad credentials', async () => {
    mockFetch({
      'POST /auth/refresh': { status: 401 },
      'POST /auth/login': { status: 401, body: { error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } },
    });
    renderLogin();
    await fillAndSubmit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid email or password');
    expect(screen.getByLabelText('Password')).toHaveValue('');
  });

  it('offers to resend verification for unverified accounts', async () => {
    const m = mockFetch({
      'POST /auth/refresh': { status: 401 },
      'POST /auth/login': { status: 403, body: { error: 'EMAIL_NOT_VERIFIED', message: 'Verify your email' } },
      'POST /auth/resend-verification': { status: 202, body: {} },
    });
    renderLogin();
    await fillAndSubmit();
    await userEvent.click(await screen.findByRole('button', { name: /resend verification/i }));
    await waitFor(() => expect(m.count('POST /auth/resend-verification')).toBe(1));
    expect(screen.getByText(/on its way/i)).toBeInTheDocument();
  });

  it('restores an existing session from the refresh cookie on load', async () => {
    mockFetch({
      'POST /auth/refresh': { status: 200, body: tokenBody('restored') },
      'GET /auth/me': { status: 200, body: fakeMe() },
    });
    renderLogin();
    // GuestOnlyRoute is not used here, so assert on the provider state via the token store.
    await waitFor(() => expect(tokenStore.get()).toBe('restored'));
  });
});
