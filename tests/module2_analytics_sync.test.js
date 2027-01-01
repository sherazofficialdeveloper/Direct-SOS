const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Sos = require('../src/modules/sos/sos.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const YellowCode = require('../src/modules/yellowcode/yellowCode.model');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');
const { SOS_TYPES, SOS_STATUS } = require('../src/constants/sosConstants');

describe('Module 2: Dashboard Analytics, Reports, SOS Sync, Check-In & Yellow Code', () => {
  let orgA;
  let orgB;
  let groupA1;
  let groupA2;
  let groupB1;
  let leaderA;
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
    await Organization.create({ name: 'Enforix', code: 'ENFORIX', status: 'active', isReservedAdmin: true });

    groupA1 = await Collection.create({
      name: 'Alpha North',
      type: 'workers',
      emergencyCallNumber: '+61400000001',
      organizationId: orgA._id,
    });
    groupA2 = await Collection.create({
      name: 'Alpha South',
      type: 'workers',
      emergencyCallNumber: '+61400000002',
      organizationId: orgA._id,
    });
    groupB1 = await Collection.create({
      name: 'Beta East',
      type: 'workers',
      emergencyCallNumber: '+61400000003',
      organizationId: orgB._id,
    });

    // Leader is ONLY assigned to groupA1, NOT groupA2
    leaderA = await User.create({
      fullName: 'Leader Alpha',
      username: 'leader.alpha',
      email: 'leader@alpha.local',
      mobileNumber: '+61400000101',
      passwordHash: 'hashed_pw',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'people leader' }],
      status: 'active',
    });
    leaderAToken = generateToken({ sub: leaderA._id.toString(), role: ROLES.PEOPLE_LEADER, tokenVersion: 0 });

    userA1 = await User.create({
      fullName: 'User One',
      username: 'user.one',
      email: 'u1@alpha.local',
      mobileNumber: '+61400000201',
      passwordHash: 'hashed_pw',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA1._id,
      status: 'active',
    });
    userA2 = await User.create({
      fullName: 'User Two',
      username: 'user.two',
      email: 'u2@alpha.local',
      mobileNumber: '+61400000202',
      passwordHash: 'hashed_pw',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA2._id,
      status: 'active',
    });
    userB1 = await User.create({
      fullName: 'Beta User',
      username: 'user.beta',
      email: 'u1@beta.local',
      mobileNumber: '+61400000301',
      passwordHash: 'hashed_pw',
      role: ROLES.USER,
      organizationId: orgB._id,
      collectionId: groupB1._id,
      status: 'active',
    });

    // Create 3 SOS in orgA (2 in groupA2, 1 in groupA1; includes active, deactivated, and assistant)
    await Sos.create([
      {
        userId: userA2._id,
        collectionId: groupA2._id,
        organizationId: orgA._id,
        incidentType: SOS_TYPES.PRIMARY,
        status: SOS_STATUS.ACTIVE,
        emergencyToken: 'tok-m2-1',
        emergencyMessage: 'Help needed at Geelong West',
        location: { latitude: -38.14, longitude: 144.36, address: 'Geelong West' },
      },
      {
        userId: userA2._id,
        collectionId: groupA2._id,
        organizationId: orgA._id,
        incidentType: SOS_TYPES.ASSISTANT,
        status: SOS_STATUS.DEACTIVATED,
        emergencyToken: 'tok-m2-2',
        emergencyMessage: 'Assistance needed at Geelong West',
        location: { latitude: -38.15, longitude: 144.37, address: 'Geelong West' },
      },
      {
        userId: userA1._id,
        collectionId: groupA1._id,
        organizationId: orgA._id,
        incidentType: SOS_TYPES.PRIMARY,
        status: SOS_STATUS.RESOLVED,
        emergencyToken: 'tok-m2-3',
        emergencyMessage: 'Help needed at Belmont',
        location: { latitude: -38.16, longitude: 144.38, address: 'Belmont' },
      },
      // Unrelated orgB SOS (must never leak)
      {
        userId: userB1._id,
        collectionId: groupB1._id,
        organizationId: orgB._id,
        incidentType: SOS_TYPES.PRIMARY,
        status: SOS_STATUS.ACTIVE,
        emergencyToken: 'tok-m2-4',
        emergencyMessage: 'Help needed at Melbourne CBD',
        location: { latitude: -37.81, longitude: 144.96, address: 'Melbourne CBD' },
      },
    ]);

    // Check-In records across groupA2 (not leaderA's group) and orgB
    await CheckIn.create([
      {
        userId: userA2._id,
        collectionId: groupA2._id,
        organizationId: orgA._id,
        status: 'checked_out',
        checkInAt: new Date(Date.now() - 3600000),
        checkOutAt: new Date(),
      },
      {
        userId: userB1._id,
        collectionId: groupB1._id,
        organizationId: orgB._id,
        status: 'checked_in',
        checkInAt: new Date(),
      },
    ]);

    // Yellow Code records across groupA2 and orgB
    await YellowCode.create([
      {
        createdBy: userA2._id,
        collectionId: groupA2._id,
        organizationId: orgA._id,
        riskLevel: 'High',
        riskCategory: 'Weather',
        address: 'Geelong West',
        latitude: -38.14,
        longitude: 144.36,
        status: 'active',
      },
      {
        createdBy: userB1._id,
        collectionId: groupB1._id,
        organizationId: orgB._id,
        riskLevel: 'Low',
        riskCategory: 'Road',
        address: 'Melbourne CBD',
        latitude: -37.81,
        longitude: 144.96,
        status: 'active',
      },
    ]);
  });

  test('1. People Leader dashboard analytics are organisation-wide and compute topGroup, topUser, topLocation, and deactivated/assistant SOS', async () => {
    const res = await request(app)
      .get('/api/reports/dashboard-analytics')
      .query({ preset: '30d' })
      .set('Authorization', `Bearer ${leaderAToken}`);

    expect(res.status).toBe(200);
    const { analytics } = res.body.data;
    expect(analytics.people.totalUsers).toBe(2);
    expect(analytics.people.totalGroups).toBe(2);
    expect(analytics.incidents.totalSos).toBe(3);
    expect(analytics.incidents.activeSos).toBe(1);
    expect(analytics.incidents.deactivatedSos).toBe(1);
    expect(analytics.incidents.primarySos).toBe(2);
    expect(analytics.incidents.assistantSos).toBe(1);
    expect(analytics.incidents.topGroup.name).toBe('Alpha South');
    expect(analytics.incidents.topGroup.count).toBe(2);
    expect(analytics.incidents.topUser.name).toBe('User Two');
    expect(analytics.incidents.topUser.count).toBe(2);
    expect(analytics.incidents.topLocation.name).toBe('Geelong West');
    expect(analytics.incidents.topLocation.count).toBe(2);
    expect(analytics.safety.checkInTotal).toBe(1);
    expect(analytics.safety.yellowCodeTotal).toBe(1);
  });

  test('2. People Leader SOS list matches dashboard scope (includes Assistance and Deactivated SOS across org, excludes other orgs)', async () => {
    const res = await request(app)
      .get('/api/sos')
      .query({ status: 'all', incidentType: 'all', limit: 50 })
      .set('Authorization', `Bearer ${leaderAToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.sos).toHaveLength(3);
    const types = res.body.data.sos.map((s) => s.incidentType);
    const statuses = res.body.data.sos.map((s) => s.status);
    expect(types).toContain(SOS_TYPES.ASSISTANT);
    expect(statuses).toContain(SOS_STATUS.DEACTIVATED);

    // Cross-org rejected
    const crossRes = await request(app)
      .get('/api/sos')
      .query({ organizationId: orgB._id.toString() })
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(crossRes.status).toBe(403);
  });

  test('3. People Leader Check-In and Yellow Code lists & reports are organisation-wide and isolated from other orgs', async () => {
    const ciListRes = await request(app)
      .get('/api/check-ins')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(ciListRes.status).toBe(200);
    expect(ciListRes.body.data.checkIns).toHaveLength(1);
    expect(ciListRes.body.data.checkIns[0].status).toBe('checked_out');

    const ciReportRes = await request(app)
      .get('/api/reports')
      .query({ category: 'check_in_out' })
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(ciReportRes.status).toBe(200);
    expect(ciReportRes.body.data.records).toHaveLength(1);

    const ycListRes = await request(app)
      .get('/api/yellow-codes')
      .query({ riskCategory: 'Weather' })
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(ycListRes.status).toBe(200);
    expect(ycListRes.body.data.yellowCodes).toHaveLength(1);
    expect(ycListRes.body.data.yellowCodes[0].address).toBe('Geelong West');

    const ycReportRes = await request(app)
      .get('/api/reports')
      .query({ category: 'yellow_code' })
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(ycReportRes.status).toBe(200);
    expect(ycReportRes.body.data.records).toHaveLength(1);
  });
});
