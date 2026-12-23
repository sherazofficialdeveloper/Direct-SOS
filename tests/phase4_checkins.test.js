const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase 4: Check-In / Check-Out', () => {
  let mongoServer;
  let colA;
  let colB;
  let userAToken;
  let userBToken;
  let leaderToken;
  let adminToken;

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
      CheckIn.deleteMany({}),
    ]);

    colA = await Collection.create({ name: 'Team A', type: COLLECTION_TYPES.EMPLOYEES, emergencyCallNumber: '+61400000020' });
    colB = await Collection.create({ name: 'Team B', type: COLLECTION_TYPES.EMPLOYEES, emergencyCallNumber: '+61400000021' });
    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    await User.create({ username: 'ciadmin', email: 'ciadmin@example.com', mobileNumber: '+61400000022', passwordHash, role: ROLES.ADMIN, status: USER_STATUS.ACTIVE });
    await User.create({ username: 'cileader', email: 'cileader@example.com', mobileNumber: '+61400000023', passwordHash, role: ROLES.PEOPLE_LEADER, status: USER_STATUS.ACTIVE, collectionId: colA._id });
    await User.create({ username: 'ciusera', email: 'ciusera@example.com', mobileNumber: '+61400000024', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: colA._id });
    await User.create({ username: 'ciuserb', email: 'ciuserb@example.com', mobileNumber: '+61400000025', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: colB._id });

    adminToken = (await request(app).post('/api/auth/login').send({ identifier: 'ciadmin@example.com', password: 'StrongPass123!', role: ROLES.ADMIN })).body.data.token;
    leaderToken = (await request(app).post('/api/auth/login').send({ identifier: 'cileader@example.com', password: 'StrongPass123!', role: ROLES.PEOPLE_LEADER })).body.data.token;
    userAToken = (await request(app).post('/api/auth/login').send({ identifier: 'ciusera@example.com', password: 'StrongPass123!', role: ROLES.USER })).body.data.token;
    userBToken = (await request(app).post('/api/auth/login').send({ identifier: 'ciuserb@example.com', password: 'StrongPass123!', role: ROLES.USER })).body.data.token;
  });

  test('records Check-In & Check-Out with GPS, prevents duplicates, handles unavailable GPS, and scopes access', async () => {
    const ciRes = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        idempotencyKey: 'ci-key-1',
        location: { latitude: -37.8136, longitude: 144.9631, accuracy: 8.5, address: 'Melbourne CBD' },
      });
    expect(ciRes.status).toBe(201);
    expect(ciRes.body.data.checkIn.status).toBe('checked_in');
    expect(ciRes.body.data.checkIn.checkInLocation.mapsUrl).toContain('-37.8136,144.9631');

    // Duplicate active check-in rejected
    const dupRes = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ location: { latitude: -37.8136, longitude: 144.9631 } });
    expect(dupRes.status).toBe(409);

    // Check-Out
    const coRes = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ location: { latitude: -37.815, longitude: 144.965, accuracy: 10, address: 'Flinders St' } });
    expect(coRes.status).toBe(200);
    expect(coRes.body.data.checkIn.status).toBe('checked_out');
    expect(coRes.body.data.checkIn.durationLabel).toMatch(/\d+h \d+m/);

    // Duplicate check-out rejected
    const dupCo = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({});
    expect(dupCo.status).toBe(409);

    // Unavailable GPS does not invent coordinates
    const unavailRes = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${userBToken}`)
      .send({});
    expect(unavailRes.status).toBe(201);
    expect(unavailRes.body.data.checkIn.checkInLocation.status).toBe('unavailable');
    expect(unavailRes.body.data.checkIn.checkInLocation.latitude).toBeNull();

    // Leader only sees Team A (1 record)
    const leaderList = await request(app)
      .get('/api/check-ins')
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(leaderList.status).toBe(200);
    expect(leaderList.body.data.checkIns).toHaveLength(1);

    // Admin sees both via /api/reports?category=check_in_out
    const reportRes = await request(app)
      .get('/api/reports?category=check_in_out')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(reportRes.status).toBe(200);
    expect(reportRes.body.data.records).toHaveLength(2);
  });
});

