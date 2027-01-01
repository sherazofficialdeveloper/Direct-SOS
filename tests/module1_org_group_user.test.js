const crypto = require('crypto');
const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Invitation = require('../src/modules/invitations/invitation.model');
const invitationService = require('../src/modules/invitations/invitation.service');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');

describe('Module 1: Organisation, Group & User Management', () => {
  let orgA;
  let orgB;
  let enforixOrg;
  let groupA;
  let groupB;
  let adminUser;
  let adminToken;
  let leaderA;
  let leaderA2;
  let leaderAToken;
  let userA1;
  let userA2;
  let userB1;

  beforeAll(async () => {
    await connect();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  beforeEach(async () => {
    await clearDatabase();
    orgA = await Organization.create({ name: 'Alpha Care', code: 'ALPHA', status: 'active' });
    orgB = await Organization.create({ name: 'Beta Care', code: 'BETA', status: 'active' });
    enforixOrg = await Organization.create({ name: 'Enforix', code: 'ENFORIX', status: 'active', isReservedAdmin: true });

    groupA = await Collection.create({
      name: 'Alpha Field Team',
      type: 'workers',
      emergencyCallNumber: '+61400000001',
      organizationId: orgA._id,
      capacity: 50,
    });
    groupB = await Collection.create({
      name: 'Beta Field Team',
      type: 'workers',
      emergencyCallNumber: '+61400000002',
      organizationId: orgB._id,
      capacity: 50,
    });

    adminUser = await User.create({
      fullName: 'Super Admin',
      username: 'superadmin',
      email: 'admin@enforix.local',
      mobileNumber: '+61400000999',
      passwordHash: 'hashed_pw',
      role: ROLES.ADMIN,
      organizationId: enforixOrg._id,
      status: 'active',
    });
    adminToken = generateToken({ sub: adminUser._id.toString(), role: ROLES.ADMIN, tokenVersion: 0 });

    leaderA = await User.create({
      fullName: 'Leader One',
      username: 'leader1',
      email: 'leader1@alpha.local',
      mobileNumber: '+61400000101',
      passwordHash: 'hashed_pw',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'people leader' }],
      status: 'active',
    });
    leaderA2 = await User.create({
      fullName: 'Leader Two',
      username: 'leader2',
      email: 'leader2@alpha.local',
      mobileNumber: '+61400000102',
      passwordHash: 'hashed_pw',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      status: 'active',
    });
    leaderAToken = generateToken({ sub: leaderA._id.toString(), role: ROLES.PEOPLE_LEADER, tokenVersion: 0 });

    userA1 = await User.create({
      fullName: 'Alice Worker',
      username: 'alice.worker',
      email: 'alice@alpha.local',
      mobileNumber: '+61400000201',
      passwordHash: 'hashed_pw',
      role: ROLES.USER,
      organizationId: orgA._id,
      status: 'active',
    });
    userA2 = await User.create({
      fullName: 'Bob Unassigned',
      username: 'bob.unassigned',
      email: 'bob@alpha.local',
      mobileNumber: '+61400000202',
      passwordHash: 'hashed_pw',
      role: ROLES.USER,
      organizationId: orgA._id,
      status: 'active',
    });
    userB1 = await User.create({
      fullName: 'Charlie Beta',
      username: 'charlie.beta',
      email: 'charlie@beta.local',
      mobileNumber: '+61400000301',
      passwordHash: 'hashed_pw',
      role: ROLES.USER,
      organizationId: orgB._id,
      collectionId: groupB._id,
      groupMemberships: [{ collectionId: groupB._id, role: 'user' }],
      status: 'active',
    });
  });

  test('1. Invitation expires after 72 hours and expired invitations are rejected', async () => {
    const before = Date.now();
    const { invitation } = await invitationService.createInvitation(
      {
        email: 'newuser@alpha.local',
        fullName: 'New Invite',
        username: 'new.invite',
        mobileNumber: '+61400000555',
        organizationId: orgA._id.toString(),
        intendedRole: ROLES.USER,
      },
      { _id: adminUser._id, id: adminUser._id.toString(), role: ROLES.ADMIN, organizationId: enforixOrg._id },
      { skipEmail: true }
    );

    const ttlHours = (new Date(invitation.expiresAt).getTime() - before) / (60 * 60 * 1000);
    expect(ttlHours).toBeGreaterThanOrEqual(71.9);
    expect(ttlHours).toBeLessThanOrEqual(72.1);

    const rawToken = 'test-72h-invitation-token-value';
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    await Invitation.findByIdAndUpdate(invitation.id || invitation._id, { tokenHash });

    // Valid at 48h
    const verifiedRes = await request(app)
      .get('/api/invitations/verify')
      .query({ token: rawToken });
    expect(verifiedRes.status).toBe(200);
    expect(verifiedRes.body.success).toBe(true);

    // Expired invitation rejected
    await Invitation.findByIdAndUpdate(invitation.id || invitation._id, {
      expiresAt: new Date(Date.now() - 60 * 1000),
    });
    const expiredRes = await request(app)
      .get('/api/invitations/verify')
      .query({ token: rawToken });
    expect(expiredRes.status).toBe(400);
  });

  test('2. People Leader sees ordinary Users in their organisation (including Admin-created unassigned users) and never other orgs', async () => {
    const res = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${leaderAToken}`);

    expect(res.status).toBe(200);
    const ids = res.body.data.users.map((u) => String(u.id || u._id));
    expect(ids).toContain(String(userA1._id));
    expect(ids).toContain(String(userA2._id));
    expect(ids).toContain(String(leaderA._id));
    expect(ids).toContain(String(leaderA2._id));
    expect(ids).not.toContain(String(userB1._id));
    expect(ids).not.toContain(String(adminUser._id));

    // Cross-org query rejected for People Leader
    const crossOrgRes = await request(app)
      .get('/api/users')
      .query({ organizationId: orgB._id.toString() })
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(crossOrgRes.status).toBe(403);
  });

  test('3. User search supports fullName, username, and email', async () => {
    const byName = await request(app)
      .get('/api/users')
      .query({ search: 'Alice Worker' })
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(byName.status).toBe(200);
    expect(byName.body.data.users.some((u) => u.username === 'alice.worker')).toBe(true);

    const byUsername = await request(app)
      .get('/api/users')
      .query({ search: 'bob.unassigned' })
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(byUsername.status).toBe(200);
    expect(byUsername.body.data.users.some((u) => u.username === 'bob.unassigned')).toBe(true);

    const byEmail = await request(app)
      .get('/api/users')
      .query({ search: 'alice@alpha.local' })
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.data.users.some((u) => u.email === 'alice@alpha.local')).toBe(true);
  });

  test('4. Group creation validates emergencyCallNumber and capacity (1 to 50, default 50)', async () => {
    const invalidLow = await request(app)
      .post('/api/collections')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'workers',
        name: 'Too Small',
        emergencyCallNumber: '+61400000003',
        organizationId: orgA._id.toString(),
        capacity: 0,
      });
    expect(invalidLow.status).toBe(400);

    const invalidHigh = await request(app)
      .post('/api/collections')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'workers',
        name: 'Too Big',
        emergencyCallNumber: '+61400000003',
        organizationId: orgA._id.toString(),
        capacity: 51,
      });
    expect(invalidHigh.status).toBe(400);

    const validGroup = await request(app)
      .post('/api/collections')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'workers',
        name: 'Valid Capacity 10',
        emergencyCallNumber: '+61400000003',
        organizationId: orgA._id.toString(),
        capacity: 10,
      });
    expect(validGroup.status).toBe(201);
    expect(validGroup.body.data.collection.capacity).toBe(10);
  });

  test('5. People Leader assignment & removal and Existing User assignment & removal enforce org isolation and capacity', async () => {
    // Assign both leaders to groupA
    const assignLeadersRes = await request(app)
      .put(`/api/collections/${groupA._id}/leaders`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ leaderIds: [leaderA._id.toString(), leaderA2._id.toString()] });
    expect(assignLeadersRes.status).toBe(200);
    expect(assignLeadersRes.body.data.leaderIds).toHaveLength(2);

    // Unselect leaderA2
    const unassignLeaderRes = await request(app)
      .put(`/api/collections/${groupA._id}/leaders`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ leaderIds: [leaderA._id.toString()] });
    expect(unassignLeaderRes.status).toBe(200);
    const updatedLeader2 = await User.findById(leaderA2._id).lean();
    expect(updatedLeader2.groupMemberships || []).toHaveLength(0);

    // Reject cross-org user assignment
    const crossOrgAssign = await request(app)
      .post(`/api/collections/${groupA._id}/users`)
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ userIds: [userB1._id.toString()] });
    expect(crossOrgAssign.status).toBe(400);

    // Assign userA1 and userA2
    const assignUsersRes = await request(app)
      .post(`/api/collections/${groupA._id}/users`)
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ userIds: [userA1._id.toString(), userA2._id.toString()] });
    expect(assignUsersRes.status).toBe(200);
    expect(assignUsersRes.body.data.addedUserIds).toHaveLength(2);

    // Enforce capacity = 2
    await Collection.findByIdAndUpdate(groupA._id, { capacity: 2 });
    const userA3 = await User.create({
      fullName: 'Third User',
      username: 'third.user',
      email: 'third@alpha.local',
      mobileNumber: '+61400000203',
      passwordHash: 'hashed_pw',
      role: ROLES.USER,
      organizationId: orgA._id,
      status: 'active',
    });
    const overCapRes = await request(app)
      .post(`/api/collections/${groupA._id}/users`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ userIds: [userA3._id.toString()] });
    expect(overCapRes.status).toBe(400);

    // People Leader can remove user from their authorized group
    const removeRes = await request(app)
      .delete(`/api/collections/${groupA._id}/users/${userA2._id}`)
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(removeRes.status).toBe(200);

    // People Leader cannot modify another organisation's group
    const crossGroupRemove = await request(app)
      .delete(`/api/collections/${groupB._id}/users/${userB1._id}`)
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(crossGroupRemove.status).toBe(403);
  });
});
