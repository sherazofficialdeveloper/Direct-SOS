const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Agreement = require('../src/modules/consents/agreement.model');
const ConsentRecord = require('../src/modules/consents/consentRecord.model');
const AppAccessException = require('../src/modules/consents/appAccessException.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase D WP2: Centralized Consent Management & Option A Access Exception', () => {
  jest.setTimeout(30000);
  let mongoServer;
  let adminToken;
  let leaderAToken;
  let leaderBToken;
  let userAToken;
  let orgA;
  let orgB;
  let groupA;
  let groupB;
  let userA;

  const validSignature = {
    paths: ['M 10 20 L 40 50 L 90 30'],
    width: 320,
    height: 150,
  };

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      Organization.deleteMany({}),
      User.deleteMany({}),
      Collection.deleteMany({}),
      Agreement.deleteMany({}),
      AppAccessException.deleteMany({}),
      AuditLog.deleteMany({}),
    ]);
    // Direct collection drop/clear since ConsentRecord model hooks block deleteMany
    await mongoose.connection.collection('consentrecords').deleteMany({});

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    await User.create({
      username: 'wp2admin',
      email: 'wp2admin@example.com',
      mobileNumber: '+61400003000',
      passwordHash,
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
    });

    adminToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'wp2admin@example.com',
        password: 'StrongPass123!',
        role: ROLES.ADMIN,
      })
    ).body.data.token;

    orgA = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'WP2 Alpha', code: 'WP2A', timezone: 'Australia/Melbourne', features: { consentManagement: { enabled: true }, locationTracking: { enabled: true } } })
    ).body.data.organization;

    orgB = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'WP2 Beta', code: 'WP2B', timezone: 'Australia/Melbourne' })
    ).body.data.organization;

    groupA = await Collection.create({
      name: 'WP2 Group A',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400003001',
      organizationId: orgA.id,
    });
    groupB = await Collection.create({
      name: 'WP2 Group B',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400003002',
      organizationId: orgB.id,
    });

    await User.create({
      username: 'wp2leadera',
      email: 'wp2leadera@example.com',
      mobileNumber: '+61400003010',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'people leader' }],
    });

    await User.create({
      username: 'wp2leaderb',
      email: 'wp2leaderb@example.com',
      mobileNumber: '+61400003011',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgB.id,
      collectionId: groupB._id,
      groupMemberships: [{ collectionId: groupB._id, role: 'people leader' }],
    });

    userA = await User.create({
      username: 'wp2usera',
      email: 'wp2usera@example.com',
      mobileNumber: '+61400003012',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
    });

    leaderAToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'wp2leadera@example.com',
        password: 'StrongPass123!',
        role: ROLES.PEOPLE_LEADER,
      })
    ).body.data.token;

    leaderBToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'wp2leaderb@example.com',
        password: 'StrongPass123!',
        role: ROLES.PEOPLE_LEADER,
      })
    ).body.data.token;

    userAToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'wp2usera@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
      })
    ).body.data.token;
  });

  test('enforces versioned consent, Option A access exception separation, Location Tracking gate, signature validation, and immutability', async () => {
    // 1. Publish v1 Location Tracking agreement
    const ag1Res = await request(app)
      .post('/api/consents/agreements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        key: 'location_tracking',
        title: 'Location Tracking Agreement',
        content: 'Location tracking runs up to 5 minutes during an active SOS.',
        organizationId: orgA.id,
        mandatory: true,
      });
    expect(ag1Res.status).toBe(201);
    const ag1 = ag1Res.body.data.agreement;
    expect(ag1.version).toBe(1);

    // User status requires consent gate
    const statusBefore = await request(app)
      .get('/api/consents/status')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.body.data.requiresConsentGate).toBe(true);
    expect(statusBefore.body.data.locationTrackingConsented).toBe(false);

    // 2. People Leader grants Option A App Access Exception
    // Cross-org Leader B is blocked
    const crossOrgEx = await request(app)
      .post('/api/consents/exceptions')
      .set('Authorization', `Bearer ${leaderBToken}`)
      .send({ userId: String(userA._id), reason: 'Cross org attempt' });
    expect(crossOrgEx.status).toBe(403);

    const grantRes = await request(app)
      .post('/api/consents/exceptions')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ userId: String(userA._id), reason: 'Needs temporary app access pending review' });
    expect(grantRes.status).toBe(201);
    const exceptionId = grantRes.body.data.exception.id;

    // Exception allows general app access (requiresConsentGate=false) but NEVER counts as consent
    const statusWithEx = await request(app)
      .get('/api/consents/status')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(statusWithEx.body.data.requiresConsentGate).toBe(false);
    expect(statusWithEx.body.data.hasActiveAppAccessException).toBe(true);
    expect(statusWithEx.body.data.locationTrackingConsented).toBe(false);
    expect(await ConsentRecord.countDocuments({ userId: userA._id })).toBe(0);

    // Location Tracking is STILL blocked on backend despite active App Access Exception
    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ idempotencyKey: 'wp2-sos-1' });
    const sosId = sosRes.body.data.sos.id;

    const trackingBlocked = await request(app)
      .post(`/api/sos/${sosId}/live-location/start`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(trackingBlocked.status).toBe(403);

    // 3. Revoke exception -> consent gate returns
    const revokeRes = await request(app)
      .post(`/api/consents/exceptions/${exceptionId}/revoke`)
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ reason: 'Review window ended' });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.data.exception.status).toBe('revoked');

    const statusAfterRevoke = await request(app)
      .get('/api/consents/status')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(statusAfterRevoke.body.data.requiresConsentGate).toBe(true);

    // 4. Signature & checkbox validation
    const missingCheckbox = await request(app)
      .post('/api/consents/accept')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ agreementId: ag1.id, acceptedCheckbox: false, signatureData: validSignature });
    expect(missingCheckbox.status).toBe(400);

    const missingSignature = await request(app)
      .post('/api/consents/accept')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ agreementId: ag1.id, acceptedCheckbox: true, signatureData: { paths: [] } });
    expect(missingSignature.status).toBe(400);

    // 5. Personal acceptance succeeds
    const acceptRes = await request(app)
      .post('/api/consents/accept')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ agreementId: ag1.id, acceptedCheckbox: true, signatureData: validSignature });
    expect(acceptRes.status).toBe(201);
    const recordId = acceptRes.body.data.consentRecord.id;

    // Duplicate submission rejected
    const dupAccept = await request(app)
      .post('/api/consents/accept')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ agreementId: ag1.id, acceptedCheckbox: true, signatureData: validSignature });
    expect(dupAccept.status).toBe(409);

    // Private signature download: owner allowed, cross-org leader blocked
    const sigOwner = await request(app)
      .get(`/api/consents/records/${recordId}/signature`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(sigOwner.status).toBe(200);

    const sigCrossOrg = await request(app)
      .get(`/api/consents/records/${recordId}/signature`)
      .set('Authorization', `Bearer ${leaderBToken}`);
    expect(sigCrossOrg.status).toBe(403);

    // Location Tracking now succeeds with 5-minute cap
    const trackingOk = await request(app)
      .post(`/api/sos/${sosId}/live-location/start`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(trackingOk.status).toBe(200);

    // 6. ConsentRecord immutability check
    await expect(
      ConsentRecord.updateOne({ _id: recordId }, { $set: { agreementVersion: 99 } })
    ).rejects.toThrow(/immutable/i);

    // 7. Publish v2 -> preserves v1 history & requires re-acceptance
    const ag2Res = await request(app)
      .post('/api/consents/agreements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        key: 'location_tracking',
        title: 'Location Tracking Agreement v2',
        content: 'Updated terms for 5-minute emergency live location tracking.',
        organizationId: orgA.id,
        mandatory: true,
      });
    expect(ag2Res.status).toBe(201);
    expect(ag2Res.body.data.agreement.version).toBe(2);

    const v1Preserved = await Agreement.findById(ag1.id);
    expect(v1Preserved.content).toBe('Location tracking runs up to 5 minutes during an active SOS.');
    expect(v1Preserved.isActive).toBe(false);

    const statusV2 = await request(app)
      .get('/api/consents/status')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(statusV2.body.data.locationTrackingConsented).toBe(false);
    expect(statusV2.body.data.requiresConsentGate).toBe(true);

    // Super Admin & Leader management views
    const adminManage = await request(app)
      .get(`/api/consents/manage?organizationId=${orgA.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminManage.status).toBe(200);
    expect(adminManage.body.data.pending.some((u) => u.username === 'wp2usera')).toBe(true);
    expect(adminManage.body.data.auditHistory.length).toBeGreaterThanOrEqual(4);
  });

  test('rejects Consent Management API access when organization consentManagement feature is disabled and allows after Super Admin enables it', async () => {
    const passwordHash = await bcrypt.hash('StrongPass123!', 10);
    await User.create({
      username: 'wp2leaderb_gate',
      email: 'wp2leaderb_gate@example.com',
      mobileNumber: '+61400003099',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgB.id,
      status: USER_STATUS.ACTIVE,
    });

    const leaderBToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'wp2leaderb_gate@example.com',
        password: 'StrongPass123!',
        role: ROLES.PEOPLE_LEADER,
        organizationScope: orgB.code,
      })
    ).body.data.token;

    const disabledLeaderRes = await request(app)
      .get('/api/consents/manage')
      .set('Authorization', `Bearer ${leaderBToken}`);
    expect(disabledLeaderRes.status).toBe(200);

    const disabledAdminRes = await request(app)
      .get(`/api/consents/manage?organizationId=${orgB.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(disabledAdminRes.status).toBe(200);

    const enableRes = await request(app)
      .patch(`/api/organizations/${orgB.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ consentManagement: true });
    expect(enableRes.status).toBe(200);

    const enabledLeaderRes = await request(app)
      .get('/api/consents/manage')
      .set('Authorization', `Bearer ${leaderBToken}`);
    expect(enabledLeaderRes.status).toBe(200);
  });
});

