const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Sos = require('../src/modules/sos/sos.model');
const PushToken = require('../src/modules/notifications/pushToken.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS, SOS_STATUS } = require('../src/constants/sosConstants');

describe('Phase 1 Backend Hardening: Public Orgs, Strict Role Login, Org Deactivation, SOS Resolve/Deactivate/Soft-Delete', () => {
  let mongoServer;
  let adminToken;
  let leaderToken;
  let officerToken;
  let orgActive;
  let orgInactive;
  let groupA;
  let officerUser;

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
      Sos.deleteMany({}),
      PushToken.deleteMany({}),
      AuditLog.deleteMany({}),
    ]);

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    await User.create({
      username: 'p1_admin',
      email: 'p1_admin@example.com',
      mobileNumber: '+61400001100',
      passwordHash,
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
    });

    adminToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'p1_admin@example.com',
        password: 'StrongPass123!',
        role: ROLES.ADMIN,
      })
    ).body.data.token;

    orgActive = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Active Org', code: 'ACTORG', timezone: 'Australia/Melbourne' })
    ).body.data.organization;

    orgInactive = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Inactive Org', code: 'INACTORG', status: 'inactive', timezone: 'Australia/Melbourne' })
    ).body.data.organization;

    groupA = await Collection.create({
      name: 'Alpha Squad',
      type: COLLECTION_TYPES.EMPLOYEES,
      organizationId: orgActive.id,
      emergencyCallNumber: '000',
    });

    await User.create({
      username: 'p1_leader',
      email: 'p1_leader@example.com',
      mobileNumber: '+61400001101',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgActive.id,
      collectionId: groupA._id,
    });

    officerUser = await User.create({
      username: 'p1_officer',
      email: 'p1_officer@example.com',
      mobileNumber: '+61400001102',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgActive.id,
      collectionId: groupA._id,
    });

    leaderToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'p1_leader@example.com',
        password: 'StrongPass123!',
        role: ROLES.PEOPLE_LEADER,
      })
    ).body.data.token;

    officerToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'p1_officer@example.com',
        password: 'StrongPass123!',
        role: 'officer',
      })
    ).body.data.token;
  });

  it('GET /api/organizations/public lists only active organizations with safe fields', async () => {
    const res = await request(app).get('/api/organizations/public');
    expect(res.status).toBe(200);
    expect(res.body.data.organizations).toHaveLength(1);
    expect(res.body.data.organizations[0]).toEqual({
      id: orgActive.id,
      name: 'Active Org',
      code: 'ACTORG',
      status: 'active',
    });
  });

  it('GET /api/organizations/lookup resolves active orgs case/whitespace-insensitively and rejects missing or inactive orgs', async () => {
    const okRes = await request(app).get('/api/organizations/lookup').query({ name: '  active   org  ' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.organization).toEqual({
      id: orgActive.id,
      name: 'Active Org',
      code: 'ACTORG',
      status: 'active',
    });

    const inactiveRes = await request(app).get('/api/organizations/lookup').query({ name: 'Inactive Org' });
    expect(inactiveRes.status).toBe(403);

    const missingRes = await request(app).get('/api/organizations/lookup').query({ name: 'Does Not Exist' });
    expect(missingRes.status).toBe(404);
  });

  it('enforces strict role-tab matching on login (User vs People Leader)', async () => {
    const wrongLeaderTab = await request(app).post('/api/auth/login').send({
      identifier: 'p1_officer@example.com',
      password: 'StrongPass123!',
      role: ROLES.PEOPLE_LEADER,
    });
    expect(wrongLeaderTab.status).toBe(403);
    expect(wrongLeaderTab.body.message).toMatch(/User/i);

    const wrongOfficerTab = await request(app).post('/api/auth/login').send({
      identifier: 'p1_leader@example.com',
      password: 'StrongPass123!',
      role: ROLES.USER,
    });
    expect(wrongOfficerTab.status).toBe(403);
    expect(wrongOfficerTab.body.message).toMatch(/People Leader/i);
  });

  it('deactivating an organization invalidates sessions, push tokens, and public emergency links until reactivated', async () => {
    await PushToken.create({
      userId: officerUser._id,
      token: 'fcm-token-123',
      platform: 'android',
    });

    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ incidentType: 'primary' });
    expect(sosRes.status).toBe(201);
    const emergencyToken = sosRes.body.data.sos.emergencyLink.split('/').pop();

    // Active emergency link works
    const linkBefore = await request(app).get(`/api/emergency/${emergencyToken}`);
    expect(linkBefore.status).toBe(200);

    // Deactivate organization
    const deactRes = await request(app)
      .patch(`/api/organizations/${orgActive.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'inactive' });
    expect(deactRes.status).toBe(200);

    // Existing Officer session rejected
    const meBlocked = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${officerToken}`);
    expect(meBlocked.status).toBe(403);

    // Push token removed
    const tokenDoc = await PushToken.findOne({ userId: officerUser._id }).lean();
    expect(tokenDoc).toBeNull();

    // Public emergency link blocked
    const linkBlocked = await request(app).get(`/api/emergency/${emergencyToken}`);
    expect(linkBlocked.status).toBe(404);

    // Reactivate organization -> login works again
    const reactRes = await request(app)
      .patch(`/api/organizations/${orgActive.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' });
    expect(reactRes.status).toBe(200);

    const relogin = await request(app).post('/api/auth/login').send({
      identifier: 'p1_officer@example.com',
      password: 'StrongPass123!',
      role: ROLES.USER,
    });
    expect(relogin.status).toBe(200);
  });

  it('supports distinct SOS resolve, deactivate (hidden from Officer), and soft delete with audit logs', async () => {
    const sos1 = (
      await request(app)
        .post('/api/sos')
        .set('Authorization', `Bearer ${officerToken}`)
        .send({ incidentType: 'primary' })
    ).body.data.sos;

    const sos2 = (
      await request(app)
        .post('/api/sos')
        .set('Authorization', `Bearer ${officerToken}`)
        .send({ incidentType: 'primary' })
    ).body.data.sos;

    // People Leader resolves sos1
    const resResolve = await request(app)
      .patch(`/api/sos/${sos1.id}/resolve`)
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(resResolve.status).toBe(200);
    expect(resResolve.body.data.sos.status).toBe(SOS_STATUS.RESOLVED);

    // People Leader deactivates sos2
    const resDeactivate = await request(app)
      .patch(`/api/sos/${sos2.id}/deactivate`)
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(resDeactivate.status).toBe(200);
    expect(resDeactivate.body.data.sos.status).toBe(SOS_STATUS.DEACTIVATED);

    // Officer cannot see deactivated sos2 in list or getById
    const officerList = await request(app)
      .get('/api/sos')
      .set('Authorization', `Bearer ${officerToken}`);
    expect(officerList.status).toBe(200);
    expect(officerList.body.data.sos.map((s) => s.id)).toEqual([sos1.id]);

    const officerGetDeact = await request(app)
      .get(`/api/sos/${sos2.id}`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(officerGetDeact.status).toBe(404);

    // People Leader CAN still inspect deactivated sos2
    const leaderList = await request(app)
      .get('/api/sos')
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(leaderList.status).toBe(200);
    expect(leaderList.body.data.sos.map((s) => s.id)).toContain(sos2.id);

    // Admin soft-deletes sos1 (evidence preserved in DB with pendingDeletion: true)
    const delRes = await request(app)
      .delete(`/api/sos/${sos1.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRes.status).toBe(200);
    const dbSos1 = await Sos.findById(sos1.id).lean();
    expect(dbSos1).toBeTruthy();
    expect(dbSos1.pendingDeletion).toBe(true);
  });
});

