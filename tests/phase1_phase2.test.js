const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Device = require('../src/modules/devices/device.model');
const DeviceLoginEvent = require('../src/modules/devices/deviceLoginEvent.model');
const Notification = require('../src/modules/notifications/notification.model');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase 1 (Primary/Assistant SOS) & Phase 2 (Device Management)', () => {
  let mongoServer;
  let collection;
  let adminUser;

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
      User.deleteMany({}),
      Collection.deleteMany({}),
      Device.deleteMany({}),
      DeviceLoginEvent.deleteMany({}),
      Notification.deleteMany({}),
    ]);

    collection = await Collection.create({
      name: 'Alpha Team',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400000000',
    });

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    adminUser = await User.create({
      username: 'superadmin1',
      email: 'superadmin1@example.com',
      mobileNumber: '+61400000001',
      passwordHash,
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
    });

    await User.create({
      username: 'membera',
      email: 'membera@example.com',
      mobileNumber: '+61400000002',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      collectionId: collection._id,
    });

    await User.create({
      username: 'memberb',
      email: 'memberb@example.com',
      mobileNumber: '+61400000003',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      collectionId: collection._id,
    });
  });

  test('Phase 1: separates primary and assistant SOS incidentType in creation, listing, and reports', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'membera@example.com', password: 'StrongPass123!', role: ROLES.USER });
    expect(loginRes.status).toBe(200);
    const token = loginRes.body.data.token;

    const primaryRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${token}`)
      .send({ idempotencyKey: 'primary-key-001' });
    expect(primaryRes.status).toBe(201);
    expect(primaryRes.body.data.sos.incidentType).toBe('primary');

    const assistantRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${token}`)
      .send({ idempotencyKey: 'assistant-key-001', incidentType: 'assistant' });
    expect(assistantRes.status).toBe(201);
    expect(assistantRes.body.data.sos.incidentType).toBe('assistant');

    const assistantList = await request(app)
      .get('/api/sos?incidentType=assistant')
      .set('Authorization', `Bearer ${token}`);
    expect(assistantList.status).toBe(200);
    expect(assistantList.body.data.sos).toHaveLength(1);
    expect(assistantList.body.data.sos[0].incidentType).toBe('assistant');

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'superadmin1@example.com', password: 'StrongPass123!', role: ROLES.ADMIN });
    const adminToken = adminLogin.body.data.token;

    const assistantReport = await request(app)
      .get('/api/sos/reports?incidentType=assistant')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(assistantReport.status).toBe(200);
    expect(assistantReport.body.data.records).toHaveLength(1);
    expect(assistantReport.body.data.records[0].incidentType).toBe('assistant');
  });

  test('Phase 2: registers devices, detects cross-account login, enforces block & session revocation, and reactivates', async () => {
    const deviceInfo = {
      deviceId: 'dsos-android-secure-001',
      manufacturer: 'Google',
      model: 'Pixel 8',
      deviceName: 'Pixel 8',
      osVersion: 'android 14',
      appVersion: '1.0.0',
    };

    const loginA = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'membera@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
        device: deviceInfo,
      });
    expect(loginA.status).toBe(200);
    const tokenA = loginA.body.data.token;

    // Super Admin receives new device login notification
    const newDeviceNotes = await Notification.find({ recipientUserId: adminUser._id, category: 'device' });
    expect(newDeviceNotes.some((n) => n.title === 'New device login')).toBe(true);

    // Same device used by second account
    const loginB = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'memberb@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
        device: deviceInfo,
      });
    expect(loginB.status).toBe(200);

    const crossAccountNotes = await Notification.find({ recipientUserId: adminUser._id, category: 'device' });
    expect(crossAccountNotes.some((n) => n.title === 'Device used by another account')).toBe(true);

    // Admin lists devices and blocks the device
    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'superadmin1@example.com', password: 'StrongPass123!', role: ROLES.ADMIN });
    const adminToken = adminLogin.body.data.token;

    const listRes = await request(app)
      .get('/api/devices')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.devices).toHaveLength(1);
    const deviceDbId = listRes.body.data.devices[0].id;
    expect(listRes.body.data.devices[0].associatedUsers).toHaveLength(2);

    const blockRes = await request(app)
      .patch(`/api/devices/${deviceDbId}/block`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Lost device' });
    expect(blockRes.status).toBe(200);
    expect(blockRes.body.data.device.status).toBe('blocked');

    // Existing token from blocked device is revoked immediately
    const meBlocked = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${tokenA}`);
    expect([401, 403]).toContain(meBlocked.status);

    // New login attempt from blocked device is rejected
    const blockedLogin = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'membera@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
        device: deviceInfo,
      });
    expect(blockedLogin.status).toBe(403);

    // Reactivate device and verify login works again
    const activateRes = await request(app)
      .patch(`/api/devices/${deviceDbId}/activate`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(activateRes.status).toBe(200);
    expect(activateRes.body.data.device.status).toBe('active');

    const reactivatedLogin = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'membera@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
        device: deviceInfo,
      });
    expect(reactivatedLogin.status).toBe(200);

    // Stay keeps device authorized without revoking session or sending extra notifications
    const notifCountBeforeStay = await Notification.countDocuments({ category: 'device' });
    const stayRes = await request(app)
      .patch(`/api/devices/${deviceDbId}/stay`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(stayRes.status).toBe(200);
    expect(stayRes.body.data.device.status).toBe('active');
    const notifCountAfterStay = await Notification.countDocuments({ category: 'device' });
    expect(notifCountAfterStay).toBe(notifCountBeforeStay);

    // Repeated login by same Stay-confirmed account does NOT create duplicate device notifications
    const repeatLoginA = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'membera@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
        device: deviceInfo,
      });
    expect(repeatLoginA.status).toBe(200);
    expect(await Notification.countDocuments({ category: 'device' })).toBe(notifCountAfterStay);

    // Different account on same physical device does NOT inherit Stay authorization
    const crossLoginB = await request(app)
      .post('/api/auth/login')
      .send({
        identifier: 'memberb@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
        device: deviceInfo,
      });
    expect(crossLoginB.status).toBe(200);
    expect(await Notification.countDocuments({ category: 'device' })).toBeGreaterThan(notifCountAfterStay);

    // Device report returns summary and events
    const reportRes = await request(app)
      .get('/api/devices/reports')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(reportRes.status).toBe(200);
    expect(reportRes.body.data.records).toHaveLength(1);
    expect(reportRes.body.data.events.length).toBeGreaterThanOrEqual(4);
  });
});
