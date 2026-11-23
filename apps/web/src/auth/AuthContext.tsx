import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, refreshSession, setSessionExpiredHandler, tokenStore } from '../api/client';
import type { Me, Permission, TokenResponse } from '../api/types';

type Status = 'loading' | 'authenticated' | 'anonymous';

export interface AuthState {
  status: Status;
  me: Me | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  switchTenant: (tenantId: string) => Promise<void>;
  reload: () => Promise<void>;
  /** UI convenience only — the server enforces every permission independently. */
  can: (...permissions: Permission[]) => boolean;
}

const AuthContext = createContext<AuthState | null>(null);

/** Refresh this long before the access token expires. */
const REFRESH_LEAD_MS = 60_000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [me, setMe] = useState<Me | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSession = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    tokenStore.set(null);
    setMe(null);
    setStatus('anonymous');
  }, []);

  // Proactively renew so users rarely hit a 401 mid-action.
  const scheduleRefresh = useCallback(
    (expiresInSeconds: number) => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      const delay = Math.max(expiresInSeconds * 1000 - REFRESH_LEAD_MS, 10_000);
      refreshTimer.current = setTimeout(async () => {
        const t = await refreshSession();
        if (t) scheduleRefresh(t.expiresIn);
        else clearSession();
      }, delay);
    },
    [clearSession],
  );

  const loadMe = useCallback(async () => {
    const profile = await api<Me>('/auth/me');
    setMe(profile);
    setStatus('authenticated');
  }, []);

  const adopt = useCallback(
    async (t: TokenResponse) => {
      tokenStore.set(t.accessToken);
      scheduleRefresh(t.expiresIn);
      await loadMe();
    },
    [loadMe, scheduleRefresh],
  );

  // Bootstrap: an existing refresh cookie restores the session after reload.
  useEffect(() => {
    setSessionExpiredHandler(clearSession);
    let cancelled = false;
    void (async () => {
      const t = await refreshSession().catch(() => null);
      if (cancelled) return;
      if (t) await adopt(t).catch(clearSession);
      else clearSession();
    })();
    return () => {
      cancelled = true;
      setSessionExpiredHandler(null);
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [adopt, clearSession]);

  const login = useCallback(
    async (email: string, password: string) => {
      const t = await api<TokenResponse>('/auth/login', { method: 'POST', body: { email, password }, noRetry: true });
      await adopt(t);
    },
    [adopt],
  );

  const logout = useCallback(async () => {
    try {
      await api<void>('/auth/logout', { method: 'POST', csrf: true, noRetry: true });
    } finally {
      clearSession();
    }
  }, [clearSession]);

  const switchTenant = useCallback(
    async (tenantId: string) => {
      const t = await api<TokenResponse>('/auth/switch-tenant', { method: 'POST', body: { tenantId }, csrf: true });
      await adopt(t);
    },
    [adopt],
  );

  const can = useCallback(
    (...permissions: Permission[]) => !!me && permissions.every((p) => me.permissions.includes(p)),
    [me],
  );

  const value = useMemo<AuthState>(
    () => ({ status, me, login, logout, switchTenant, reload: loadMe, can }),
    [status, me, login, logout, switchTenant, loadMe, can],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}

/** Exported for tests that need to inject a fixed auth state. */
export const AuthContextForTests = AuthContext;
