const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Notification = require('../src/modules/notifications/notification.model');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase 9: Notification Tracking & Acknowledgement', () => {
  let mongoServer;
  let userA;
  let tokenA;
  let tokenB;
  let note;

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
      Notification.deleteMany({}),
    ]);
    const col = await Collection.create({ name: 'Track Team', type: COLLECTION_TYPES.EMPLOYEES, emergencyCallNumber: '+61400000060' });
    const passwordHash = await bcrypt.hash('StrongPass123!', 10);
    userA = await User.create({ username: 'tracka', email: 'tracka@example.com', mobileNumber: '+61400000061', passwordHash, role: ROLES.PEOPLE_LEADER, status: USER_STATUS.ACTIVE, collectionId: col._id });
    await User.create({ username: 'trackb', email: 'trackb@example.com', mobileNumber: '+61400000062', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: col._id });

    tokenA = (await request(app).post('/api/auth/login').send({ identifier: 'tracka@example.com', password: 'StrongPass123!', role: ROLES.PEOPLE_LEADER })).body.data.token;
    tokenB = (await request(app).post('/api/auth/login').send({ identifier: 'trackb@example.com', password: 'StrongPass123!', role: ROLES.USER })).body.data.token;

    note = await Notification.create({
      sosId: new mongoose.Types.ObjectId(),
      recipientUserId: userA._id,
      category: 'sos',
      title: 'SOS Alert',
      body: 'Emergency triggered',
      deliveryStatus: 'sent',
    });
  });

  test('tracks sent -> delivered -> read -> acknowledged lifecycle and blocks unauthorized actors', async () => {
    // Another user cannot mark delivered/read/acknowledge
    const forbidden = await request(app)
      .patch(`/api/notifications/${note._id}/acknowledge`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(forbidden.status).toBe(403);

    const deliveredRes = await request(app)
      .patch(`/api/notifications/${note._id}/delivered`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(deliveredRes.status).toBe(200);
    expect(deliveredRes.body.data.notification.deliveryStatus).toBe('delivered');
    expect(deliveredRes.body.data.notification.deliveredAt).toBeTruthy();

    const readRes = await request(app)
      .patch(`/api/notifications/${note._id}/read`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(readRes.status).toBe(200);
    expect(readRes.body.data.notification.deliveryStatus).toBe('read');
    expect(readRes.body.data.notification.readAt).toBeTruthy();

    const ackRes = await request(app)
      .patch(`/api/notifications/${note._id}/acknowledge`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.data.notification.deliveryStatus).toBe('acknowledged');
    expect(ackRes.body.data.notification.acknowledgedAt).toBeTruthy();
    expect(ackRes.body.data.notification.metadata.acknowledgedRole).toBe(ROLES.PEOPLE_LEADER);

    // Re-reading after acknowledgement preserves 'acknowledged' status
    const reread = await request(app)
      .patch(`/api/notifications/${note._id}/read`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(reread.body.data.notification.deliveryStatus).toBe('acknowledged');
  });

  test('returns recipient-specific unread count and only one card is marked read', async () => {
    await Notification.create({
      recipientUserId: userA._id,
      category: 'yellow_code',
      title: 'Yellow Code',
      body: 'Hazard reported',
      deliveryStatus: 'sent',
    });

    const initial = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(initial.status).toBe(200);
    expect(initial.body.data.meta.unreadCount).toBe(2);

    const firstRead = await request(app)
      .patch(`/api/notifications/${note._id}/read`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(firstRead.status).toBe(200);
    const repeatedRead = await request(app)
      .patch(`/api/notifications/${note._id}/read`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(repeatedRead.status).toBe(200);

    const after = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(after.body.data.meta.unreadCount).toBe(1);

    const accountB = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(accountB.body.data.meta.unreadCount).toBe(0);
  });
});

