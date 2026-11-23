# ADR-0004: RBAC with ranked roles, permission subsets and resource policies

- **Status:** Accepted (Module 01.2)
- **Decision:**
  - Permissions are `resource:action` keys (`database/004_seed_rbac.sql`). They must match `PERMISSIONS` in code, and a unit test checks this.
  - **One role per membership.** Five immutable system roles: owner 100, admin 80, manager 60, creator 40, viewer 10. Tenants may add custom roles ranked 1–99.
  - **Escalation rules** (`role-hierarchy.ts`, unit-tested):
    - Nobody may change their own membership.
    - Non-owners may manage or assign only roles ranked strictly below their own.
    - Only owners may grant the owner role.
    - A custom role may only contain permissions its author already holds. This blocks "admin creates a rank-10 role with `finance:approve`".
  - Authorisation is layered:
    1. A global `JwtAuthGuard` that denies by default.
    2. `@RequirePermissions(...)` on routes.
    3. Per-resource policy objects (`ProjectPolicy`: owners edit their own work; approval requires `publish:approve`).
    4. RLS underneath.
  - Admins can't approve financial actions (`finance:approve` is owner-only), which meets AGENTS.md's "authorisation before financial actions".
- **Consequences:** composite capabilities need a custom role rather than stacked roles, which keeps reasoning simple. Revisit if real customers need stacking.
