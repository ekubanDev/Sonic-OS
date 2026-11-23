import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { mockFetch } from '../test/fetchMock';
import { renderWithAuth } from '../test/renderWithAuth';
import { RegisterPage } from './RegisterPage';

describe('RegisterPage', () => {
  it('validates password length and confirmation before calling the API', async () => {
    const m = mockFetch({});
    renderWithAuth(<RegisterPage />, { me: null, path: '/register' });
    await userEvent.type(screen.getByLabelText('Your name'), 'Ana');
    await userEvent.type(screen.getByLabelText('Email'), 'ana@example.test');
    await userEvent.type(screen.getByLabelText('Workspace name'), 'Ana Records');
    await userEvent.type(screen.getByLabelText('Password'), 'violet-tempo-harbor-91');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'different-passphrase-1');
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/do not match/);
    expect(m.fn).not.toHaveBeenCalled();
  });

  it('submits and shows the check-your-email message', async () => {
    const m = mockFetch({ 'POST /auth/register': { status: 202, body: { message: 'Check your email to verify your account.' } } });
    renderWithAuth(<RegisterPage />, { me: null, path: '/register' });
    await userEvent.type(screen.getByLabelText('Your name'), 'Ana');
    await userEvent.type(screen.getByLabelText('Email'), 'ana@example.test');
    await userEvent.type(screen.getByLabelText('Workspace name'), 'Ana Records');
    await userEvent.type(screen.getByLabelText('Password'), 'violet-tempo-harbor-91');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'violet-tempo-harbor-91');
    await userEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByText(/check your email to verify/i)).toBeInTheDocument();
    expect(JSON.parse(String(m.calls[0].init.body))).toEqual({
      email: 'ana@example.test', password: 'violet-tempo-harbor-91', displayName: 'Ana', organizationName: 'Ana Records',
    });
  });
});
