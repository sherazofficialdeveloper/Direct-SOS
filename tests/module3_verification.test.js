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
});
