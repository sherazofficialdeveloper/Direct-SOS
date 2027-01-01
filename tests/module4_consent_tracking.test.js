const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Agreement = require('../src/modules/consents/agreement.model');
const NormalTrackingSession = require('../src/modules/tracking/normalTrackingSession.model');
const NormalTrackingLocation = require('../src/modules/tracking/normalTrackingLocation.model');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');

describe('Module 4: Consent Management, Digital Signature & Location Tracking', () => {
  let orgA;
  let orgB;
  let groupA;
  let adminUser;
  let adminToken;
  let leaderA;
  let leaderAToken;
  let userA;
  let userAToken;
  let agreement;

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
      features: { locationTracking: { enabled: true } },
    });
    orgB = await Organization.create({ name: 'Beta Care', code: 'BETA', status: 'active' });
    const enforix = await Organization.create({ name: 'Enforix', code: 'ENFORIX', status: 'active', isReservedAdmin: true });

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
      organizationId: enforix._id,
      status: 'active',
    });
    adminToken = generateToken({ sub: adminUser._id.toString(), role: ROLES.ADMIN, tokenVersion: 0 });

    leaderA = await User.create({
      fullName: 'Leader Alpha',
      username: 'leader.alpha',
      email: 'leader@alpha.local',
      mobileNumber: '+61400000101',
      passwordHash: 'hashed_pw',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
    });
    leaderAToken = generateToken({ sub: leaderA._id.toString(), role: ROLES.PEOPLE_LEADER, tokenVersion: 0 });

    userA = await User.create({
      fullName: 'User Alpha',
      username: 'user.alpha',
      email: 'user@alpha.local',
      mobileNumber: '+61400000201',
      passwordHash: 'hashed_pw',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
    });
    userAToken = generateToken({ sub: userA._id.toString(), role: ROLES.USER, tokenVersion: 0 });

    agreement = await Agreement.create({
      key: 'location_tracking',
      title: 'Location Tracking Agreement',
      content: 'Authorised 5-minute location tracking agreement with 30-day retention option.',
      contentHash: 'hash-v1',
      version: 1,
      organizationId: null,
      mandatory: true,
      isActive: true,
      createdBy: adminUser._id,
      publishedBy: adminUser._id,
    });
  });

  test('1. New organisations default Location Tracking OFF while existing explicitly enabled orgs are preserved', async () => {
    expect(orgB.features.locationTracking.enabled).toBe(false);
    expect(orgA.features.locationTracking.enabled).toBe(true);
  });

  test('2. Accept with signature, Reject, Withdraw stops active tracking, and Consent Management shows org-wide records', async () => {
    // Reject agreement
    const rejectRes = await request(app)
      .post('/api/consents/reject')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ agreementId: agreement._id.toString(), reason: 'Not ready' });
    expect(rejectRes.status).toBe(200);

    // Tracking cannot start when rejected
    const blockedStart = await request(app)
      .post('/api/tracking/start')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ targetUserId: userA._id.toString(), deleteAfter30Days: true });
    expect(blockedStart.status).toBe(403);

    // Accept with real signature
    const acceptRes = await request(app)
      .post('/api/consents/accept')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        agreementId: agreement._id.toString(),
        acceptedCheckbox: true,
        signatureData: { width: 300, height: 120, paths: ['M 10 10 L 100 50 L 200 20'] },
      });
    expect(acceptRes.status).toBe(201);
    expect(acceptRes.body.data.consentRecord.signatureHash).toBeTruthy();
    expect(acceptRes.body.data.consentRecord.agreementTextSnapshot).toContain('5-minute');

    // Consent Management returns accepted record to People Leader
    const manageRes = await request(app)
      .get('/api/consents/manage')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(manageRes.status).toBe(200);
    expect(manageRes.body.data.counts.accepted).toBe(1);
    expect(manageRes.body.data.accepted[0].signatureUrl).toContain('/signature');

    // Start tracking -> then Withdraw consent stops active tracking
    const startRes = await request(app)
      .post('/api/tracking/start')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ targetUserId: userA._id.toString(), deleteAfter30Days: true });
    expect(startRes.status).toBe(201);
    expect(startRes.body.data.session.deleteAfter30Days).toBe(true);
    expect(startRes.body.data.session.retentionExpiresAt).toBeTruthy();

    const withdrawRes = await request(app)
      .post('/api/consents/withdraw')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ agreementKey: 'location_tracking' });
    expect(withdrawRes.status).toBe(200);

    const stoppedSession = await NormalTrackingSession.findById(startRes.body.data.session.id).lean();
    expect(stoppedSession.status).toBe('stopped_by_user');
  });

  test('3. Trace Location retention toggle (ON/OFF) updates session & location docs, and Delete removes only target session', async () => {
    await request(app)
      .post('/api/consents/accept')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        agreementId: agreement._id.toString(),
        acceptedCheckbox: true,
        signatureData: { width: 300, height: 120, paths: ['M 10 10 L 100 50 L 200 20'] },
      });

    // Start with deleteAfter30Days: false
    const startRes = await request(app)
      .post('/api/tracking/start')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ targetUserId: userA._id.toString(), deleteAfter30Days: false });
    expect(startRes.status).toBe(201);
    const sid = startRes.body.data.session.id;
    expect(startRes.body.data.session.deleteAfter30Days).toBe(false);
    expect(startRes.body.data.session.retentionExpiresAt).toBeNull();

    // Upload location point
    const pingRes = await request(app)
      .post(`/api/tracking/${sid}/location`)
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -38.1499, longitude: 144.3617, accuracy: 10 });
    expect(pingRes.status).toBe(201);
    expect(pingRes.body.data.location.retentionExpiresAt).toBeNull();

    // Enable 30-day retention
    const retRes = await request(app)
      .patch(`/api/tracking/${sid}/retention`)
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ deleteAfter30Days: true });
    expect(retRes.status).toBe(200);
    expect(retRes.body.data.session.deleteAfter30Days).toBe(true);
    expect(retRes.body.data.session.retentionExpiresAt).toBeTruthy();

    const updatedLoc = await NormalTrackingLocation.findOne({ sessionId: sid }).lean();
    expect(updatedLoc.retentionExpiresAt).toBeTruthy();

    // Delete session & its locations
    const delRes = await request(app)
      .delete(`/api/tracking/${sid}`)
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(delRes.status).toBe(200);
    expect(await NormalTrackingSession.findById(sid)).toBeNull();
    expect(await NormalTrackingLocation.countDocuments({ sessionId: sid })).toBe(0);
    // User record preserved
    expect(await User.findById(userA._id)).toBeTruthy();
  });
});
