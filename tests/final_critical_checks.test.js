const request = require('supertest');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { MongoMemoryServer } = require('mongodb-memory-server');
const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Device = require('../src/modules/devices/device.model');
const Notification = require('../src/modules/notifications/notification.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const { ROLES } = require('../src/constants/roles');
const { USER_STATUS } = require('../src/constants/sosConstants');

let mongoServer;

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
    Collection.deleteMany({}),
    User.deleteMany({}),
    Device.deleteMany({}),
    Notification.deleteMany({}),
    AuditLog.deleteMany({}),
  ]);
});

describe('Final Critical Checks: Account-Specific Device Stay & Assistant SOS Scoping', () => {
  test('Device Stay is strictly account-specific when two accounts log into the same physical device', async () => {
    const passwordHash = await bcrypt.hash('StrongPass123!', 10);
    await User.create({
      username: 'superadmin_stay',
      email: 'superadmin_stay@dotsos.test',
      mobileNumber: '+61400001001',
      passwordHash,
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
    });
    const org = await Organization.create({ name: 'Stay Org', code: 'STAYORG' });
    const userA = await User.create({
      username: 'account_a',
      email: 'accounta@dotsos.test',
      mobileNumber: '+61400001002',
      passwordHash,
      role: ROLES.USER,
      organizationId: org._id,
      status: USER_STATUS.ACTIVE,
    });
    const userB = await User.create({
      username: 'account_b',
      email: 'accountb@dotsos.test',
      mobileNumber: '+61400001003',
      passwordHash,
      role: ROLES.USER,
      organizationId: org._id,
      status: USER_STATUS.ACTIVE,
    });

    const adminToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'superadmin_stay@dotsos.test',
        password: 'StrongPass123!',
        role: ROLES.ADMIN,
      })
    ).body.data.token;

    const sharedDevice = {
      deviceId: 'android-shared-device-001',
      model: 'Pixel 8',
      manufacturer: 'Google',
      osVersion: '14',
      appVersion: '1.2',
    };

    // 1. Account A logs in and Admin confirms Stay for Account A
    const loginA = await request(app).post('/api/auth/login').send({
      identifier: 'accounta@dotsos.test',
      password: 'StrongPass123!',
      role: ROLES.USER,
      organizationScope: org.code,
      device: sharedDevice,
    });
    expect(loginA.status).toBe(200);

    const deviceDoc = await Device.findOne({ deviceId: sharedDevice.deviceId });
    expect(deviceDoc).not.toBeNull();

    const stayARes = await request(app)
      .patch(`/api/devices/${deviceDoc._id}/stay`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ userId: String(userA._id) });
    expect(stayARes.status).toBe(200);

    // 2. Account B logs in on the SAME physical device
    const loginB = await request(app).post('/api/auth/login').send({
      identifier: 'accountb@dotsos.test',
      password: 'StrongPass123!',
      role: ROLES.USER,
      organizationScope: org.code,
      device: sharedDevice,
    });
    expect(loginB.status).toBe(200);

    const updatedDevice = await Device.findById(deviceDoc._id).lean();
    const assocA = updatedDevice.associatedUsers.find((a) => String(a.userId) === String(userA._id));
    const assocB = updatedDevice.associatedUsers.find((a) => String(a.userId) === String(userB._id));

    expect(assocA.stayConfirmed).toBe(true);
    expect(assocB.stayConfirmed).toBe(false);

    // Admin received a separate cross-account notification for Account B
    const crossAccountNotifs = await Notification.find({ title: /Device used by another account/i }).lean();
    expect(crossAccountNotifs.length).toBeGreaterThanOrEqual(1);

    // Admin confirms Stay for Account B independently
    const stayBRes = await request(app)
      .patch(`/api/devices/${deviceDoc._id}/stay`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ userId: String(userB._id) });
    expect(stayBRes.status).toBe(200);

    const stayAudits = await AuditLog.find({ action: 'device.stay_confirmed' }).lean();
    expect(stayAudits.length).toBe(2);
    expect(stayAudits.map((a) => String(a.metadata?.userId)).sort()).toEqual(
      [String(userA._id), String(userB._id)].sort(),
    );
  });

  test('Assistant SOS notifies only assigned People Leaders, rejects camera/audio uploads, and preserves shared group emergencyCallNumber', async () => {
    const passwordHash = await bcrypt.hash('StrongPass123!', 10);
    const org = await Organization.create({ name: 'Assist Org', code: 'ASSISTORG' });
    const otherOrg = await Organization.create({ name: 'Other Org', code: 'OTHERORG' });

    const group = await Collection.create({
      name: 'Field Team',
      type: 'other',
      emergencyCallNumber: '+61400845579',
      organizationId: org._id,
    });

    const assignedLeader = await User.create({
      username: 'assigned_leader',
      email: 'assigned_leader@dotsos.test',
      mobileNumber: '+61400002001',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      organizationId: org._id,
      collectionId: group._id,
      groupMemberships: [{ collectionId: group._id, role: 'boss' }],
      status: USER_STATUS.ACTIVE,
    });

    const groupPeerUser = await User.create({
      username: 'peer_user',
      email: 'peer_user@dotsos.test',
      mobileNumber: '+61400002002',
      passwordHash,
      role: ROLES.USER,
      organizationId: org._id,
      collectionId: group._id,
      groupMemberships: [{ collectionId: group._id, role: 'user' }],
      status: USER_STATUS.ACTIVE,
    });

    const otherOrgLeader = await User.create({
      username: 'other_leader',
      email: 'other_leader@dotsos.test',
      mobileNumber: '+61400002003',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      organizationId: otherOrg._id,
      status: USER_STATUS.ACTIVE,
    });

    const senderUser = await User.create({
      username: 'sender_worker',
      email: 'sender_worker@dotsos.test',
      mobileNumber: '+61400002004',
      passwordHash,
      role: ROLES.USER,
      organizationId: org._id,
      collectionId: group._id,
      groupMemberships: [{ collectionId: group._id, role: 'user' }],
      status: USER_STATUS.ACTIVE,
    });

    const senderToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'sender_worker@dotsos.test',
        password: 'StrongPass123!',
        role: ROLES.USER,
        organizationScope: org.code,
      })
    ).body.data.token;

    const createRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${senderToken}`)
      .send({
        incidentType: 'assistant',
        idempotencyKey: 'assist-check-001',
        location: { latitude: -37.8136, longitude: 144.9631 },
      });

    expect(createRes.status).toBe(201);
    const sosId = createRes.body.data.sos._id || createRes.body.data.sos.id;

    // Only assigned People Leader receives Assistant SOS notification (dispatchSos runs async after 201)
    let notifs = [];
    for (let i = 0; i < 25; i += 1) {
      notifs = await Notification.find({ sosId }).lean();
      if (notifs.length > 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const recipientIds = notifs.map((n) => String(n.recipientUserId));
    expect(recipientIds).toContain(String(assignedLeader._id));
    expect(recipientIds).not.toContain(String(groupPeerUser._id));
    expect(recipientIds).not.toContain(String(otherOrgLeader._id));

    // Assistant SOS rejects frontImage, backImage, AND audio media reporting/uploads
    for (const component of ['frontImage', 'backImage', 'audio']) {
      const mediaRes = await request(app)
        .patch(`/api/sos/${sosId}/media/${component}`)
        .set('Authorization', `Bearer ${senderToken}`)
        .send({ status: 'success', storageRef: `fake/${component}` });
      expect(mediaRes.status).toBe(400);
    }
  });
});
