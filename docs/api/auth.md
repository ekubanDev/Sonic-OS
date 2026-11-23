# API contract: authentication, tenancy and RBAC (Module 01.2)

Base path: `/api/v1`. All bodies are JSON. Validation:
- Fields not declared in the request schema are **rejected** with 400 `VALIDATION_FAILED`.
- Emails are trimmed and lower-cased.

**Authentication.** Unless marked 🌐 (public), endpoints need `Authorization: Bearer <accessToken>`. Endpoints marked 🍪 use the refresh cookie and also need the header `X-Sonic-CSRF: 1`.

**Tenant scope.** Tenant-scoped endpoints act on the caller's *active* tenant (the `tid` in the token). No endpoint accepts a tenant id in the URL or body, except `switch-tenant`, which checks membership.

## Error shape

```json
{ "statusCode": 403, "error": "FORBIDDEN", "message": "…", "requestId": "uuid" }
```

`error` is a stable code. Clients should branch on it, not on `message`:

| Code | Meaning |
|---|---|
| `VALIDATION_FAILED` | Request failed validation; `message` is a string array. |
| `UNAUTHENTICATED` | Missing, invalid or expired access token. |
| `INVALID_CREDENTIALS` | Wrong email or password. Also returned for unknown accounts and locked accounts. |
| `EMAIL_NOT_VERIFIED` | Correct password, but the email isn't verified yet. |
| `ACCOUNT_DISABLED` | Correct password, but the account is disabled. |
| `SESSION_EXPIRED` | Session revoked or expired (logout, password reset, refresh-token reuse, idle or absolute timeout). |
| `INVALID_TOKEN` | Email/reset/invitation token is invalid, used or expired. |
| `CSRF_HEADER_MISSING` | A 🍪 endpoint was called without `X-Sonic-CSRF: 1`. |
| `TENANT_REQUIRED` | No active membership in the token's tenant (removed, suspended, or the tenant is suspended). |
| `FORBIDDEN` | Missing permission, a role-rank rule, or a resource policy. |
| `NOT_FOUND` | Doesn't exist, **or** belongs to another tenant (deliberately indistinguishable). |
| `CONFLICT` | Duplicate, or a business invariant (for example, the last owner). |
| `RATE_LIMITED` | Too many requests (429). |
| `INTERNAL_ERROR` | Unexpected failure; no details are exposed. |

## Auth: `/auth`

| Method & path | Auth | Rate limit (per IP) | Request | Success |
|---|---|---|---|---|
| `POST /auth/register` | 🌐 | 5/min | `{email, password, displayName, organizationName}` or `{email, password, displayName, invitationToken}` | **202** `{message}` (self-signup; email sent), or **201** `{message}` (via invitation; already verified) |
| `POST /auth/login` | 🌐 | 10/min | `{email, password, tenantId?}` | **200** `{accessToken, tokenType:"Bearer", expiresIn}` + `Set-Cookie: sonic_rt` |
| `POST /auth/refresh` | 🍪 | 30/min | – | **200**, same as login; the cookie is rotated |
| `POST /auth/logout` | 🍪 | – | – | **204**; session revoked, cookie cleared |
| `POST /auth/logout-all` | Bearer | – | – | **204**; every session of the user revoked |
| `POST /auth/switch-tenant` | Bearer + 🍪 | – | `{tenantId}` | **200**, same as login, scoped to the new tenant |
| `GET /auth/me` | Bearer | – | – | **200** `{user, tenant, role, permissions[], memberships[]}` |
| `POST /auth/verify-email` | 🌐 | 10/min | `{token}` | **200** `{message}` |
| `POST /auth/resend-verification` | 🌐 | 3/min | `{email}` | **202**, generic message |
| `POST /auth/forgot-password` | 🌐 | 3/min | `{email}` | **202**, generic message |
| `POST /auth/reset-password` | 🌐 | 5/min | `{token, password}` | **200** `{message}`; all sessions revoked |

Behaviour that matters to clients:
- **Anti-enumeration.**
  - `register`, `forgot-password` and `resend-verification` respond identically whether or not the account exists.
  - Login returns `INVALID_CREDENTIALS` for unknown users, wrong passwords and locked accounts.
  - When someone registers with an existing email, the real owner gets a notice email.
