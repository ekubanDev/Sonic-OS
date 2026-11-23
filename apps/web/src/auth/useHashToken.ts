import { useEffect, useState } from 'react';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Pure: parses a well-formed one-time token from a URL fragment (`#token=...`). */
export function parseHashToken(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  return token && TOKEN_RE.test(token) ? token : null;
}

/**
 * Reads the one-time token from the URL fragment, then removes the fragment
 * from the address bar so the token does not linger in history, screenshots
 * or bookmarks. Fragments are never sent to servers, which is why emails put
 * tokens there rather than in the query string.
 *
 * The read happens in a pure state initialiser and the stripping in an
 * effect, because React StrictMode double-invokes initialisers (a side
 * effect there would make the second invocation see an empty hash).
 */
export function useHashToken(): string | null {
  const [token] = useState(() => parseHashToken(window.location.hash));
  useEffect(() => {
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);
  return token;
}
