-- =============================================================================
-- 004_seed_rbac — permission catalogue and immutable system roles.
--
-- Permission keys are "<resource>:<action>". Code references them through the
-- Permission enum in apps/api/src/modules/rbac/permissions.ts; keep both in sync
-- (a unit test asserts they match).
-- =============================================================================

INSERT INTO permissions (key, description) VALUES
  ('tenant:read',     'View workspace settings'),
  ('tenant:update',   'Change workspace settings'),
  ('members:read',    'View workspace members'),
  ('members:invite',  'Invite people to the workspace'),
  ('members:manage',  'Change member roles, suspend or remove members'),
  ('roles:read',      'View roles and their permissions'),
  ('roles:manage',    'Create, edit and delete custom roles'),
  ('project:read',    'View projects'),
  ('project:create',  'Create projects'),
  ('project:update',  'Edit projects you created'),
  ('project:delete',  'Delete projects you created'),
  ('project:manage',  'Edit or delete any project in the workspace'),
  ('publish:approve', 'Approve irreversible publishing / distribution actions'),
  ('finance:read',    'View revenue, royalties and financial records'),
  ('finance:approve', 'Approve payouts and other financial actions'),
  ('audit:read',      'View the workspace audit log')
ON CONFLICT (key) DO NOTHING;

-- System roles (tenant_id NULL). Rank governs who may assign whom.
INSERT INTO roles (tenant_id, key, name, description, rank) VALUES
  (NULL, 'owner',   'Owner',   'Full control, including financial approvals and ownership.', 100),
  (NULL, 'admin',   'Admin',   'Manages members, roles and all content. Cannot approve finances.', 80),
  (NULL, 'manager', 'Manager', 'Runs productions and approves publishing.', 60),
  (NULL, 'creator', 'Creator', 'Creates projects and edits their own work.', 40),
  (NULL, 'viewer',  'Viewer',  'Read-only access.', 10)
ON CONFLICT ON CONSTRAINT roles_tenant_key_unique DO NOTHING;

INSERT INTO role_permissions (role_id, permission_key)
SELECT r.id, p.key
FROM roles r
JOIN permissions p ON
  CASE r.key
    WHEN 'owner'   THEN true
    WHEN 'admin'   THEN p.key <> 'finance:approve'
    WHEN 'manager' THEN p.key IN ('tenant:read', 'members:read', 'members:invite', 'roles:read',
                                  'project:read', 'project:create', 'project:update', 'project:delete',
                                  'project:manage', 'publish:approve', 'finance:read', 'audit:read')
    WHEN 'creator' THEN p.key IN ('tenant:read', 'members:read', 'roles:read',
                                  'project:read', 'project:create', 'project:update', 'project:delete')
    WHEN 'viewer'  THEN p.key IN ('tenant:read', 'members:read', 'roles:read', 'project:read')
    ELSE false
  END
WHERE r.tenant_id IS NULL
ON CONFLICT DO NOTHING;
