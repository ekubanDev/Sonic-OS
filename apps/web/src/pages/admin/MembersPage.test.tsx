import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Member, Role } from '../../api/types';
import { mockFetch } from '../../test/fetchMock';
import { fakeMe, renderWithAuth } from '../../test/renderWithAuth';
import { MembersPage } from './MembersPage';

const role = (key: string, rank: number): Role => ({
  id: `r-${key}`, key, name: key[0].toUpperCase() + key.slice(1), description: '', rank, isSystem: true, permissions: [], memberCount: 1,
});
const member = (id: string, name: string, r: Role): Member => ({
  membershipId: `m-${id}`, userId: id, email: `${id}@example.test`, displayName: name, status: 'active',
  role: { id: r.id, key: r.key, name: r.name, rank: r.rank }, joinedAt: '2026-01-01T00:00:00Z',
});

describe('MembersPage', () => {
  it('mirrors server rank rules: an admin can manage creators but not the owner or themself', async () => {
    const roles = [role('owner', 100), role('admin', 80), role('creator', 40), role('viewer', 10)];
    mockFetch({
      'GET /members': {
        status: 200,
        body: [member('o', 'Olive Owner', roles[0]), member('u1', 'Me', roles[1]), member('c', 'Cam Creator', roles[2])],
      },
      'GET /roles': { status: 200, body: roles },
      'GET /invitations': { status: 200, body: [] },
    });
    renderWithAuth(<MembersPage />, { me: fakeMe(['members:read', 'members:manage', 'members:invite', 'roles:read']) });

    const ownerRow = (await screen.findByText('Olive Owner')).closest('tr')!;
    const meRow = screen.getByText('Me').closest('tr')!;
    const creatorRow = screen.getByText('Cam Creator').closest('tr')!;

    expect(within(ownerRow).queryByRole('button', { name: /remove/i })).not.toBeInTheDocument();
    expect(within(meRow).queryByRole('combobox')).not.toBeInTheDocument();
    expect(within(creatorRow).getByRole('button', { name: /remove/i })).toBeInTheDocument();

    // Admin may only assign roles below admin.
    const options = within(within(creatorRow).getByRole('combobox')).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Creator', 'Viewer']);
    // Invite form offers the same restricted list.
    const inviteRole = screen.getByLabelText('Role');
    expect(within(inviteRole).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose a role…', 'Creator', 'Viewer']);
  });

  it('read-only members see no management controls', async () => {
    const roles = [role('owner', 100), role('viewer', 10)];
    mockFetch({ 'GET /members': { status: 200, body: [member('o', 'Olive Owner', roles[0]), member('u1', 'Me', roles[1])] } });
    renderWithAuth(<MembersPage />, { me: fakeMe(['members:read']) });
    await screen.findByText('Olive Owner');
    expect(screen.queryByRole('button', { name: /remove|suspend/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/invite someone/i)).not.toBeInTheDocument();
  });
});
