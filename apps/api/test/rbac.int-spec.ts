import { bearer, createTestApp, login, PASSWORD, refreshCookie, Session, signUp, TestApp, tokenFromMail, uniqueEmail } from './support/app';

const CSRF: [string, string] = ['X-Sonic-CSRF', '1'];

interface Role { id: string; key: string; rank: number }

describe('Multi-tenancy & RBAC (integration)', () => {
  let t: TestApp;
  let roles: Record<string, Role>;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());

  async function systemRoles(s: Session): Promise<Record<string, Role>> {
    const res = await t.http.get('/api/v1/roles').set(...bearer(s)).expect(200);
    return Object.fromEntries((res.body as Role[]).map((r) => [r.key, r]));
  }

  /** Owner invites a new person with `roleKey`; they register via the invitation and sign in. */
  async function invite(ownerS: Session, roleKey: string, label = roleKey): Promise<Session & { membershipId: string }> {
    const email = uniqueEmail(label);
    await t.http.post('/api/v1/invitations').set(...bearer(ownerS)).send({ email, roleId: roles[roleKey].id }).expect(201);
    const token = tokenFromMail(t.mailer, email);
    await t.http.post('/api/v1/auth/register').send({ email, password: PASSWORD, displayName: label, invitationToken: token }).expect(201);
    const s = await login(t, email);
    const members = await t.http.get('/api/v1/members').set(...bearer(ownerS)).expect(200);
    const membershipId = members.body.find((m: { email: string }) => m.email === email).membershipId;
    return { ...s, membershipId };
  }

  describe('invitations', () => {
    let owner: Session;
    beforeAll(async () => {
      owner = await signUp(t, 'inviter', 'Invite Co');
      roles = await systemRoles(owner);
    });

    it('invitee registers via invitation: verified immediately, joins with the invited role, no personal workspace', async () => {
      const viewer = await invite(owner, 'viewer');
      const me = await t.http.get('/api/v1/auth/me').set(...bearer(viewer)).expect(200);
      expect(me.body.tenant.name).toBe('Invite Co');
      expect(me.body.role.key).toBe('viewer');
      expect(me.body.memberships).toHaveLength(1);
      expect(me.body.permissions).not.toContain('project:create');
    });

    it('preview reveals only the invitation details; tokens are single-use', async () => {
      const email = uniqueEmail('preview');
      await t.http.post('/api/v1/invitations').set(...bearer(owner)).send({ email, roleId: roles.creator.id }).expect(201);
      const token = tokenFromMail(t.mailer, email);
      const p = await t.http.post('/api/v1/invitations/preview').send({ token }).expect(200);
      expect(p.body).toEqual({ tenantName: 'Invite Co', roleName: 'Creator', email });
      await t.http.post('/api/v1/auth/register').send({ email, password: PASSWORD, displayName: 'p', invitationToken: token }).expect(201);
      await t.http.post('/api/v1/invitations/preview').send({ token }).expect(400);
    });

    it('an invitation cannot be used with a different email address', async () => {
      const email = uniqueEmail('intended');
      await t.http.post('/api/v1/invitations').set(...bearer(owner)).send({ email, roleId: roles.viewer.id }).expect(201);
      const token = tokenFromMail(t.mailer, email);
      await t.http.post('/api/v1/auth/register')
        .send({ email: uniqueEmail('interceptor'), password: PASSWORD, displayName: 'x', invitationToken: token })
        .expect(400);
      const other = await signUp(t, 'otheruser');
      await t.http.post('/api/v1/invitations/accept').set(...bearer(other)).send({ token }).expect(403);
    });

    it('an existing user accepts an invitation and can switch between workspaces', async () => {
      const existing = await signUp(t, 'multi', 'Own Studio');
      await t.http.post('/api/v1/invitations').set(...bearer(owner)).send({ email: existing.email, roleId: roles.manager.id }).expect(201);
      const token = tokenFromMail(t.mailer, existing.email);
      const accepted = await t.http.post('/api/v1/invitations/accept').set(...bearer(existing)).send({ token }).expect(200);

      const before = await t.http.get('/api/v1/auth/me').set(...bearer(existing)).expect(200);
      expect(before.body.tenant.name).toBe('Own Studio');
      expect(before.body.memberships).toHaveLength(2);

      const sw = await t.http.post('/api/v1/auth/switch-tenant')
        .set(...bearer(existing)).set('Cookie', existing.cookie).set(...CSRF)
        .send({ tenantId: accepted.body.tenantId }).expect(200);
      const after = await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${sw.body.accessToken}`).expect(200);
      expect(after.body.tenant.name).toBe('Invite Co');
      expect(after.body.role.key).toBe('manager');

      // The new active tenant survives a refresh (it is bound to the session).
      const r = await t.http.post('/api/v1/auth/refresh').set('Cookie', refreshCookie(sw)).set(...CSRF).expect(200);
      const again = await t.http.get('/api/v1/auth/me').set('Authorization', `Bearer ${r.body.accessToken}`).expect(200);
      expect(again.body.tenant.name).toBe('Invite Co');
    });

    it('cannot switch into a workspace you do not belong to', async () => {
      const stranger = await signUp(t, 'stranger');
      const me = await t.http.get('/api/v1/auth/me').set(...bearer(owner)).expect(200);
      await t.http.post('/api/v1/auth/switch-tenant')
        .set(...bearer(stranger)).set('Cookie', stranger.cookie).set(...CSRF)
        .send({ tenantId: me.body.tenant.id }).expect(403);
    });
  });

  describe('privilege-escalation defences', () => {
    let owner: Session;
    let admin: Session & { membershipId: string };
    let manager: Session & { membershipId: string };
    let ownerMembershipId: string;

    beforeAll(async () => {
      owner = await signUp(t, 'escowner', 'Escalation Inc');
      roles = await systemRoles(owner);
      admin = await invite(owner, 'admin', 'escadmin');
      manager = await invite(owner, 'manager', 'escmanager');
      const members = await t.http.get('/api/v1/members').set(...bearer(owner)).expect(200);
      ownerMembershipId = members.body.find((m: { email: string }) => m.email === owner.email).membershipId;
    });

    it('admin cannot promote anyone (or themself) to admin/owner', async () => {
      await t.http.patch(`/api/v1/members/${manager.membershipId}`).set(...bearer(admin)).send({ roleId: roles.owner.id }).expect(403);
      await t.http.patch(`/api/v1/members/${manager.membershipId}`).set(...bearer(admin)).send({ roleId: roles.admin.id }).expect(403);
      await t.http.patch(`/api/v1/members/${admin.membershipId}`).set(...bearer(admin)).send({ roleId: roles.owner.id }).expect(403);
    });

    it('admin cannot demote or remove the owner', async () => {
      await t.http.patch(`/api/v1/members/${ownerMembershipId}`).set(...bearer(admin)).send({ roleId: roles.viewer.id }).expect(403);
      await t.http.delete(`/api/v1/members/${ownerMembershipId}`).set(...bearer(admin)).expect(403);
    });

    it('admin can manage lower-ranked members', async () => {
      const res = await t.http.patch(`/api/v1/members/${manager.membershipId}`).set(...bearer(admin)).send({ roleId: roles.creator.id }).expect(200);
      expect(res.body.role.key).toBe('creator');
      await t.http.patch(`/api/v1/members/${manager.membershipId}`).set(...bearer(owner)).send({ roleId: roles.manager.id }).expect(200);
    });

    it('managers lack members:manage entirely', async () => {
      await t.http.patch(`/api/v1/members/${admin.membershipId}`).set(...bearer(manager)).send({ roleId: roles.viewer.id }).expect(403);
    });

    it('admin cannot invite at or above their own rank', async () => {
      await t.http.post('/api/v1/invitations').set(...bearer(admin)).send({ email: uniqueEmail('x'), roleId: roles.owner.id }).expect(403);
      await t.http.post('/api/v1/invitations').set(...bearer(admin)).send({ email: uniqueEmail('x'), roleId: roles.admin.id }).expect(403);
    });

    it('admin cannot mint a custom role with permissions they lack (finance:approve)', async () => {
      const res = await t.http.post('/api/v1/roles').set(...bearer(admin))
        .send({ key: 'bagman', name: 'Bagman', rank: 10, permissions: ['finance:approve'] }).expect(403);
      expect(res.body.error).toBe('FORBIDDEN');
      await t.http.post('/api/v1/roles').set(...bearer(admin))
        .send({ key: 'deputy', name: 'Deputy', rank: 80, permissions: [] }).expect(403);
    });

    it('custom roles work end-to-end and system roles are immutable', async () => {
      const created = await t.http.post('/api/v1/roles').set(...bearer(admin))
        .send({ key: 'ar_scout', name: 'A&R Scout', rank: 30, permissions: ['project:read', 'members:read'] }).expect(201);
      expect(created.body).toMatchObject({ isSystem: false, permissions: ['members:read', 'project:read'] });

      await t.http.patch(`/api/v1/roles/${roles.viewer.id}`).set(...bearer(owner)).send({ name: 'Hacked' }).expect(403);
      await t.http.delete(`/api/v1/roles/${roles.owner.id}`).set(...bearer(owner)).expect(403);

      // Role in use cannot be deleted.
      await t.http.patch(`/api/v1/members/${manager.membershipId}`).set(...bearer(owner)).send({ roleId: created.body.id }).expect(200);
      await t.http.delete(`/api/v1/roles/${created.body.id}`).set(...bearer(admin)).expect(409);
      await t.http.patch(`/api/v1/members/${manager.membershipId}`).set(...bearer(owner)).send({ roleId: roles.manager.id }).expect(200);
      await t.http.delete(`/api/v1/roles/${created.body.id}`).set(...bearer(admin)).expect(204);
    });

    it('the last owner cannot be demoted, and nobody may change their own membership', async () => {
      await t.http.patch(`/api/v1/members/${ownerMembershipId}`).set(...bearer(owner)).send({ roleId: roles.viewer.id }).expect(403);
      // A second owner may demote the first, but not leave the tenant ownerless.
      const owner2 = await invite(owner, 'owner', 'secondowner');
      await t.http.patch(`/api/v1/members/${ownerMembershipId}`).set(...bearer(owner2)).send({ roleId: roles.admin.id }).expect(200);
      await t.http.patch(`/api/v1/members/${ownerMembershipId}`).set(...bearer(owner2)).send({ roleId: roles.owner.id }).expect(200);
    });

    it('removing or suspending a member revokes their tenant access immediately', async () => {
      const victim = await invite(owner, 'viewer', 'suspended');
      await t.http.get('/api/v1/members').set(...bearer(victim)).expect(200);
      await t.http.patch(`/api/v1/members/${victim.membershipId}`).set(...bearer(owner)).send({ status: 'suspended' }).expect(200);
      const r = await t.http.get('/api/v1/members').set(...bearer(victim)).expect(403);
      expect(r.body.error).toBe('TENANT_REQUIRED');
      await t.http.delete(`/api/v1/members/${victim.membershipId}`).set(...bearer(owner)).expect(204);
      await t.http.get('/api/v1/projects').set(...bearer(victim)).expect(403);
    });
  });

  describe('resource-level access & tenant isolation (projects)', () => {
    let owner: Session;
    let creatorA: Session;
    let creatorB: Session;
    let viewer: Session;
    let otherTenant: Session;

    beforeAll(async () => {
      owner = await signUp(t, 'projowner', 'Project Label');
      roles = await systemRoles(owner);
      creatorA = await invite(owner, 'creator', 'creatora');
      creatorB = await invite(owner, 'creator', 'creatorb');
      viewer = await invite(owner, 'viewer', 'projviewer');
      otherTenant = await signUp(t, 'rival', 'Rival Label');
    });

    it('creators edit their own projects but not colleagues\'', async () => {
      const p = await t.http.post('/api/v1/projects').set(...bearer(creatorA)).send({ title: 'Debut EP' }).expect(201);
      await t.http.patch(`/api/v1/projects/${p.body.id}`).set(...bearer(creatorA)).send({ title: 'Debut EP (final)' }).expect(200);
      await t.http.patch(`/api/v1/projects/${p.body.id}`).set(...bearer(creatorB)).send({ title: 'mine now' }).expect(403);
      await t.http.delete(`/api/v1/projects/${p.body.id}`).set(...bearer(creatorB)).expect(403);
      // Owner holds project:manage.
      await t.http.patch(`/api/v1/projects/${p.body.id}`).set(...bearer(owner)).send({ status: 'in_review' }).expect(200);
    });

    it('creators cannot self-approve; publish:approve holders can', async () => {
      const p = await t.http.post('/api/v1/projects').set(...bearer(creatorA)).send({ title: 'Single' }).expect(201);
      const denied = await t.http.patch(`/api/v1/projects/${p.body.id}`).set(...bearer(creatorA)).send({ status: 'approved' }).expect(403);
      expect(denied.body.message).toMatch(/publish:approve/);
      const ok = await t.http.patch(`/api/v1/projects/${p.body.id}`).set(...bearer(owner)).send({ status: 'approved' }).expect(200);
      expect(ok.body.status).toBe('approved');
    });

    it('viewers can read but not create', async () => {
      await t.http.get('/api/v1/projects').set(...bearer(viewer)).expect(200);
      await t.http.post('/api/v1/projects').set(...bearer(viewer)).send({ title: 'nope' }).expect(403);
    });

    it('cross-tenant access by id returns 404 (IDOR-proof, existence not revealed)', async () => {
      const p = await t.http.post('/api/v1/projects').set(...bearer(owner)).send({ title: 'Secret Album' }).expect(201);
      await t.http.get(`/api/v1/projects/${p.body.id}`).set(...bearer(otherTenant)).expect(404);
      await t.http.patch(`/api/v1/projects/${p.body.id}`).set(...bearer(otherTenant)).send({ title: 'stolen' }).expect(404);
      await t.http.delete(`/api/v1/projects/${p.body.id}`).set(...bearer(otherTenant)).expect(404);
      const list = await t.http.get('/api/v1/projects').set(...bearer(otherTenant)).expect(200);
      expect(list.body.find((x: { id: string }) => x.id === p.body.id)).toBeUndefined();

      // Same for members and roles of the other tenant.
      const members = await t.http.get('/api/v1/members').set(...bearer(owner)).expect(200);
      await t.http.patch(`/api/v1/members/${members.body[0].membershipId}`).set(...bearer(otherTenant)).send({ status: 'suspended' }).expect(404);
    });

    it('a client cannot inject a tenant id (it is derived server-side)', async () => {
      const rival = await t.http.get('/api/v1/auth/me').set(...bearer(otherTenant)).expect(200);
      await t.http.post('/api/v1/projects').set(...bearer(owner)).send({ title: 'x', tenantId: rival.body.tenant.id }).expect(400);
    });

    it('audit log records security-relevant events and is tenant-scoped', async () => {
      const res = await t.http.get('/api/v1/audit-events?limit=200').set(...bearer(owner)).expect(200);
      const actions = new Set(res.body.map((e: { action: string }) => e.action));
      for (const a of ['invitation.created', 'invitation.accepted', 'project.created', 'project.approved']) expect(actions).toContain(a);
      const rival = await t.http.get('/api/v1/audit-events').set(...bearer(otherTenant)).expect(200);
      expect(rival.body.some((e: { action: string }) => e.action === 'project.approved')).toBe(false);
      await t.http.get('/api/v1/audit-events').set(...bearer(creatorA)).expect(403);
    });
  });
});
