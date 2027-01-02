const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Invitation = require('../src/modules/invitations/invitation.model');
const { hashPassword } = require('../src/utils/password');
const { generateToken } = require('../src/utils/jwt');

jest.setTimeout(60000);

describe('Module 2: Organization Groups and Invitations Visibility', () => {
  let mongoServer;
  let orgA;
  let orgB;
  let workers1;
  let workers2;
  let communitySafety;
  let orgBGroup;
  let adminToken;
  let leader1Token;
  let leader2Token;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  beforeEach(async () => {
    const cols = await mongoose.connection.db.collections();
    for (const c of cols) {
      // eslint-disable-next-line no-await-in-loop
      await c.deleteMany({});
    }

    orgA = await Organization.create({ name: 'Org Alpha', code: 'ALPHA', status: 'active' });
    orgB = await Organization.create({ name: 'Org Beta', code: 'BETA', status: 'active' });

    // Two groups with identical names + Community and Safety
    workers1 = await Collection.create({
      type: 'workers',
      name: 'Workers',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });
    workers2 = await Collection.create({
      type: 'workers',
      name: 'Workers',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });
    communitySafety = await Collection.create({
      type: 'other',
      name: 'Community and Safety',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });
    orgBGroup = await Collection.create({
      type: 'other',
      name: 'Beta Only Group',
      organizationId: orgB._id,
      emergencyCallNumber: '000',
    });

    const passwordHash = await hashPassword('Passw0rd123!');
    const admin = await User.create({
      username: 'mod2admin',
      email: 'mod2admin@dotsos.test',
      mobileNumber: '0400800001',
      passwordHash,
      role: 'admin',
      status: 'active',
    });
    const leader1 = await User.create({
      username: 'mod2leader1',
      email: 'mod2leader1@dotsos.test',
      mobileNumber: '0400800002',
      passwordHash,
      role: 'people leader',
      organizationId: orgA._id,
      collectionId: workers1._id,
      groupMemberships: [{ collectionId: workers1._id, role: 'people leader' }],
      status: 'active',
    });
    const leader2 = await User.create({
      username: 'mod2leader2',
      email: 'mod2leader2@dotsos.test',
      mobileNumber: '0400800003',
      passwordHash,
      role: 'people leader',
      organizationId: orgA._id,
      collectionId: null,
      groupMemberships: [],
      status: 'active',
    });

    adminToken = generateToken({ sub: admin._id.toString(), role: admin.role });
    leader1Token = generateToken({ sub: leader1._id.toString(), role: leader1.role });
    leader2Token = generateToken({ sub: leader2._id.toString(), role: leader2.role });

    // Accepted invitation created by Admin for Community and Safety (leader1/leader2 not assigned)
    await Invitation.create({
      organizationId: orgA._id,
      email: 'accepted.user@dotsos.test',
      fullName: 'Accepted User',
      intendedRole: 'user',
      groupIds: [communitySafety._id],
      status: 'accepted',
      acceptedAt: new Date(),
      tokenHash: 'hash-accepted-org-a',
      expiresAt: new Date(Date.now() + 72 * 3600 * 1000),
      createdBy: admin._id,
    });

    // Cross-org invitation that must NOT leak to Org A People Leaders
    await Invitation.create({
      organizationId: orgB._id,
      email: 'beta.accepted@dotsos.test',
      fullName: 'Beta Accepted',
      intendedRole: 'user',
      groupIds: [orgBGroup._id],
      status: 'accepted',
      acceptedAt: new Date(),
      tokenHash: 'hash-accepted-org-b',
      expiresAt: new Date(Date.now() + 72 * 3600 * 1000),
      createdBy: admin._id,
    });
  });

  it('shows all organization groups including identical names and Community and Safety to Admin and all People Leaders', async () => {
    const adminRes = await request(app)
      .get('/api/collections')
      .query({ organizationId: String(orgA._id), limit: 100 })
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    const adminIds = adminRes.body.data.collections.map((c) => String(c.id || c._id));
    expect(adminIds).toHaveLength(3);
    expect(adminIds).toEqual(
      expect.arrayContaining([String(workers1._id), String(workers2._id), String(communitySafety._id)])
    );
    expect(adminIds).not.toContain(String(orgBGroup._id));

    const leader1Res = await request(app)
      .get('/api/collections')
      .set('Authorization', `Bearer ${leader1Token}`);
    const leader2Res = await request(app)
      .get('/api/collections')
      .set('Authorization', `Bearer ${leader2Token}`);

    expect(leader1Res.status).toBe(200);
    expect(leader2Res.status).toBe(200);

    const l1Ids = leader1Res.body.data.collections.map((c) => String(c.id || c._id)).sort();
    const l2Ids = leader2Res.body.data.collections.map((c) => String(c.id || c._id)).sort();
    expect(l1Ids).toEqual(l2Ids);
    expect(l1Ids).toHaveLength(3);
    expect(l1Ids).toContain(String(communitySafety._id));
    expect(l1Ids).not.toContain(String(orgBGroup._id));
  });

  it('allows People Leader to view an unassigned group in their own org while blocking cross-org groups', async () => {
    const ownOrgRes = await request(app)
      .get(`/api/collections/${communitySafety._id}`)
      .set('Authorization', `Bearer ${leader2Token}`);
    expect(ownOrgRes.status).toBe(200);
    expect(ownOrgRes.body.data.collection.name).toBe('Community and Safety');

    const crossOrgRes = await request(app)
      .get(`/api/collections/${orgBGroup._id}`)
      .set('Authorization', `Bearer ${leader1Token}`);
    expect(crossOrgRes.status).toBe(403);
  });

  it('shows accepted invitations in People Leader invitation list consistently with Admin and enforces org isolation', async () => {
    const adminInvRes = await request(app)
      .get('/api/invitations')
      .query({ organizationId: String(orgA._id), status: 'accepted' })
      .set('Authorization', `Bearer ${adminToken}`);
    const leaderInvRes = await request(app)
      .get('/api/invitations')
      .query({ status: 'accepted' })
      .set('Authorization', `Bearer ${leader2Token}`);

    expect(adminInvRes.status).toBe(200);
    expect(leaderInvRes.status).toBe(200);

    const adminEmails = adminInvRes.body.data.invitations.map((i) => i.email);
    const leaderEmails = leaderInvRes.body.data.invitations.map((i) => i.email);
    expect(adminEmails).toEqual(['accepted.user@dotsos.test']);
    expect(leaderEmails).toEqual(['accepted.user@dotsos.test']);
    expect(leaderEmails).not.toContain('beta.accepted@dotsos.test');
  });
});

