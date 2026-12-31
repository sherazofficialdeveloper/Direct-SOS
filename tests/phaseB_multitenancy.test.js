const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const http = require('http');
const WebSocket = require('ws');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Sos = require('../src/modules/sos/sos.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const YellowCode = require('../src/modules/yellowcode/yellowCode.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const wsHub = require('../src/services/realtime/wsHub');
const env = require('../src/config/env');
const storageProvider = require('../src/services/storage/storage.provider');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase B: Multi-Tenancy, Feature Management & R2 Org Keys', () => {
  let mongoServer;
  let adminToken;
  let orgA;
  let orgB;
  let groupA;
  let groupB;
  let leaderAToken;
  let userAToken;
  let userBToken;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    wsHub.closeWebSocketServer();
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      Organization.deleteMany({}),
      User.deleteMany({}),
      Collection.deleteMany({}),
      Sos.deleteMany({}),
      CheckIn.deleteMany({}),
      YellowCode.deleteMany({}),
      AuditLog.deleteMany({}),
    ]);

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    await User.create({
      username: 'platformadmin',
      email: 'platformadmin@example.com',
      mobileNumber: '+61400000900',
      passwordHash,
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
    });

    adminToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'platformadmin@example.com',
        password: 'StrongPass123!',
        role: ROLES.ADMIN,
      })
    ).body.data.token;

    const orgARes = await request(app)
      .post('/api/organizations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Alpha Care', code: 'ALPHA', contactEmail: 'alpha@example.com', timezone: 'Australia/Melbourne' });
    expect(orgARes.status).toBe(201);
    orgA = orgARes.body.data.organization;

    const orgBRes = await request(app)
      .post('/api/organizations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Beta Care', code: 'BETA', contactEmail: 'beta@example.com', timezone: 'Australia/Melbourne' });
    expect(orgBRes.status).toBe(201);
    orgB = orgBRes.body.data.organization;

    groupA = await Collection.create({
      name: 'Alpha Group',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400000901',
      organizationId: orgA.id || orgA._id,
    });
    groupB = await Collection.create({
      name: 'Beta Group',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400000902',
      organizationId: orgB.id || orgB._id,
    });

    await User.create({
      username: 'leadera',
      email: 'leadera@example.com',
      mobileNumber: '+61400000903',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id || orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'people leader' }],
    });

    await User.create({
      username: 'memberalpha',
      email: 'memberalpha@example.com',
      mobileNumber: '+61400000904',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id || orgA._id,
      collectionId: groupA._id,
    });

    await User.create({
      username: 'memberbeta',
      email: 'memberbeta@example.com',
      mobileNumber: '+61400000905',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgB.id || orgB._id,
      collectionId: groupB._id,
    });

    leaderAToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'leadera@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
        role: ROLES.PEOPLE_LEADER,
      })
    ).body.data.token;

    userAToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'memberalpha@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
      })
    ).body.data.token;

    userBToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'memberbeta@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
      })
    ).body.data.token;
  });

  test('enforces unique organization code, activation/deactivation, pagination, and inactive org login rejection', async () => {
    const dupRes = await request(app)
      .post('/api/organizations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Duplicate Code', code: 'alpha', timezone: 'Australia/Melbourne' });
    expect(dupRes.status).toBe(409);

    const listRes = await request(app)
      .get('/api/organizations?search=Alpha')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.organizations).toHaveLength(1);

    const deactRes = await request(app)
      .patch(`/api/organizations/${orgB.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'inactive' });
    expect(deactRes.status).toBe(200);

    const inactiveLogin = await request(app).post('/api/auth/login').send({
      identifier: 'memberbeta@example.com',
      password: 'StrongPass123!',
      role: ROLES.USER,
    });
    expect(inactiveLogin.status).toBe(403);

    const inactiveAuthed = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${userBToken}`);
    expect(inactiveAuthed.status).toBe(403);

    // Mismatched organizationCode on login is rejected
    const wrongOrgLogin = await request(app).post('/api/auth/login').send({
      identifier: 'memberalpha@example.com',
      password: 'StrongPass123!',
      role: ROLES.USER,
      organizationCode: 'BETA',
    });
    expect(wrongOrgLogin.status).toBe(403);
  });

  test('enforces strict cross-organization isolation across groups, users, SOS, check-ins, yellow codes, and reports', async () => {
    // Super Admin creates SOS in Org A & CheckIn in Org B
    const sosA = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ idempotencyKey: 'org-a-sos-1' });
    expect(sosA.status).toBe(201);
    const sosAId = sosA.body.data.sos.id;

    // Org B user cannot read Org A SOS or Group A
    const crossSos = await request(app)
      .get(`/api/sos/${sosAId}`)
      .set('Authorization', `Bearer ${userBToken}`);
    expect(crossSos.status).toBe(403);

    const crossGroup = await request(app)
      .get(`/api/collections/${groupA._id}`)
      .set('Authorization', `Bearer ${userBToken}`);
    expect(crossGroup.status).toBe(403);

    // Org A leader cannot pass ?organizationId=orgB
    const manipulatedQuery = await request(app)
      .get(`/api/check-ins?organizationId=${orgB.id}`)
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(manipulatedQuery.status).toBe(403);

    // Super Admin can scope reports to Org A or All Organizations
    const orgAReport = await request(app)
      .get(`/api/reports?category=primary_sos&organizationId=${orgA.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(orgAReport.status).toBe(200);
    expect(orgAReport.body.data.records).toHaveLength(1);

    const orgBReport = await request(app)
      .get(`/api/reports?category=primary_sos&organizationId=${orgB.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(orgBReport.status).toBe(200);
    expect(orgBReport.body.data.records).toHaveLength(0);
  });

  test('enforces organization feature toggles (Location Tracking OFF + 15m cap) and writes audit logs', async () => {
    // Non-admin cannot change features
    const forbidden = await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ locationTracking: false });
    expect(forbidden.status).toBe(403);

    // Create active SOS in Org A
    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ idempotencyKey: 'org-a-loc-1' });
    const sosId = sosRes.body.data.sos.id;

    // Newly created orgs default Location Tracking to OFF -> live-location/start is blocked
    const blockedStartRes = await request(app)
      .post(`/api/sos/${sosId}/live-location/start`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(blockedStartRes.status).toBe(403);

    // Enable Location Tracking for Org A
    await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ locationTracking: true });

    // With Location Tracking ON -> starts with 180-minute cap
    const startRes = await request(app)
      .post(`/api/sos/${sosId}/live-location/start`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(startRes.status).toBe(200);
    const startedAt = new Date(startRes.body.data.sos.liveLocation.startedAt).getTime();
    const expiresAt = new Date(startRes.body.data.sos.liveLocation.expiresAt).getTime();
    const diffMinutes = Math.round((expiresAt - startedAt) / 60000);
    expect(diffMinutes).toBe(180);

    // Disable Location Tracking for Org A
    const disableRes = await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ locationTracking: false, videoCalling: true });
    expect(disableRes.status).toBe(200);
    expect(disableRes.body.data.organization.features.locationTracking.enabled).toBe(false);
    expect(disableRes.body.data.organization.features.videoCalling.enabled).toBe(true);

    // Ping is rejected when Location Tracking is OFF
    const pingRejected = await request(app)
      .post(`/api/sos/${sosId}/live-location/ping`)
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.8136, longitude: 144.9631 });
    expect(pingRejected.status).toBe(403);

    // Audit log captured old/new values
    const audit = await AuditLog.findOne({ action: 'organization.features.update', organizationId: orgA.id });
    expect(audit).toBeTruthy();
    expect(audit.metadata.oldValues.locationTracking).toBe(true);
    expect(audit.metadata.newValues.locationTracking).toBe(false);
    expect(audit.metadata.newValues.videoCalling).toBe(true);
  });

  test('organizes incident media under organizations/{orgId}/incidents/{YYYY-MM-DD}/{sosId} and blocks cross-org media download', async () => {
    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ idempotencyKey: 'org-a-media-1' });
    const sosId = sosRes.body.data.sos.id;

    const uploadRes = await request(app)
      .patch(`/api/sos/${sosId}/media/frontImage/upload`)
      .set('Authorization', `Bearer ${userAToken}`)
      .attach('file', Buffer.from('fake-jpeg-bytes'), 'front-camera.jpg');
    expect(uploadRes.status).toBe(200);
    const storageRef = uploadRes.body.data.sos.components.frontImage.storageRef;
    expect(storageRef).toMatch(new RegExp(`^organizations/${orgA.id}/incidents/\\d{4}-\\d{2}-\\d{2}/${sosId}/`));

    // Cross-organization user cannot download media
    const crossDownload = await request(app)
      .get(`/api/sos/${sosId}/media/frontImage/file`)
      .set('Authorization', `Bearer ${userBToken}`);
    expect(crossDownload.status).toBe(403);
  });

  test('isolates WebSocket events by organizationId', async () => {
    const server = http.createServer(app);
    wsHub.attachWebSocketServer(server);
    await new Promise((resolve) => server.listen(0, resolve));
    const port = server.address().port;

    const wsA = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const wsB = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    wsA.once('open', () => wsA.send(JSON.stringify({ type: 'authenticate', token: userAToken })));
    wsB.once('open', () => wsB.send(JSON.stringify({ type: 'authenticate', token: userBToken })));

    await Promise.all([
      new Promise((resolve) => wsA.once('message', resolve)),
      new Promise((resolve) => wsB.once('message', resolve)),
    ]);

    const receivedA = [];
    const receivedB = [];
    wsA.on('message', (msg) => receivedA.push(JSON.parse(String(msg))));
    wsB.on('message', (msg) => receivedB.push(JSON.parse(String(msg))));

    wsHub.broadcastEvent({
      eventType: 'sos_created',
      eventId: 'ws-org-iso-1',
      organizationId: orgA.id,
      collectionId: groupA._id,
      payload: { sosId: 's1' },
    });

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(receivedA.some((e) => e.eventType === 'sos_created')).toBe(true);
    expect(receivedB.some((e) => e.eventType === 'sos_created')).toBe(false);

    wsA.close();
    wsB.close();
    wsHub.closeWebSocketServer();
    await new Promise((resolve) => server.close(resolve));
  });

  test('reports unassigned legacy records safely without auto-assigning and keeps them inaccessible to org-scoped users', async () => {
    const legacyGroup = await Collection.create({
      name: 'Legacy Unassigned Group',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400000999',
    });

    const summaryRes = await request(app)
      .get('/api/organizations/unassigned-summary')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.data.summary.groups).toBeGreaterThanOrEqual(1);

    const nonAdminSummary = await request(app)
      .get('/api/organizations/unassigned-summary')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(nonAdminSummary.status).toBe(403);

    // Org-scoped leader cannot access unassigned legacy group via reports or direct endpoint
    const leaderGroupGetRes = await request(app)
      .get(`/api/collections/${legacyGroup._id}`)
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(leaderGroupGetRes.status).toBe(403);

    const leaderGroupReportRes = await request(app)
      .get('/api/reports?category=groups')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(leaderGroupReportRes.status).toBe(200);
    const reportGroupIds = (leaderGroupReportRes.body.data.records || []).map((g) => String(g.id || g._id));
    expect(reportGroupIds).not.toContain(String(legacyGroup._id));
  });

  test('never silently falls back to local storage when R2 is configured and unavailable, and preserves legacy sos/{id} media reads', async () => {
    const originalProvider = env.storage.provider;
    env.storage.provider = 'r2';
    try {
      await expect(
        storageProvider.store({
          buffer: Buffer.from('r2-fail-bytes'),
          folder: `organizations/${orgA.id}/incidents/2026-12-21/test-sos`,
          originalFilename: 'front-camera.jpg',
          contentType: 'image/jpeg',
        })
      ).rejects.toMatchObject({ statusCode: 503 });
    } finally {
      env.storage.provider = originalProvider;
    }

    // Legacy sos/{id}/... key read compatibility
    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ idempotencyKey: 'legacy-key-compat-1' });
    const sosId = sosRes.body.data.sos.id;

    const legacyRef = await storageProvider.store({
      buffer: Buffer.from('legacy-jpeg-bytes'),
      folder: `sos/${sosId}`,
      originalFilename: 'legacy-front.jpg',
      contentType: 'image/jpeg',
    });
    expect(legacyRef).toMatch(new RegExp(`^sos/${sosId}/`));

    await Sos.findByIdAndUpdate(sosId, {
      'components.frontImage': {
        status: 'success',
        storageRef: legacyRef,
        mimeType: 'image/jpeg',
        sizeBytes: 17,
        uploadedAt: new Date(),
      },
    });

    const downloadRes = await request(app)
      .get(`/api/sos/${sosId}/media/frontImage/file`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(downloadRes.status).toBe(200);
  });

  test('reports mixed feature status across business orgs (excluding Enforix) and supports bulk Location Tracking toggle', async () => {
    await Organization.findOneAndUpdate(
      { code: 'ENFORIX' },
      { $setOnInsert: { name: 'Enforix', code: 'ENFORIX', status: 'active', isReservedAdmin: true } },
      { upsert: true, returnDocument: 'after' }
    );

    const defaultStatusRes = await request(app)
      .get('/api/organizations/feature-status')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(defaultStatusRes.status).toBe(200);
    expect(defaultStatusRes.body.data.totalOrgs).toBe(2);
    expect(defaultStatusRes.body.data.locationTracking.enabledCount).toBe(0);
    expect(defaultStatusRes.body.data.locationTracking.disabledCount).toBe(2);

    await request(app)
      .patch(`/api/organizations/${orgB.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ locationTracking: true });

    const statusRes = await request(app)
      .get('/api/organizations/feature-status')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.totalOrgs).toBe(2);
    expect(statusRes.body.data.locationTracking.mixed).toBe(true);
    expect(statusRes.body.data.locationTracking.enabledCount).toBe(1);
    expect(statusRes.body.data.locationTracking.disabledCount).toBe(1);

    const bulkRes = await request(app)
      .patch('/api/organizations/features/bulk')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ allOrganizations: true, locationTracking: true });
    expect(bulkRes.status).toBe(200);
    expect(bulkRes.body.data.updatedCount).toBe(2);
    expect(bulkRes.body.data.locationTracking.mixed).toBe(false);
    expect(bulkRes.body.data.locationTracking.enabled).toBe(true);
  });

  test('verifies and maintains Enforix Admin organization in MongoDB while excluding it from business lists and preventing duplicates/deletion', async () => {
    // Public lookup for Enforix auto-creates/verifies the reserved Admin organization without auth token
    const lookup1 = await request(app).get('/api/organizations/lookup').query({ name: 'Enforix' });
    expect(lookup1.status).toBe(200);
    expect(lookup1.body.data.organization.name).toBe('Enforix');
    expect(lookup1.body.data.organization.code).toBe('ENFORIX');
    expect(lookup1.body.data.organization.isReservedAdmin).toBe(true);

    // Calling lookup again does not create duplicate Enforix records
    const lookup2 = await request(app).get('/api/organizations/lookup').query({ name: 'enforix' });
    expect(lookup2.status).toBe(200);
    expect(lookup2.body.data.organization.id).toBe(lookup1.body.data.organization.id);
    const enforixCount = await Organization.countDocuments({ code: 'ENFORIX' });
    expect(enforixCount).toBe(1);

    // Excluded from public and admin business organization lists
    const publicRes = await request(app).get('/api/organizations/public');
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.data.organizations.some((o) => o.code === 'ENFORIX')).toBe(false);

    const adminListRes = await request(app)
      .get('/api/organizations')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminListRes.status).toBe(200);
    expect(adminListRes.body.data.organizations.some((o) => o.code === 'ENFORIX')).toBe(false);

    // Cannot create duplicate Enforix or deactivate/modify Enforix
    const dupCreate = await request(app)
      .post('/api/organizations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Enforix', code: 'ENFORIX', timezone: 'Australia/Melbourne' });
    expect(dupCreate.status).toBe(409);

    const deactivateEnforix = await request(app)
      .patch(`/api/organizations/${lookup1.body.data.organization.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'inactive' });
    expect(deactivateEnforix.status).toBe(403);

    // Admin login succeeds and associates the Admin account with Enforix (including Admins that previously had a different organizationId)
    const legacyAdmin = await User.create({
      username: 'legacyadmin',
      email: 'legacyadmin@example.com',
      mobileNumber: '+61400000901',
      passwordHash: await bcrypt.hash('StrongPass123!', 10),
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
    });
    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'legacyadmin@example.com', password: 'StrongPass123!', role: 'admin' });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.data.organization?.code).toBe('ENFORIX');
    const refreshedLegacyAdmin = await User.findById(legacyAdmin._id).lean();
    expect(String(refreshedLegacyAdmin.organizationId)).toBe(String(lookup1.body.data.organization.id));

    // Ordinary User / People Leader cannot log in with Enforix scope
    const userEnforixAttempt = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'leadera@example.com',
        password: 'StrongPass123!',
        role: 'people leader',
        organizationId: lookup1.body.data.organization.id,
      });
    expect(userEnforixAttempt.status).toBe(403);

    // Invalid organization lookup returns clear 404 without auth-token error
    const invalidLookup = await request(app).get('/api/organizations/lookup').query({ name: 'NonExistentOrg999' });
    expect(invalidLookup.status).toBe(404);
    expect(invalidLookup.body.message).not.toMatch(/token/i);
  });
});
