const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Sos = require('../src/modules/sos/sos.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const WelfareCheckCycle = require('../src/modules/welfare/welfareCycle.model');
const YellowCode = require('../src/modules/yellowcode/yellowCode.model');
const Agreement = require('../src/modules/consents/agreement.model');
const ConsentRecord = require('../src/modules/consents/consentRecord.model');
const AppAccessException = require('../src/modules/consents/appAccessException.model');
const { hashPassword } = require('../src/utils/password');

jest.setTimeout(60000);

describe('Phase D WP5: Super Admin & People Leader Dashboard Analytics', () => {
  let mongoServer;
  let adminToken;
  let orgA;
  let orgB;
  let groupA1;
  let groupA2;
  let leaderAToken;
  let userAToken;
  let userA1;
  let userA2;
  let userB1;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  beforeEach(async () => {
    const collections = await mongoose.connection.db.collections();
    for (const c of collections) {
      // eslint-disable-next-line no-await-in-loop
      await c.deleteMany({});
    }

    const admin = await User.create({
      username: 'wp5admin',
      email: 'wp5admin@directsos.test',
      mobileNumber: '0400700001',
      passwordHash: await hashPassword('AdminPass123!'),
      role: 'admin',
      status: 'active',
    });

    orgA = await Organization.create({
      name: 'Org Alpha',
      code: 'ALPHA5',
      status: 'active',
      features: { locationTracking: { enabled: true }, videoCalling: { enabled: false } },
      createdBy: admin._id,
    });
    orgB = await Organization.create({
      name: 'Org Beta',
      code: 'BETA5',
      status: 'inactive',
      features: { locationTracking: { enabled: false }, videoCalling: { enabled: false } },
      createdBy: admin._id,
    });

    groupA1 = await Collection.create({
      name: 'Alpha Group 1',
      type: 'workers',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });
    groupA2 = await Collection.create({
      name: 'Alpha Group 2',
      type: 'workers',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });

    const leaderA = await User.create({
      username: 'wp5leaderA',
      email: 'wp5leaderA@directsos.test',
      mobileNumber: '0400700002',
      passwordHash: await hashPassword('LeaderPass123!'),
      role: 'people leader',
      status: 'active',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'people leader' }],
    });

    userA1 = await User.create({
      username: 'wp5userA1',
      email: 'wp5userA1@directsos.test',
      mobileNumber: '0400700003',
      passwordHash: await hashPassword('UserPass123!'),
      role: 'user',
      status: 'active',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'user' }],
    });
    userA2 = await User.create({
      username: 'wp5userA2',
      email: 'wp5userA2@directsos.test',
      mobileNumber: '0400700004',
      passwordHash: await hashPassword('UserPass123!'),
      role: 'user',
      status: 'inactive',
      organizationId: orgA._id,
      collectionId: groupA2._id,
      groupMemberships: [{ collectionId: groupA2._id, role: 'user' }],
    });
    userB1 = await User.create({
      username: 'wp5userB1',
      email: 'wp5userB1@directsos.test',
      mobileNumber: '0400700005',
      passwordHash: await hashPassword('UserPass123!'),
      role: 'user',
      status: 'active',
      organizationId: orgB._id,
    });

    // Consent v1 setup: userA1 accepted, userA2 has exception, userB1 pending
    const ag = await Agreement.create({
      key: 'location_tracking',
      organizationId: null,
      version: 1,
      title: 'Location Tracking Agreement',
      content: 'Terms',
      contentHash: 'abc123',
      effectiveDate: new Date(),
      isActive: true,
      createdBy: admin._id,
    });
    await ConsentRecord.create({
      userId: userA1._id,
      organizationId: orgA._id,
      agreementId: ag._id,
      agreementKey: 'location_tracking',
      agreementVersion: 1,
      agreementContentHash: 'abc123',
      acceptedCheckbox: true,
      signatureStorageRef: 'orgs/a/sig.json',
      signatureHash: 'sig-hash-123',
      signatureByteLength: 128,
    });
    await AppAccessException.create({
      userId: userA2._id,
      organizationId: orgA._id,
      grantedBy: leaderA._id,
      reason: 'Onboarding',
      status: 'active',
    });

    // Incidents & Safety records
    await Sos.create({
      userId: userA1._id,
      organizationId: orgA._id,
      collectionId: groupA1._id,
      incidentType: 'primary',
      status: 'active',
      emergencyMessage: 'Help',
      emergencyToken: 'wp5-tok-1',
    });
    await Sos.create({
      userId: userA2._id,
      organizationId: orgA._id,
      collectionId: groupA2._id,
      incidentType: 'assistant',
      status: 'deactivated',
      emergencyMessage: 'Assist',
      emergencyToken: 'wp5-tok-2',
      createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
    });
    await CheckIn.create({
      userId: userA1._id,
      organizationId: orgA._id,
      status: 'checked_in',
    });
    await WelfareCheckCycle.create({
      userId: userA1._id,
      organizationId: orgA._id,
      collectionId: groupA1._id,
      cycleKey: '2026-12-22',
      status: 'confirmed',
    });
    await YellowCode.create({
      createdBy: userA1._id,
      organizationId: orgA._id,
      collectionId: groupA1._id,
      riskLevel: 'High',
      title: 'Hazard',
      address: '100 Main St',
      latitude: -37.81,
      longitude: 144.96,
      status: 'active',
    });

    const loginAdmin = await request(app).post('/api/auth/login').send({
      identifier: 'wp5admin',
      password: 'AdminPass123!',
      portal: 'admin',
    });
    adminToken = loginAdmin.body.data.token;

    const loginLeader = await request(app).post('/api/auth/login').send({
      identifier: 'wp5leaderA',
      password: 'LeaderPass123!',
      portal: 'user',
    });
    leaderAToken = loginLeader.body.data.token;

    const loginUser = await request(app).post('/api/auth/login').send({
      identifier: 'wp5userA1',
      password: 'UserPass123!',
      portal: 'user',
    });
    userAToken = loginUser.body.data.token;
  });

  it('returns platform-wide and org-scoped analytics for Super Admin without leaking private fields', async () => {
    const allRes = await request(app)
      .get('/api/reports/dashboard-analytics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(allRes.status).toBe(200);
    const all = allRes.body.data.analytics;
    expect(all.organizations).toEqual({
      total: 2,
      active: 1,
      inactive: 1,
      activeLocationTracking: 1,
    });
    expect(all.people.totalUsers).toBe(3);
    expect(all.people.totalPeopleLeaders).toBe(1);
    expect(all.people.totalGroups).toBe(2);
    expect(all.incidents.totalSos).toBe(2);
    expect(all.incidents.primarySos).toBe(1);
    expect(all.incidents.assistantSos).toBe(1);
    expect(all.consents).toEqual({ accepted: 1, pending: 1, exceptions: 1 });
    expect(all.monthlyTrends).toHaveLength(6);
    expect(JSON.stringify(all)).not.toMatch(/passwordHash|emergencyToken|wp5userA1@directsos\.test/);

    // Selected-org filter (Org A) + 7d preset excludes 40-day-old SOS
    const orgARes = await request(app)
      .get(`/api/reports/dashboard-analytics?organizationId=${orgA._id}&preset=7d`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(orgARes.status).toBe(200);
    const orgAData = orgARes.body.data.analytics;
    expect(orgAData.organizations.total).toBe(1);
    expect(orgAData.incidents.totalSos).toBe(1);
    expect(orgAData.incidents.primarySos).toBe(1);
  });

  it('enforces People Leader org + group isolation and blocks User role & cross-org requests', async () => {
    // User role blocked
    const userRes = await request(app)
      .get('/api/reports/dashboard-analytics')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(userRes.status).toBe(403);

    // People Leader cannot query Org B
    const crossOrg = await request(app)
      .get(`/api/reports/dashboard-analytics?organizationId=${orgB._id}`)
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(crossOrg.status).toBe(403);

    // People Leader sees ONLY Alpha Group 1 (1 user, 1 primary SOS, 1 check-in, 1 welfare, 1 yellow code)
    const leaderRes = await request(app)
      .get('/api/reports/dashboard-analytics')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(leaderRes.status).toBe(200);
    const data = leaderRes.body.data.analytics;
    expect(data.organizations).toBeNull();
    expect(data.people.totalGroups).toBe(1);
    expect(data.people.totalUsers).toBe(1);
    expect(data.incidents.totalSos).toBe(1);
    expect(data.incidents.assistantSos).toBe(0);
    expect(data.safety.checkInTotal).toBe(1);
    expect(data.safety.welfareTotal).toBe(1);
    expect(data.safety.yellowCodeTotal).toBe(1);
    expect(data.consents).toEqual({ accepted: 1, pending: 0, exceptions: 0 });
  });

  it('handles empty datasets and rejects invalid date presets cleanly', async () => {
    const emptyOrgRes = await request(app)
      .get(`/api/reports/dashboard-analytics?organizationId=${orgB._id}&preset=7d`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(emptyOrgRes.status).toBe(200);
    expect(emptyOrgRes.body.data.analytics.incidents.totalSos).toBe(0);
    expect(emptyOrgRes.body.data.analytics.recentSos).toEqual([]);

    const badPreset = await request(app)
      .get('/api/reports/dashboard-analytics?preset=invalid')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(badPreset.status).toBe(400);
  });
});
