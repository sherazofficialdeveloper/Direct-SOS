const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Sos = require('../src/modules/sos/sos.model');
const Notification = require('../src/modules/notifications/notification.model');
const notificationService = require('../src/modules/notifications/notification.service');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS, SOS_TYPES } = require('../src/constants/sosConstants');

describe('Phase 6 & 7: Primary SOS vs Assistant SOS Scopes', () => {
  let mongoServer;
  let groupA;
  let leaderA;
  let userA1;
  let userA2;
  let userA1Token;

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
      Sos.deleteMany({}),
      Notification.deleteMany({}),
    ]);

    groupA = await Collection.create({
      name: 'Field Team A',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400000040',
    });

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);
    leaderA = await User.create({
      username: 'scopeleader',
      email: 'scopeleader@example.com',
      mobileNumber: '+61400000041',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      collectionId: groupA._id,
    });
    userA1 = await User.create({
      username: 'scopeuser1',
      email: 'scopeuser1@example.com',
      mobileNumber: '+61400000042',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      collectionId: groupA._id,
    });
    userA2 = await User.create({
      username: 'scopeuser2',
      email: 'scopeuser2@example.com',
      mobileNumber: '+61400000043',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      collectionId: groupA._id,
    });

    userA1Token = (await request(app).post('/api/auth/login').send({
      identifier: 'scopeuser1@example.com', password: 'StrongPass123!', role: ROLES.USER,
    })).body.data.token;
  });

  test('Primary SOS includes group users and People Leaders; Assistant SOS includes People Leaders ONLY', async () => {
    const primarySos = await Sos.create({
      userId: userA1._id,
      collectionId: groupA._id,
      incidentType: SOS_TYPES.PRIMARY,
      emergencyMessage: 'Primary',
      emergencyToken: 'tok-p-1',
    });
    const primaryRecipients = await notificationService.getRecipientsForSos(primarySos);
    const primaryIds = primaryRecipients.map((u) => String(u._id));
    expect(primaryIds).toContain(String(leaderA._id));
    expect(primaryIds).not.toContain(String(userA2._id));
    expect(primaryIds).not.toContain(String(userA1._id));

    const assistantSos = await Sos.create({
      userId: userA1._id,
      collectionId: groupA._id,
      incidentType: SOS_TYPES.ASSISTANT,
      emergencyMessage: 'Assistant',
      emergencyToken: 'tok-a-1',
    });
    const assistantRecipients = await notificationService.getRecipientsForSos(assistantSos);
    const assistantIds = assistantRecipients.map((u) => String(u._id));
    expect(assistantIds).toEqual([String(leaderA._id)]);
    expect(assistantIds).not.toContain(String(userA2._id));
  });

  test('Assistant SOS rejects camera image capture/upload', async () => {
    const createRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ incidentType: 'assistant', idempotencyKey: 'assist-no-img-1' });
    expect(createRes.status).toBe(201);
    const sosId = createRes.body.data.sos.id;

    const frontRes = await request(app)
      .patch(`/api/sos/${sosId}/media/frontImage`)
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ status: 'success', storageRef: 'fake.jpg' });
    expect(frontRes.status).toBe(400);

    const backRes = await request(app)
      .patch(`/api/sos/${sosId}/media/backImage`)
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ status: 'success', storageRef: 'fake2.jpg' });
    expect(backRes.status).toBe(400);
  });
});

