const http = require('http');
const WebSocket = require('ws');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const wsHub = require('../src/services/realtime/wsHub');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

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

  test('rejects unauthenticated sockets and isolates group broadcasts with deduplication', async () => {
    const unauthClose = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on('close', (code) => resolve(code));
    });
    expect(unauthClose).toBe(4001);

    const messagesA = [];
    const messagesB = [];
    const wsA = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(tokenA)}`);
    const wsB = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(tokenB)}`);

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
});

