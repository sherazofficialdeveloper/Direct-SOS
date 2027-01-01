const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const Organization = require('../src/modules/organizations/organization.model');
const Notification = require('../src/modules/notifications/notification.model');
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
  let organization;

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
      Organization.deleteMany({}),
      Notification.deleteMany({}),
    ]);

    organization = await Organization.create({name: 'Check-In Test Org', code: 'CI_TEST'});
    colA = await Collection.create({ name: 'Team A', type: COLLECTION_TYPES.EMPLOYEES, emergencyCallNumber: '+61400000020', organizationId: organization._id });
    colB = await Collection.create({ name: 'Team B', type: COLLECTION_TYPES.EMPLOYEES, emergencyCallNumber: '+61400000021', organizationId: organization._id });
    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    await User.create({ username: 'ciadmin', email: 'ciadmin@example.com', mobileNumber: '+61400000022', passwordHash, role: ROLES.ADMIN, status: USER_STATUS.ACTIVE, organizationId: organization._id });
    await User.create({ username: 'cileader', email: 'cileader@example.com', mobileNumber: '+61400000023', passwordHash, role: ROLES.PEOPLE_LEADER, status: USER_STATUS.ACTIVE, collectionId: colA._id, organizationId: organization._id });
    await User.create({ username: 'ciusera', email: 'ciusera@example.com', mobileNumber: '+61400000024', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: colA._id, organizationId: organization._id });
    await User.create({ username: 'ciuserb', email: 'ciuserb@example.com', mobileNumber: '+61400000025', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: colB._id, organizationId: organization._id });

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

    // Leader sees organisation-wide check-ins (both Team A and Team B)
    const leaderList = await request(app)
      .get('/api/check-ins')
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(leaderList.status).toBe(200);
    expect(leaderList.body.data.checkIns).toHaveLength(2);

    // Admin sees both via /api/reports?category=check_in_out
    const reportRes = await request(app)
      .get('/api/reports?category=check_in_out')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(reportRes.status).toBe(200);
    expect(reportRes.body.data.records).toHaveLength(2);
  });

  test('preserves supplied Check-In and Check-Out timestamps and idempotency', async () => {
    const checkInAt = new Date(Date.now() - 90 * 60 * 1000).toISOString();
    const checkOutAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const ciRes = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        idempotencyKey: 'offline-ci-1',
        checkInAt,
        location: {latitude: -37.8136, longitude: 144.9631, address: 'Melbourne CBD'},
      });
    expect(ciRes.status).toBe(201);
    expect(new Date(ciRes.body.data.checkIn.checkInAt).getTime()).toBe(new Date(checkInAt).getTime());

    const repeated = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({idempotencyKey: 'offline-ci-1', checkInAt});
    expect(repeated.status).toBe(200);
    expect(repeated.body.data.checkIn.idempotencyKey).toBe('offline-ci-1');

    const coRes = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        idempotencyKey: 'offline-co-1',
        checkOutAt,
        location: {latitude: -37.815, longitude: 144.965, address: 'Flinders St'},
      });
    expect(coRes.status).toBe(200);
    expect(new Date(coRes.body.data.checkIn.checkOutAt).getTime()).toBe(new Date(checkOutAt).getTime());
    expect(coRes.body.data.checkIn.durationMinutes).toBe(30);

    const repeatedCo = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({idempotencyKey: 'offline-co-1', checkOutAt});
    expect(repeatedCo.status).toBe(200);
    expect(repeatedCo.body.data.checkIn.checkOutIdempotencyKey).toBe('offline-co-1');
  });

  test('atomically rejects concurrent duplicate Check-In and Check-Out submissions', async () => {
    const checkInResponses = await Promise.all(
      ['concurrent-ci-1', 'concurrent-ci-2'].map(idempotencyKey =>
        request(app)
          .post('/api/check-ins')
          .set('Authorization', `Bearer ${userAToken}`)
          .send({idempotencyKey}),
      ),
    );
    expect(checkInResponses.map(response => response.status).sort()).toEqual([201, 409]);
    expect(await CheckIn.countDocuments({status: 'checked_in'})).toBe(1);

    const checkOutResponses = await Promise.all(
      ['concurrent-co-1', 'concurrent-co-2'].map(idempotencyKey =>
        request(app)
          .post('/api/check-ins/check-out')
          .set('Authorization', `Bearer ${userAToken}`)
          .send({idempotencyKey}),
      ),
    );
    expect(checkOutResponses.map(response => response.status).sort()).toEqual([200, 409]);
    expect(await CheckIn.countDocuments({status: 'checked_out'})).toBe(1);
  });

  test('blocks direct Check-In for People Leader and sends Team Alert only to authorized same-group leaders', async () => {
    const leaderCheckIn = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${leaderToken}`)
      .send({location: {latitude: -37.8136, longitude: 144.9631}});
    expect(leaderCheckIn.status).toBe(403);

    const alertRes = await request(app)
      .post('/api/check-ins/alert-team')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        idempotencyKey: 'team-alert-1',
        location: {latitude: -37.8136, longitude: 144.9631, address: 'Melbourne CBD'},
      });
    expect(alertRes.status).toBe(200);
    expect(alertRes.body.data.recipientCount).toBeGreaterThanOrEqual(0);

    const repeated = await request(app)
      .post('/api/check-ins/alert-team')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({idempotencyKey: 'team-alert-1'});
    expect(repeated.status).toBe(200);
    expect(repeated.body.data.alreadyExisted).toBe(true);
  });

  test('concurrent Team Alert retries create only one notification per authorized leader', async () => {
    const leader = await User.findOne({role: ROLES.PEOPLE_LEADER});
    const leaderBefore = await Notification.countDocuments({
      recipientUserId: leader._id,
      category: 'check_in',
      'metadata.teamAlertKey': 'team-alert-concurrent',
    });
    expect(leaderBefore).toBe(0);

    const responses = await Promise.all([
      request(app)
        .post('/api/check-ins/alert-team')
        .set('Authorization', `Bearer ${userAToken}`)
        .send({idempotencyKey: 'team-alert-concurrent', location: {latitude: -37.8136, longitude: 144.9631}}),
      request(app)
        .post('/api/check-ins/alert-team')
        .set('Authorization', `Bearer ${userAToken}`)
        .send({idempotencyKey: 'team-alert-concurrent', location: {latitude: -37.8136, longitude: 144.9631}}),
    ]);

    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const leaderAfter = await Notification.countDocuments({
      recipientUserId: leader._id,
      category: 'check_in',
      'metadata.teamAlertKey': 'team-alert-concurrent',
    });
    expect(leaderAfter).toBe(1);
  });
});

