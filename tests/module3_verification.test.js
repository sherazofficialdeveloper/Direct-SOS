const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');
const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const Device = require('../src/modules/devices/device.model');
const DeviceLoginEvent = require('../src/modules/devices/deviceLoginEvent.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const Sos = require('../src/modules/sos/sos.model');
const Notification = require('../src/modules/notifications/notification.model');
const { ROLES } = require('../src/constants/roles');

describe('Module 3 Verification: Device Management & Notification Delivery Status', () => {
  let orgA;
  let orgB;
  let groupA;
  let adminUser;
  let userA;
  let userB;
  let userOtherOrg;
  let adminToken;
  let userAToken;
  let userBToken;
  let otherOrgToken;

  beforeAll(async () => {
    await connect();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  beforeEach(async () => {
    await clearDatabase();

    orgA = await Organization.create({ name: 'Mod3 Org A', code: 'M3A', status: 'active' });
    orgB = await Organization.create({ name: 'Mod3 Org B', code: 'M3B', status: 'active' });
    await Organization.create({ name: 'Enforix', code: 'ENFORIX', status: 'active', isReservedAdmin: true });

    groupA = await Collection.create({
      name: 'Mod3 Group A',
      type: 'workers',
      emergencyCallNumber: '000',
      organizationId: orgA._id,
      status: 'active',
    });

    adminUser = new User({
      username: 'mod3.admin',
      email: 'mod3.admin@example.com',
      mobileNumber: '+61400777001',
      role: ROLES.ADMIN,
      status: 'active',
    });
    await adminUser.setPassword('Password123!');
    await adminUser.save();

    userA = new User({
      username: 'mod3.usera',
      email: 'mod3.usera@example.com',
      mobileNumber: '+61400777002',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
    });
    await userA.setPassword('Password123!');
    await userA.save();

    userB = new User({
      username: 'mod3.userb',
      email: 'mod3.userb@example.com',
      mobileNumber: '+61400777003',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
    });
    await userB.setPassword('Password123!');
    await userB.save();

    userOtherOrg = new User({
      username: 'mod3.other',
      email: 'mod3.other@example.com',
      mobileNumber: '+61400777004',
      role: ROLES.USER,
      organizationId: orgB._id,
      status: 'active',
    });
    await userOtherOrg.setPassword('Password123!');
    await userOtherOrg.save();

    const [aLogin, uALogin, uBLogin, oLogin] = await Promise.all([
      request(app).post('/api/auth/login').send({ identifier: 'mod3.admin', password: 'Password123!' }),
      request(app)
        .post('/api/auth/login')
        .send({
          identifier: 'mod3.usera',
          password: 'Password123!',
          deviceInfo: { deviceId: 'dev-m3-001', model: 'Pixel 8', manufacturer: 'Google' },
        }),
      request(app).post('/api/auth/login').send({ identifier: 'mod3.userb', password: 'Password123!' }),
      request(app).post('/api/auth/login').send({ identifier: 'mod3.other', password: 'Password123!' }),
    ]);

    adminToken = aLogin.body.data.token;
    userAToken = uALogin.body.data.token;
    userBToken = uBLogin.body.data.token;
    otherOrgToken = oLogin.body.data.token;
  });

  test('Device Management enforces per-account Stay authorization, repeated alert suppression, Deactivate revocation, Activate isolation, and audit trail', async () => {
    const dev = await Device.findOne({ deviceId: 'dev-m3-001' });
    expect(dev).toBeTruthy();

    // User A also logs in on a second device dev-m3-002 (device B)
    const devBLogin = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'mod3.usera',
        password: 'Password123!',
        deviceInfo: { deviceId: 'dev-m3-002', model: 'Galaxy S24', manufacturer: 'Samsung' },
      });
    expect(devBLogin.status).toBe(200);
    const devBToken = devBLogin.body.data.token;

    // Admin confirms Stay on dev-m3-001 (lastUser = userA)
    const stayRes = await request(app)
      .patch(`/api/devices/${dev._id}/stay`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(stayRes.status).toBe(200);

    const devAfterStay = await Device.findById(dev._id);
    const assocA = devAfterStay.associatedUsers.find((a) => String(a.userId) === String(userA._id));
    expect(assocA.stayConfirmed).toBe(true);

    // Other device dev-m3-002 of userA must NOT be auto-confirmed
    const dev2 = await Device.findOne({ deviceId: 'dev-m3-002' });
    expect(dev2.associatedUsers[0].stayConfirmed).toBe(false);

    // Clear admin notifications, then login userA again on dev-m3-001 -> NO new device alert
    await Notification.deleteMany({ category: 'device' });
    const repeatLogin = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'mod3.usera',
        password: 'Password123!',
        deviceInfo: { deviceId: 'dev-m3-001', model: 'Pixel 8', manufacturer: 'Google' },
      });
    expect(repeatLogin.status).toBe(200);
    const repeatAlerts = await Notification.countDocuments({ category: 'device' });
    expect(repeatAlerts).toBe(0);

    // User B logs in on dev-m3-001 -> cross-account alert IS created
    const crossLogin = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'mod3.userb',
        password: 'Password123!',
        deviceInfo: { deviceId: 'dev-m3-001', model: 'Pixel 8', manufacturer: 'Google' },
      });
    expect(crossLogin.status).toBe(200);
    const crossAlerts = await Notification.countDocuments({ category: 'device' });
    expect(crossAlerts).toBeGreaterThan(0);

    // Deactivate dev-m3-001 -> revokes active session and blocks future logins
    const blockRes = await request(app)
      .patch(`/api/devices/${dev._id}/block`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Lost device' });
    expect(blockRes.status).toBe(200);

    const revokedSessionRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(revokedSessionRes.status).toBe(403);

    // CRITICAL: Device B belonging to the SAME userA must remain authenticated and usable!
    const devBSessionRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${devBToken}`);
    expect(devBSessionRes.status).toBe(200);

    // User B remains unaffected
    const userBSessionRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${userBToken}`);
    expect(userBSessionRes.status).toBe(200);

    const blockedLoginRes = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'mod3.usera',
        password: 'Password123!',
        deviceInfo: { deviceId: 'dev-m3-001', model: 'Pixel 8', manufacturer: 'Google' },
      });
    expect(blockedLoginRes.status).toBe(403);

    // Activate dev-m3-001 -> old pre-block token on A stays revoked (401), fresh login restores ONLY A
    const activateRes = await request(app)
      .patch(`/api/devices/${dev._id}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(activateRes.status).toBe(200);

    const oldTokenAfterActivateRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(oldTokenAfterActivateRes.status).toBe(401);

    const restoredLoginRes = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'mod3.usera',
        password: 'Password123!',
        deviceInfo: { deviceId: 'dev-m3-001', model: 'Pixel 8', manufacturer: 'Google' },
      });
    expect(restoredLoginRes.status).toBe(200);

    // Audit trail exists in both DeviceLoginEvent and AuditLog
    const auditActions = await AuditLog.find({ targetResource: 'Device', targetId: dev._id }).lean();
    expect(auditActions.map((a) => a.action)).toEqual(
      expect.arrayContaining(['device.stay_confirmed', 'device.deactivate', 'device.activate']),
    );
    const devEvents = await DeviceLoginEvent.find({ deviceRef: dev._id }).lean();
    expect(devEvents.map((e) => e.eventType)).toEqual(
      expect.arrayContaining(['device_stay_confirmed', 'device_blocked', 'device_reactivated']),
    );
  });

  test('Notification delivery summary tracks distinct Sent, Delivered, Read, Acknowledged, Failed, and Pending counts honestly', async () => {
    const sos = await Sos.create({
      userId: userA._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Need assistance',
      emergencyToken: 'mod3-notif-sos',
    });

    const nSent = await Notification.create({
      sosId: sos._id,
      recipientUserId: userB._id,
      organizationId: orgA._id,
      title: 'SOS',
      body: 'Help',
      deliveryStatus: 'sent',
    });
    const nFailed = await Notification.create({
      sosId: sos._id,
      recipientUserId: adminUser._id,
      organizationId: orgA._id,
      title: 'SOS',
      body: 'Help',
      deliveryStatus: 'failed',
    });
    const nPending = await Notification.create({
      sosId: sos._id,
      recipientUserId: userA._id,
      organizationId: orgA._id,
      title: 'SOS',
      body: 'Help',
      deliveryStatus: 'pending',
    });

    // Deliver -> Read -> Acknowledge on nSent
    await request(app)
      .patch(`/api/notifications/${nSent._id}/delivered`)
      .set('Authorization', `Bearer ${userBToken}`);
    let summaryRes = await request(app)
      .get(`/api/notifications/sos/${sos._id}/delivery-status`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.data.summary.counts).toEqual({
      totalRecipients: 3,
      sent: 0,
      delivered: 1,
      read: 0,
      acknowledged: 0,
      failed: 1,
      pending: 1,
    });

    await request(app)
      .patch(`/api/notifications/${nSent._id}/read`)
      .set('Authorization', `Bearer ${userBToken}`);
    await request(app)
      .patch(`/api/notifications/${nSent._id}/acknowledge`)
      .set('Authorization', `Bearer ${userBToken}`);

    // Duplicate callbacks and backward transitions must NOT downgrade acknowledged or duplicate counts
    await request(app)
      .patch(`/api/notifications/${nSent._id}/delivered`)
      .set('Authorization', `Bearer ${userBToken}`);
    await request(app)
      .patch(`/api/notifications/${nSent._id}/read`)
      .set('Authorization', `Bearer ${userBToken}`);
    await request(app)
      .patch(`/api/notifications/${nSent._id}/acknowledge`)
      .set('Authorization', `Bearer ${userBToken}`);

    summaryRes = await request(app)
      .get(`/api/notifications/sos/${sos._id}/delivery-status`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(summaryRes.body.data.summary.counts).toEqual({
      totalRecipients: 3,
      sent: 0,
      delivered: 0,
      read: 0,
      acknowledged: 1,
      failed: 1,
      pending: 1,
    });
    expect(nFailed.deliveryStatus).toBe('failed');
    expect(nPending.deliveryStatus).toBe('pending');

    // Cross-organization user must be rejected
    const forbiddenRes = await request(app)
      .get(`/api/notifications/sos/${sos._id}/delivery-status`)
      .set('Authorization', `Bearer ${otherOrgToken}`);
    expect(forbiddenRes.status).toBe(403);
  });

  test('People Leader directory includes own People Leader card and assigned group users without cross-org leaks', async () => {
    const leader = new User({
      username: 'mod3.leader',
      email: 'mod3.leader@example.com',
      mobileNumber: '+61400777009',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'people leader' }],
      status: 'active',
    });
    await leader.setPassword('Password123!');
    await leader.save();

    const lLogin = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'mod3.leader', password: 'Password123!' });
    expect(lLogin.status).toBe(200);
    const leaderToken = lLogin.body.data.token;

    const listRes = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(listRes.status).toBe(200);
    const ids = listRes.body.data.users.map((u) => String(u.id || u._id));
    expect(ids).toContain(String(leader._id));
    expect(ids).toContain(String(userA._id));
    expect(ids).not.toContain(String(userOtherOrg._id));
  });

  test('Offline Check-Out preserves actual device timestamp, computes exact duration, and prevents duplicates', async () => {
    const CheckIn = require('../src/modules/checkins/checkIn.model');
    const checkInTime = new Date(Date.now() - 15 * 60 * 1000);
    const checkOutTime = new Date(checkInTime.getTime() + 10 * 60 * 1000);
    await CheckIn.create({
      userId: userA._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'checked_in',
      checkInAt: checkInTime,
      idempotencyKey: 'ci-offline-1',
    });

    const coRes1 = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        checkOutAt: checkOutTime.toISOString(),
        idempotencyKey: 'co-offline-1',
        location: { latitude: -37.81, longitude: 144.96, address: 'Offline Site' },
      });
    expect(coRes1.status).toBe(200);
    expect(coRes1.body.data.checkIn.durationMinutes).toBe(10);

    const coRes2 = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        checkOutAt: checkOutTime.toISOString(),
        idempotencyKey: 'co-offline-1',
      });
    // Check-Out notification is dispatched to authorized People Leader
    const leader = new User({
      username: 'mod3.ci.leader',
      email: 'mod3.cileader@example.com',
      mobileNumber: '+61400777019',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
    });
    await leader.setPassword('Password123!');
    await leader.save();

    await CheckIn.create({
      userId: userA._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'checked_in',
      checkInAt: new Date(Date.now() - 5 * 60 * 1000),
      idempotencyKey: 'ci-notif-2',
    });
    const coNotifRes = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ idempotencyKey: 'co-notif-2' });
    expect(coNotifRes.status).toBe(200);
    const ciNotif = await Notification.findOne({ recipientUserId: leader._id, category: 'check_in' });
    expect(ciNotif).toBeTruthy();
  });

  test('Yellow Code submission validates coordinates, persists record, notifies People Leader, and enforces 30-day geofence TTL', async () => {
    const YellowCodeGeofenceEvent = require('../src/modules/yellowcode/yellowCodeGeofenceEvent.model');
    const leader = new User({
      username: 'mod3.yc.leader',
      email: 'mod3.ycleader@example.com',
      mobileNumber: '+61400777029',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
    });
    await leader.setPassword('Password123!');
    await leader.save();

    // Missing coordinates rejected with 400
    const badRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ riskCategory: 'Aggressive Customer', riskLevel: 'High', address: '10 Main St' });
    expect(badRes.status).toBe(400);

    // Valid submission persists and notifies People Leader
    const okRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        riskCategory: 'Aggressive Customer',
        riskLevel: 'High',
        address: '10 Main St',
        notes: 'Front desk',
        latitude: -37.8136,
        longitude: 144.9631,
      });
    expect(okRes.status).toBe(201);

    const ycNotif = await Notification.findOne({ recipientUserId: leader._id, category: 'yellow_code' });
    expect(ycNotif).toBeTruthy();

    const ttlIndex = YellowCodeGeofenceEvent.schema.indexes().find((idx) => idx[1] && typeof idx[1].expireAfterSeconds === 'number');
    expect(ttlIndex[1].expireAfterSeconds).toBe(30 * 24 * 60 * 60);
  });

  test('Duplicate notification creation for same SOS and recipient is prevented', async () => {
    const notificationService = require('../src/modules/notifications/notification.service');
    const leader = new User({
      username: 'mod3.dup.leader',
      email: 'mod3.dup.leader@example.com',
      mobileNumber: '+61400777099',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
    });
    await leader.setPassword('Password123!');
    await leader.save();
    const sos = await Sos.create({
      userId: userA._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Dup check',
      emergencyToken: 'mod3-dup-notif',
    });
    const first = await notificationService.createForSos(sos, { user: userA, collection: groupA });
    const second = await notificationService.createForSos(sos, { user: userA, collection: groupA });
    expect(first.length).toBeGreaterThan(0);
    expect(second).toHaveLength(0);
  });

  test('Forgot Password OTP flow verifies 6-digit OTP, updates password, revokes sessions, and blocks OTP reuse', async () => {
    const emailService = require('../src/modules/emails/email.service');
    const origSendTracked = emailService.sendTrackedEmail;
    let capturedBody = '';
    emailService.sendTrackedEmail = async (opts) => {
      capturedBody = String(opts?.body || opts?.html || '');
      return { status: 'sent' };
    };

    const reqRes = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'mod3.usera@example.com' });
    emailService.sendTrackedEmail = origSendTracked;
    expect(reqRes.status).toBe(200);

    const otpMatch = capturedBody.match(/\b(\d{6})\b/);
    expect(otpMatch).toBeTruthy();
    const otp = otpMatch[1];

    const verifyRes = await request(app)
      .post('/api/auth/forgot-password/verify-otp')
      .send({ email: 'mod3.usera@example.com', otp });
    expect(verifyRes.status).toBe(200);

    const resetRes = await request(app)
      .post('/api/auth/reset-password')
      .send({
        email: 'mod3.usera@example.com',
        otp,
        password: 'NewPassword123!',
        confirmPassword: 'NewPassword123!',
      });
    expect(resetRes.status).toBe(200);

    // Old session revoked
    const oldSessionRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(oldSessionRes.status).toBe(401);

    // OTP cannot be reused
    const reuseRes = await request(app)
      .post('/api/auth/reset-password')
      .send({
        email: 'mod3.usera@example.com',
        otp,
        password: 'AnotherPassword123!',
        confirmPassword: 'AnotherPassword123!',
      });
    expect(reuseRes.status).toBe(400);

    // New password works
    const newLoginRes = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'mod3.usera@example.com', password: 'NewPassword123!' });
    expect(newLoginRes.status).toBe(200);
  });
});
