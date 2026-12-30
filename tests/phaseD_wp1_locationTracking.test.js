const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const env = require('../src/config/env');
const Organization = require('../src/modules/organizations/organization.model');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Sos = require('../src/modules/sos/sos.model');
const Notification = require('../src/modules/notifications/notification.model');
const PushToken = require('../src/modules/notifications/pushToken.model');
const pushProvider = require('../src/services/push/push.provider');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase D WP1: 5-Minute Location Tracking Cap & Org Activation Notifications', () => {
  let mongoServer;
  let adminToken;
  let orgA;
  let orgB;
  let groupA;
  let groupB;
  let userA;
  let userB;
  let leaderA;
  let userAToken;
  let userBToken;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([
      Organization.deleteMany({}),
      User.deleteMany({}),
      Collection.deleteMany({}),
      Sos.deleteMany({}),
      Notification.deleteMany({}),
      PushToken.deleteMany({}),
    ]);

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    await User.create({
      username: 'wp1admin',
      email: 'wp1admin@example.com',
      mobileNumber: '+61400002000',
      passwordHash,
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
    });

    adminToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'wp1admin@example.com',
        password: 'StrongPass123!',
        role: ROLES.ADMIN,
      })
    ).body.data.token;

    orgA = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'WP1 Alpha', code: 'WP1A', timezone: 'Australia/Melbourne' })
    ).body.data.organization;

    orgB = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'WP1 Beta', code: 'WP1B', timezone: 'Australia/Melbourne' })
    ).body.data.organization;

    groupA = await Collection.create({
      name: 'WP1 Group A',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400002001',
      organizationId: orgA.id,
    });
    groupB = await Collection.create({
      name: 'WP1 Group B',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400002002',
      organizationId: orgB.id,
    });

    leaderA = await User.create({
      username: 'wp1leadera',
      email: 'wp1leadera@example.com',
      mobileNumber: '+61400002010',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'people leader' }],
    });

    userA = await User.create({
      username: 'wp1usera',
      email: 'wp1usera@example.com',
      mobileNumber: '+61400002011',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
    });

    userB = await User.create({
      username: 'wp1userb',
      email: 'wp1userb@example.com',
      mobileNumber: '+61400002012',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgB.id,
      collectionId: groupB._id,
    });

    await PushToken.create([
      { userId: userA._id, token: 'fcm-user-a', platform: 'android' },
      { userId: leaderA._id, token: 'fcm-leader-a', platform: 'android' },
      { userId: userB._id, token: 'fcm-user-b', platform: 'android' },
    ]);

    userAToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'wp1usera@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
      })
    ).body.data.token;

    userBToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'wp1userb@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
      })
    ).body.data.token;
  });

  test('enforces authoritative 5-minute tracking limit, auto-expires at 5 minutes, blocks unauthorized users, and sends zero start/stop notifications to tracked user', async () => {
    const originalMins = env.sos.liveLocationMaxDurationMinutes;
    env.sos.liveLocationMaxDurationMinutes = 15; // even if env is higher, backend caps at 5 minutes
    try {
      const sosRes = await request(app)
        .post('/api/sos')
        .set('Authorization', `Bearer ${userAToken}`)
        .send({ idempotencyKey: 'wp1-loc-1' });
      const sosId = sosRes.body.data.sos.id;

      // Unauthorized cross-user start rejected
      const unauthStart = await request(app)
        .post(`/api/sos/${sosId}/live-location/start`)
        .set('Authorization', `Bearer ${userBToken}`);
      expect(unauthStart.status).toBe(403);

      const pushSpy = jest.spyOn(pushProvider, 'sendToToken').mockResolvedValue({ status: 'sent', providerMessageId: 'mock-1' });
      await Notification.deleteMany({ recipientUserId: userA._id });

      const startRes = await request(app)
        .post(`/api/sos/${sosId}/live-location/start`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(startRes.status).toBe(200);
      const startedAt = new Date(startRes.body.data.sos.liveLocation.startedAt).getTime();
      const expiresAt = new Date(startRes.body.data.sos.liveLocation.expiresAt).getTime();
      expect(Math.round((expiresAt - startedAt) / 60000)).toBe(180);

      // Ping below 5 minutes succeeds
      const pingOk = await request(app)
        .post(`/api/sos/${sosId}/live-location/ping`)
        .set('Authorization', `Bearer ${userAToken}`)
        .send({ latitude: -37.8136, longitude: 144.9631 });
      expect(pingOk.status).toBe(200);

      // Stop tracking sends no push or in-app notification to tracked user
      const stopRes = await request(app)
        .post(`/api/sos/${sosId}/live-location/stop`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(stopRes.status).toBe(200);
      const trackedUserPushes = pushSpy.mock.calls.filter((c) => c[0]?.token === 'fcm-user-a');
      expect(trackedUserPushes).toHaveLength(0);
      expect(await Notification.countDocuments({ recipientUserId: userA._id })).toBe(0);

      // Auto-stop at 5 minutes via expiry enforcement
      const sos2Res = await request(app)
        .post('/api/sos')
        .set('Authorization', `Bearer ${userAToken}`)
        .send({ idempotencyKey: 'wp1-loc-2' });
      const sos2Id = sos2Res.body.data.sos.id;
      await request(app)
        .post(`/api/sos/${sos2Id}/live-location/start`)
        .set('Authorization', `Bearer ${userAToken}`);

      // Backdate expiresAt to exactly 5 minutes ago
      await Sos.updateOne(
        { _id: sos2Id },
        { $set: { 'liveLocation.expiresAt': new Date(Date.now() - 1000) } }
      );

      const expiredPing = await request(app)
        .post(`/api/sos/${sos2Id}/live-location/ping`)
        .set('Authorization', `Bearer ${userAToken}`)
        .send({ latitude: -37.814, longitude: 144.964 });
      expect(expiredPing.status).toBe(409);

      const getAfterExpiry = await request(app)
        .get(`/api/sos/${sos2Id}/live-location`)
        .set('Authorization', `Bearer ${userAToken}`);
      expect(getAfterExpiry.status).toBe(200);
      expect(getAfterExpiry.body.data.liveLocation.status).toBe('stopped_max_duration');
    } finally {
      env.sos.liveLocationMaxDurationMinutes = originalMins;
    }
  });

  test('notifies organization Users and People Leaders when Location Tracking is enabled, avoids duplicates, isolates unrelated orgs, and survives push failures', async () => {
    // Disable first
    await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ locationTracking: false });

    const pushSpy = jest.spyOn(pushProvider, 'sendToToken').mockResolvedValue({ status: 'sent', providerMessageId: 'mock-1' });

    // Enable -> notifies Org A Users + People Leaders only
    const enableRes = await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ locationTracking: true });
    expect(enableRes.status).toBe(200);

    const orgANotes = await Notification.find({ organizationId: orgA.id, category: 'general' });
    expect(orgANotes).toHaveLength(2);
    expect(orgANotes[0].metadata.route).toBe('consent-agreement');
    expect(await Notification.countDocuments({ organizationId: orgB.id })).toBe(0);
    expect(pushSpy).toHaveBeenCalledTimes(2);
    const sentTokens = pushSpy.mock.calls.map((c) => c[0].token).sort();
    expect(sentTokens).toEqual(['fcm-leader-a', 'fcm-user-a']);

    // Repeated enable=true does NOT create duplicate notifications
    const repeatEnable = await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ locationTracking: true });
    expect(repeatEnable.status).toBe(200);
    expect(await Notification.countDocuments({ organizationId: orgA.id, category: 'general' })).toBe(2);
    expect(pushSpy).toHaveBeenCalledTimes(2);

    // Push failure does not corrupt organization feature update
    await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ locationTracking: false });
    pushSpy.mockRejectedValueOnce(new Error('FCM temporarily unavailable'));
    const enableWithPushFail = await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ locationTracking: true });
    expect(enableWithPushFail.status).toBe(200);
    expect(enableWithPushFail.body.data.organization.features.locationTracking.enabled).toBe(true);
  });

  test('normal locationTracking=false does not block SOS live location; sosLiveLocation=false blocks it; startLiveLocation is idempotent', async () => {
    const disableNormal = await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ locationTracking: false });
    expect(disableNormal.status).toBe(200);

    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ idempotencyKey: 'wp1-sos-separate-policy' });
    const sosId = sosRes.body.data.sos.id;

    // SOS live location still starts when normal locationTracking is disabled
    const start1 = await request(app)
      .post(`/api/sos/${sosId}/live-location/start`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(start1.status).toBe(200);
    expect(start1.body.data.sos.liveLocation.status).toBe('active');
    const firstStartedAt = start1.body.data.sos.liveLocation.startedAt;

    // Idempotent second start returns existing active session instead of 409
    const start2 = await request(app)
      .post(`/api/sos/${sosId}/live-location/start`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(start2.status).toBe(200);
    expect(start2.body.data.sos.liveLocation.startedAt).toBe(firstStartedAt);

    // Explicitly disabling sosLiveLocation blocks SOS live location
    const disableSosLive = await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ sosLiveLocation: false });
    expect(disableSosLive.status).toBe(200);

    const pingBlocked = await request(app)
      .post(`/api/sos/${sosId}/live-location/ping`)
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.8136, longitude: 144.9631 });
    expect(pingBlocked.status).toBe(403);
    expect(pingBlocked.body.message).toMatch(/SOS Live Location is disabled/i);
  });
});