- **Lockout.** 10 consecutive failures lock the account for 15 minutes.
- **Password policy.** 12–128 characters, not a common password, not too repetitive, and not containing the email's local part.
- **Tokens in email links.** Verification, reset and invitation tokens are 43-character base64url strings placed in the URL fragment: `/verify-email#token=…`, `/reset-password#token=…`, `/accept-invite#token=…`.
- **Refresh cookie.** `sonic_rt` is `HttpOnly; SameSite=Strict; Path=/api/v1/auth; Secure` (Secure is off only in local http development). It expires at the session's absolute lifetime.
- **Refresh-token reuse.** Presenting an already-rotated refresh token returns 401 and revokes the entire session.

## Tenants: `/tenants`

| Method & path | Permission | Request | Success |
|---|---|---|---|
| `GET /tenants` | (authenticated) | – | `MembershipSummary[]` for the switcher |
| `POST /tenants` | (authenticated) | `{name}` | **201** `Tenant`; caller becomes owner. Activate it with `switch-tenant`. |
| `GET /tenants/current` | `tenant:read` | – | `Tenant {id, name, slug, status, createdAt}` |
| `PATCH /tenants/current` | `tenant:update` | `{name}` | `Tenant` |

## Members: `/members`

| Method & path | Permission | Request | Success |
|---|---|---|---|
| `GET /members` | `members:read` | – | `Member[] {membershipId, userId, email, displayName, status, role{id,key,name,rank}, joinedAt}` |
| `PATCH /members/:membershipId` | `members:manage` | `{roleId?, status?: "active" or "suspended"}` | `Member` |
| `DELETE /members/:membershipId` | `members:manage` | – | **204** |

Rules:
- You can't change your own membership.
- Non-owners may act only on members ranked below them, and assign only roles ranked below them.
- A tenant can't lose its last owner (409).

## Invitations: `/invitations`

| Method & path | Permission | Request | Success |
|---|---|---|---|
| `GET /invitations` | `members:invite` | – | open `Invitation[]` |
| `POST /invitations` | `members:invite` (20/min) | `{email, roleId}` | **201** `Invitation`; replaces any open invitation for the same email |
| `DELETE /invitations/:id` | `members:invite` | – | **204** |
| `POST /invitations/preview` | 🌐 (10/min) | `{token}` | `{tenantName, roleName, email}` |
| `POST /invitations/accept` | (authenticated) | `{token}` | `{tenantId}`. The invitation's email must match the caller's. |

## Roles: `/roles`

| Method & path | Permission | Request | Success |
|---|---|---|---|
| `GET /roles` | `roles:read` | – | `Role[] {id, key, name, description, rank, isSystem, permissions[], memberCount}` |
| `GET /roles/permissions` | `roles:read` | – | `{key, description}[]` |
| `POST /roles` | `roles:manage` | `{key, name, description?, rank 1–99, permissions[]}` | **201** `Role` |
| `PATCH /roles/:id` | `roles:manage` | `{name?, description?, rank?, permissions?}` | `Role` |
| `DELETE /roles/:id` | `roles:manage` | – | **204** (409 if the role is assigned) |

Rules:
- System roles can't be changed.
- A custom role's rank must be below the actor's, and its permissions must be ones the actor holds.

## Projects: `/projects` (example resource for per-resource access checks)

| Method & path | Permission | Notes |
|---|---|---|
| `GET /projects`, `GET /projects/:id` | `project:read` | |
| `POST /projects` `{title}` | `project:create` | `createdBy` is set to the caller |
| `PATCH /projects/:id` `{title?, status?}` | `project:read` + policy | Edit needs `project:manage`, or `project:update` on your own project. Moving to or from `approved` needs `publish:approve`. |
| `DELETE /projects/:id` | `project:read` + policy | Needs `project:manage`, or `project:delete` on your own project. |

Statuses: `draft`, `in_production`, `in_review`, `approved`, `archived`.

## Audit: `/audit-events`

`GET /audit-events?limit=1..200&before=<id>` needs `audit:read`. Returns the active tenant's events, newest first.

Recorded actions:
- `auth.*`: registered, login, login_failed, logout, logout_all, refresh_token_reuse, email_verified, password_reset_requested, password_reset, tenant_switched
- `tenant.*`: created, updated
- `member.*`: updated, removed
- `invitation.*`: created, accepted, revoked
- `role.*`: created, updated, deleted
- `project.*`: created, updated, approved, deleted

## Health

`GET /health` 🌐 returns `{status:"ok", service:"sonic-api"}`. Unchanged from Module 01.
