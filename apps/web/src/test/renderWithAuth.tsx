import { render } from '@testing-library/react';
import { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { vi } from 'vitest';
import type { Me, Permission } from '../api/types';
import { AuthContextForTests, AuthState } from '../auth/AuthContext';

export function fakeMe(permissions: Permission[] = [], over: Partial<Me> = {}): Me {
  return {
    user: { id: 'u1', email: 'me@example.test', displayName: 'Me', emailVerified: true },
    tenant: { id: 't1', name: 'Label One', slug: 'label-one' },
    role: { key: 'admin', name: 'Admin' },
    permissions,
    memberships: [{ tenantId: 't1', tenantName: 'Label One', tenantSlug: 'label-one', role: { key: 'admin', name: 'Admin' } }],
    ...over,
  };
}

/** Renders `ui` at `path` with a fixed auth state (no network). */
export function renderWithAuth(ui: ReactNode, opts: { status?: AuthState['status']; me?: Me | null; path?: string; extraRoutes?: ReactNode } = {}) {
  const me = opts.me === undefined ? fakeMe() : opts.me;
  const state: AuthState = {
    status: opts.status ?? (me ? 'authenticated' : 'anonymous'),
    me,
    login: vi.fn(),
    logout: vi.fn(),
    switchTenant: vi.fn(),
    reload: vi.fn(),
    can: (...p) => !!me && p.every((x) => me.permissions.includes(x)),
  };
  return render(
    <AuthContextForTests.Provider value={state}>
      <MemoryRouter initialEntries={[opts.path ?? '/']}>
        <Routes>
          {opts.extraRoutes}
          <Route path="*" element={ui} />
        </Routes>
      </MemoryRouter>
    </AuthContextForTests.Provider>,
  );
}
