const http = require('http');
const WebSocket = require('ws');
const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');
const wsHub = require('../src/services/realtime/wsHub');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const User = require('../src/modules/users/user.model');
const Device = require('../src/modules/devices/device.model');
const Notification = require('../src/modules/notifications/notification.model');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');

describe('Module 5: Exact Device + Account Authorization, Stay, Deactivate & Notifications', () => {
  let orgA;
  let adminUser;
  let adminToken;
  let userA;
  let userB;

  beforeAll(async () => {
    await connect();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  beforeEach(async () => {
    await clearDatabase();
    orgA = await Organization.create({ name: 'Alpha Care', code: 'ALPHA', status: 'active' });
    const enforix = await Organization.create({ name: 'Enforix', code: 'ENFORIX', status: 'active', isReservedAdmin: true });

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

    userA = await User.create({
      fullName: 'User Alpha',
      username: 'usera',
      email: 'usera@alpha.local',
      mobileNumber: '+61400000201',
      passwordHash: 'temp',
      role: ROLES.USER,
      organizationId: orgA._id,
      status: 'active',
    });
    await userA.setPassword('StrongPass123!');
    await userA.save();

    userB = await User.create({
      fullName: 'User Beta',
      username: 'userb',
      email: 'userb@alpha.local',
      mobileNumber: '+61400000202',
      passwordHash: 'temp',
      role: ROLES.USER,
      organizationId: orgA._id,
      status: 'active',
    });
    await userB.setPassword('StrongPass123!');
    await userB.save();
  });

  test('1. Stay suppresses notifications for exact Device+User only; new account on same device generates notification and does not inherit Stay', async () => {
    const dev1 = { deviceId: 'dev-shared-01', model: 'Pixel 8', manufacturer: 'Google', osVersion: 'Android 14', appVersion: '1.2' };

    // First login userA on dev1 -> creates 1 notification
    const loginA1 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'usera@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: dev1 });
    expect(loginA1.status).toBe(200);
    const notifAfterA1 = await Notification.countDocuments({});
    expect(notifAfterA1).toBe(1);

    const deviceDoc = await Device.findOne({ deviceId: 'dev-shared-01' }).lean();
    // Admin marks Stay for userA on dev1
    const stayRes = await request(app)
      .patch(`/api/devices/${deviceDoc._id}/stay`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ userId: userA._id.toString() });
    expect(stayRes.status).toBe(200);

    // Repeated login/logout for userA on dev1 generates NO new notifications
    await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${loginA1.body.data.token}`)
      .send({ deviceId: 'dev-shared-01' });

    const loginA2 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'usera@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: dev1 });
    expect(loginA2.status).toBe(200);
    expect(await Notification.countDocuments({})).toBe(1);

    // Different account userB logs in on SAME dev1 -> generates its own notification and does NOT inherit Stay
    const loginB1 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'userb@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: dev1 });
    expect(loginB1.status).toBe(200);
    expect(await Notification.countDocuments({})).toBe(2);

    // userA logs back in on dev1 -> still Stay-confirmed, no notification for userA!
    const loginA3 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'usera@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: dev1 });
    expect(loginA3.status).toBe(200);
    expect(await Notification.countDocuments({})).toBe(2);
  });

  test('2. Deactivating userA on dev1 blocks ONLY userA on dev1; userB on dev1 and userA on dev2 remain usable; non-admin rejected', async () => {
    const dev1 = { deviceId: 'dev-multi-01', model: 'Itel City 200', osVersion: 'Android 14' };
    const dev2 = { deviceId: 'dev-other-02', model: 'Galaxy S24', osVersion: 'Android 14' };

    const loginA_dev1 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'usera@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: dev1 });
    const loginB_dev1 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'userb@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: dev1 });
    const loginA_dev2 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'usera@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: dev2 });

    expect(loginA_dev1.status).toBe(200);
    expect(loginB_dev1.status).toBe(200);
    expect(loginA_dev2.status).toBe(200);

    const device1Doc = await Device.findOne({ deviceId: 'dev-multi-01' }).lean();

    // Non-admin cannot block device
    const nonAdminBlock = await request(app)
      .patch(`/api/devices/${device1Doc._id}/block`)
      .set('Authorization', `Bearer ${loginA_dev1.body.data.token}`)
      .send({ userId: userA._id.toString() });
    expect(nonAdminBlock.status).toBe(403);

    // Admin deactivates userA on dev1 ONLY
    const blockRes = await request(app)
      .patch(`/api/devices/${device1Doc._id}/block`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ userId: userA._id.toString(), reason: 'Lost access for userA' });
    expect(blockRes.status).toBe(200);

    // userA's existing token on dev1 is rejected
    const meBlocked = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${loginA_dev1.body.data.token}`);
    expect(meBlocked.status).toBe(403);

    // userA's new login on dev1 is rejected
    const retryA_dev1 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'usera@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: dev1 });
    expect(retryA_dev1.status).toBe(403);

    // userB on dev1 STILL works!
    const meB_dev1 = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${loginB_dev1.body.data.token}`);
    expect(meB_dev1.status).toBe(200);

    // userA on dev2 STILL works!
    const meA_dev2 = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${loginA_dev2.body.data.token}`);
    expect(meA_dev2.status).toBe(200);
  });

  test('3. WebSocket disconnect & auth strictly scope to exact Device + User (userA+dev2 and userB+dev1 stay connected)', async () => {
    const devA = { deviceId: 'ws-dev-A', model: 'Pixel 8', osVersion: 'Android 14' };
    const devB = { deviceId: 'ws-dev-B', model: 'Pixel 9', osVersion: 'Android 14' };

    const loginA_devA = await request(app).post('/api/auth/login').send({ identifier: 'usera@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: devA });
    const loginA_devB = await request(app).post('/api/auth/login').send({ identifier: 'usera@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: devB });
    const loginB_devA = await request(app).post('/api/auth/login').send({ identifier: 'userb@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: devA });
    expect(loginA_devA.status).toBe(200);
    expect(loginA_devB.status).toBe(200);
    expect(loginB_devA.status).toBe(200);

    const deviceADoc = await Device.findOne({ deviceId: 'ws-dev-A' }).lean();
    // Stay-confirm userB on devA -> future logins for userB on devA do not create notifications
    const stayBRes = await request(app)
      .patch(`/api/devices/${deviceADoc._id}/stay`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ userId: userB._id.toString() });
    expect(stayBRes.status).toBe(200);
    const notifCountAfterStay = await Notification.countDocuments({});

    const server = http.createServer(app);
    wsHub.closeWebSocketServer();
    wsHub.attachWebSocketServer(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const connectWs = (token) =>
      new Promise((resolve, reject) => {
        const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        client.once('open', () => {
          client.send(JSON.stringify({ type: 'authenticate', token }));
        });
        client.once('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.eventType === 'connected') resolve(client);
          else reject(new Error(`Unexpected WS message: ${raw}`));
        });
        client.once('close', (code) => reject(new Error(`WS closed early with ${code}`)));
        client.once('error', reject);
      });

    const wsA_devA = await connectWs(loginA_devA.body.data.token);
    const wsA_devB = await connectWs(loginA_devB.body.data.token);
    const wsB_devA = await connectWs(loginB_devA.body.data.token);

    const closedA_devA = new Promise((resolve) => {
      wsA_devA.once('close', (code) => resolve(code));
    });

    try {
      // Deactivate ONLY userA on devA
      const blockRes = await request(app)
        .patch(`/api/devices/${deviceADoc._id}/block`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: userA._id.toString(), reason: 'Exact WS scope check' });
      expect(blockRes.status).toBe(200);

      // Selected (devA, userA) WS must close with 4003
      expect(await closedA_devA).toBe(4003);

      // Give event loop a tick and verify (devB, userA) and (devA, userB) remain OPEN
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(wsA_devB.readyState).toBe(WebSocket.OPEN);
      expect(wsB_devA.readyState).toBe(WebSocket.OPEN);

      // Reconnecting WS with (devA, userA) token must be rejected
      await expect(connectWs(loginA_devA.body.data.token)).rejects.toThrow(/4003/);

      // userB logging in again on devA stays suppressed (no new notification; blockRes above created the 1 deactivation notification)
      const notifCountBeforeRelogin = await Notification.countDocuments({});
      const reloginB = await request(app)
        .post('/api/auth/login')
        .send({ identifier: 'userb@alpha.local', password: 'StrongPass123!', selectedRole: 'user', organizationCode: 'ALPHA', device: devA });
      expect(reloginB.status).toBe(200);
      expect(await Notification.countDocuments({})).toBe(notifCountBeforeRelogin);
    } finally {
      wsA_devA.terminate();
      wsA_devB.terminate();
      wsB_devA.terminate();
      wsHub.closeWebSocketServer();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

