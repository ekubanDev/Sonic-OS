# ADR-0003: Access/refresh token strategy

- **Status:** Accepted (Module 01.2)
- **Decision:**
  - **Access token:** a JWT signed with HS256, valid for 15 minutes. Claims: `sub` (user), `sid` (session family), `tid` (active tenant), `typ`, `iss`, `aud`.
    - The algorithm is pinned on both sign and verify, which blocks `alg: none` and algorithm-confusion attacks.
    - The token carries **no roles or permissions**. On every request the guard reloads the user's status, whether the session is still live, and their membership and permissions in one query. Revocation, suspension and role changes therefore apply immediately.
    - The SPA keeps it in memory only.
  - **Refresh token:** 256 random bits, stored only as a SHA-256 digest, and delivered as an `httpOnly; SameSite=Strict; Secure; Path=/api/v1/auth` cookie.
    - It is replaced on every use.
    - Presenting a token that was already used revokes the whole session family and writes an audit event.
    - Sessions expire after 7 days idle (sliding), capped at 30 days absolute.
  - **CSRF:** cookie-authenticated endpoints (`refresh`, `logout`, `switch-tenant`) also require an `X-Sonic-CSRF: 1` header.
  - **Multi-tab:** the SPA serialises refreshes with the Web Locks API. Without it, two tabs refreshing at once would trigger reuse detection and log the user out.
  - **Email tokens:** verification (24 h), reset (30 min) and invitation (7 day) tokens are single-use, stored hashed, and placed in the URL *fragment*. The browser strips them from history after reading.
- **Alternatives considered:**
  - Stateless JWT only: can't revoke tokens. Rejected.
  - Server sessions only: simpler, but workers and future services would need shared session storage.
  - RS256/EdDSA with a public key set (JWKS): planned for when a second service needs to verify tokens. Moving from HS256 is a `TokenService`-only change.
- **Trade-off:** one extra indexed query per request. Cache it in Redis if it ever becomes a bottleneck.
