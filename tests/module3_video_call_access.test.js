const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');

describe('Module 3: Video Calling, Shared Controls, User Access & Forwarding Priority', () => {
  let orgA;
  let orgB;
  let enforixOrg;
  let groupA;
  let adminUser;
  let adminToken;
  let leaderA1;
  let leaderA2;
  let leaderA1Token;
  let userA1;
  let userA1Token;
  let leaderB1;

  beforeAll(async () => {
    await connect();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  beforeEach(async () => {
    await clearDatabase();
    orgA = await Organization.create({
      name: 'Alpha Care',
      code: 'ALPHA',
      status: 'active',
      features: { videoCalling: { enabled: false } },
    });
    orgB = await Organization.create({
      name: 'Beta Care',
      code: 'BETA',
      status: 'active',
      features: { videoCalling: { enabled: true } },
    });
    enforixOrg = await Organization.create({ name: 'Enforix', code: 'ENFORIX', status: 'active', isReservedAdmin: true });

    groupA = await Collection.create({
      name: 'Alpha Team',
      type: 'workers',
      emergencyCallNumber: '+61400000001',
      organizationId: orgA._id,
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

    leaderA1 = await User.create({
      fullName: 'Leader One',
      username: 'leader1',
      email: 'l1@alpha.local',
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
      email: 'l2@alpha.local',
      mobileNumber: '+61400000102',
      passwordHash: 'hashed_pw',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'people leader' }],
      status: 'active',
    });
    leaderA1Token = generateToken({ sub: leaderA1._id.toString(), role: ROLES.PEOPLE_LEADER, tokenVersion: 0 });

    userA1 = await User.create({
      fullName: 'User One',
      username: 'user1',
      email: 'u1@alpha.local',
      mobileNumber: '+61400000201',
      passwordHash: 'hashed_pw',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
    });
    userA1Token = generateToken({ sub: userA1._id.toString(), role: ROLES.USER, tokenVersion: 0 });

    leaderB1 = await User.create({
      fullName: 'Beta Leader',
      username: 'betaleader',
      email: 'lb@beta.local',
      mobileNumber: '+61400000301',
      passwordHash: 'hashed_pw',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgB._id,
      status: 'active',
    });
  });

  test('1. Admin and People Leader share organisation video calling toggle; People Leader cannot toggle other orgs', async () => {
    // People Leader enables video calling for orgA
    const plToggle = await request(app)
      .patch('/api/video-calls/organization-toggle')
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ enabled: true });
    expect(plToggle.status).toBe(200);
    expect(plToggle.body.data.enabled).toBe(true);

    // Admin sees orgA video calling enabled in config
    const adminConfig = await request(app)
      .get('/api/video-calls/config')
      .query({ organizationId: orgA._id.toString() })
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminConfig.status).toBe(200);
    expect(adminConfig.body.data.organizationFeature.enabled).toBe(true);

    // People Leader cannot toggle another org or allOrganizations
    const crossOrg = await request(app)
      .patch('/api/video-calls/organization-toggle')
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ organizationId: orgB._id.toString(), enabled: false });
    expect(crossOrg.status).toBe(403);

    const allOrgs = await request(app)
      .patch('/api/video-calls/organization-toggle')
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ allOrganizations: true, enabled: false });
    expect(allOrgs.status).toBe(403);
  });

  test('2. User cannot enable preference when org disabled, and can choose authorised People Leader recipients once enabled', async () => {
    // Org is initially disabled -> user enabling preference is rejected
    const blockedPref = await request(app)
      .patch('/api/video-calls/preference')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ enabled: true });
    expect(blockedPref.status).toBe(403);

    // Enable org & group allowAllUsers
    await Organization.findByIdAndUpdate(orgA._id, { 'features.videoCalling.enabled': true });
    const groupSettings = await request(app)
      .patch(`/api/video-calls/groups/${groupA._id}/settings`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({
        allowAllUsers: true,
        forwardingRecipients: [
          { userId: leaderA1._id.toString(), priority: 1 },
          { userId: leaderA2._id.toString(), priority: 2 },
        ],
      });
    expect(groupSettings.status).toBe(200);

    // User can enable preference and choose authorised recipients
    const okPref = await request(app)
      .patch('/api/video-calls/preference')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ enabled: true, recipientIds: [leaderA2._id.toString()] });
    expect(okPref.status).toBe(200);
    expect(okPref.body.data.videoCallPreferenceEnabled).toBe(true);
    expect(okPref.body.data.selectedRecipientIds).toEqual([leaderA2._id.toString()]);

    // User cannot pick cross-org recipient
    const badRecip = await request(app)
      .patch('/api/video-calls/preference')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ recipientIds: [leaderB1._id.toString()] });
    expect(badRecip.status).toBe(400);
  });
});
