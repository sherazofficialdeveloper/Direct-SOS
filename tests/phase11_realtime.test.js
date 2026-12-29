const http = require('http');
const WebSocket = require('ws');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const PasswordResetToken = require('../src/modules/auth/passwordResetToken.model');
const Device = require('../src/modules/devices/device.model');
const authService = require('../src/modules/auth/auth.service');
const wsHub = require('../src/services/realtime/wsHub');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');
const crypto = require('crypto');

function connectAuthenticatedSocket(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.once('open', () => {
    ws.send(JSON.stringify({ type: 'authenticate', token }));
  });
  return ws;
}

function waitForSocketClose(ws) {
  return new Promise((resolve) => ws.once('close', (code) => resolve(code)));
}

describe('Phase 11: Real-Time WebSocket Architecture', () => {
  let mongoServer;
  let server;
  let port;
  let colA;
  let colB;
  let tokenA;
  let tokenB;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    server = http.createServer(app);
    wsHub.attachWebSocketServer(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  afterAll(async () => {
    wsHub.closeWebSocketServer();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    await Collection.deleteMany({});

    colA = await Collection.create({ name: 'WS Group A', type: COLLECTION_TYPES.EMPLOYEES, emergencyCallNumber: '+61400000070' });
    colB = await Collection.create({ name: 'WS Group B', type: COLLECTION_TYPES.EMPLOYEES, emergencyCallNumber: '+61400000071' });

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);
    await User.create({ username: 'wsa', email: 'wsa@example.com', mobileNumber: '+61400000072', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: colA._id });
    await User.create({ username: 'wsb', email: 'wsb@example.com', mobileNumber: '+61400000073', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: colB._id });

    tokenA = (await request(app).post('/api/auth/login').send({ identifier: 'wsa@example.com', password: 'StrongPass123!', role: ROLES.USER })).body.data.token;
    tokenB = (await request(app).post('/api/auth/login').send({ identifier: 'wsb@example.com', password: 'StrongPass123!', role: ROLES.USER })).body.data.token;
  });

  test('rejects URL and missing-message authentication and isolates group broadcasts', async () => {
    const queryTokenSocket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(tokenA)}`);
    expect(await waitForSocketClose(queryTokenSocket)).toBe(4001);

    const unauthClose = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.once('open', () => ws.send('{}'));
      ws.on('close', (code) => resolve(code));
    });
    expect(unauthClose).toBe(4001);

    const messagesA = [];
    const messagesB = [];
    const wsA = connectAuthenticatedSocket(port, tokenA);
    const wsB = connectAuthenticatedSocket(port, tokenB);

    await Promise.all([
      new Promise((resolve) => wsA.on('message', (raw) => {
        messagesA.push(JSON.parse(raw.toString()));
        resolve();
      })),
      new Promise((resolve) => wsB.on('message', (raw) => {
        messagesB.push(JSON.parse(raw.toString()));
        resolve();
      })),
    ]);

    expect(messagesA[0].eventType).toBe('connected');
    expect(messagesB[0].eventType).toBe('connected');

    const sent1 = wsHub.broadcastEvent({
      eventType: 'primary_sos_created',
      eventId: 'evt-unique-1',
      collectionId: String(colA._id),
      payload: { sosId: '123' },
    });
    const sentDup = wsHub.broadcastEvent({
      eventType: 'primary_sos_created',
      eventId: 'evt-unique-1',
      collectionId: String(colA._id),
      payload: { sosId: '123' },
    });

    await new Promise((r) => setTimeout(r, 100));
    expect(sent1).toBe(1);
    expect(sentDup).toBe(0);
    expect(messagesA.some((m) => m.eventType === 'primary_sos_created')).toBe(true);
    expect(messagesB.some((m) => m.eventType === 'primary_sos_created')).toBe(false);

    wsA.close();
    wsB.close();
  });

  test('password reset closes existing sockets and rejects reconnect with a revoked token', async () => {
    const ws = connectAuthenticatedSocket(port, tokenA);
    await new Promise((resolve) => ws.once('message', resolve));
    const closePromise = waitForSocketClose(ws);

    await PasswordResetToken.create({
      userId: (await User.findOne({ username: 'wsa' }))._id,
      email: 'wsa@example.com',
      tokenHash: crypto.createHash('sha256').update('wsa@example.com:654321').digest('hex'),
      attempts: 0,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });
    await authService.resetPassword({
      email: 'wsa@example.com',
      otp: '654321',
      newPassword: 'NewStrongPass123!',
    });

    expect(await closePromise).toBe(4003);
    const staleReconnect = connectAuthenticatedSocket(port, tokenA);
    expect(await waitForSocketClose(staleReconnect)).toBe(4003);
  });

  test('device session revocation rejects stale reconnects and closes active sockets', async () => {
    const user = await User.findOne({ username: 'wsa' });
    const revokedDeviceId = 'ws-device-revoked';
    await Device.create({
      deviceId: revokedDeviceId,
      sessionRevokedBefore: new Date(),
    });
    const staleDeviceToken = generateToken({
      sub: String(user._id),
      tokenVersion: user.tokenVersion,
      deviceId: revokedDeviceId,
      deviceIssuedAtMs: Date.now() - 60000,
    });

    const staleSocket = connectAuthenticatedSocket(port, staleDeviceToken);
    expect(await waitForSocketClose(staleSocket)).toBe(4003);

    const activeDeviceId = 'ws-device-active';
    await Device.create({ deviceId: activeDeviceId });
    const activeDeviceToken = generateToken({
      sub: String(user._id),
      tokenVersion: user.tokenVersion,
      deviceId: activeDeviceId,
      deviceIssuedAtMs: Date.now(),
    });
    const activeSocket = connectAuthenticatedSocket(port, activeDeviceToken);
    await new Promise((resolve) => activeSocket.once('message', resolve));
    const closePromise = waitForSocketClose(activeSocket);

    expect(wsHub.disconnectDeviceClients(activeDeviceId)).toBe(1);
    expect(await closePromise).toBe(4003);
  });
});

