const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const YellowCode = require('../src/modules/yellowcode/yellowCode.model');
const YellowCodeGeofenceEvent = require('../src/modules/yellowcode/yellowCodeGeofenceEvent.model');
const Notification = require('../src/modules/notifications/notification.model');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase 8: Yellow Code & 50-Metre Geofencing', () => {
  let mongoServer;
  let groupA;
  let groupB;
  let userAToken;
  let userA2Token;
  let userBToken;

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
      YellowCode.deleteMany({}),
      YellowCodeGeofenceEvent.deleteMany({}),
      Notification.deleteMany({}),
    ]);

    groupA = await Collection.create({ name: 'Geo Group A', type: COLLECTION_TYPES.EMPLOYEES, emergencyCallNumber: '+61400000050' });
    groupB = await Collection.create({ name: 'Geo Group B', type: COLLECTION_TYPES.EMPLOYEES, emergencyCallNumber: '+61400000051' });

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);
    await User.create({ username: 'geousera1', email: 'geousera1@example.com', mobileNumber: '+61400000052', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: groupA._id });
    await User.create({ username: 'geousera2', email: 'geousera2@example.com', mobileNumber: '+61400000053', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: groupA._id });
    await User.create({ username: 'geouserb', email: 'geouserb@example.com', mobileNumber: '+61400000054', passwordHash, role: ROLES.USER, status: USER_STATUS.ACTIVE, collectionId: groupB._id });

    userAToken = (await request(app).post('/api/auth/login').send({ identifier: 'geousera1@example.com', password: 'StrongPass123!', role: ROLES.USER })).body.data.token;
    userA2Token = (await request(app).post('/api/auth/login').send({ identifier: 'geousera2@example.com', password: 'StrongPass123!', role: ROLES.USER })).body.data.token;
    userBToken = (await request(app).post('/api/auth/login').send({ identifier: 'geouserb@example.com', password: 'StrongPass123!', role: ROLES.USER })).body.data.token;
  });

  test('preserves user riskLevel, triggers 50m geofence entry/re-entry without duplicates, and isolates groups', async () => {
    const createRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        latitude: -37.8136,
        longitude: 144.9631,
        address: 'Melbourne Central',
        riskLevel: 'High',
        notes: 'Aggressive individual near entrance',
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.yellowCode.riskLevel).toBe('High');

    // User B (different group) within 10m does NOT receive alert
    const outsideGroupRes = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userBToken}`)
      .send({ latitude: -37.81365, longitude: 144.9631, accuracy: 10, capturedAt: new Date().toISOString() });
    expect(outsideGroupRes.status).toBe(200);
    expect(outsideGroupRes.body.data.triggeredAlerts).toHaveLength(0);

    // User A2 outside 200m (~333m away) -> 0 alerts
    const farRes = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({ latitude: -37.8166, longitude: 144.9631, accuracy: 10, capturedAt: new Date().toISOString() });
    expect(farRes.body.data.triggeredAlerts).toHaveLength(0);

    // User A2 enters within ~22m -> 1 alert
    const enterRes = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({ latitude: -37.8138, longitude: 144.9631, accuracy: 10, capturedAt: new Date().toISOString() });
    expect(enterRes.body.data.triggeredAlerts).toHaveLength(1);
    expect(enterRes.body.data.triggeredAlerts[0].riskLevel).toBe('High');

    // User A2 still inside 50m -> NO duplicate alert
    const stayRes = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({ latitude: -37.8137, longitude: 144.9631, accuracy: 10, capturedAt: new Date().toISOString() });
    expect(stayRes.body.data.triggeredAlerts).toHaveLength(0);

    // User A2 exits (>200m) then re-enters (<200m) -> triggers fresh alert
    await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({ latitude: -37.8166, longitude: 144.9631, accuracy: 10, capturedAt: new Date().toISOString() });
    const reenterRes = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({ latitude: -37.81375, longitude: 144.9631, accuracy: 10, capturedAt: new Date().toISOString() });
    expect(reenterRes.body.data.triggeredAlerts).toHaveLength(1);
  });

  test('privacy-first active-geofences and geofence-events never store user raw coordinates and suppress duplicates', async () => {
    const createRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        latitude: -37.8136,
        longitude: 144.9631,
        address: 'Flinders St Station',
        riskLevel: 'Medium',
        notes: 'Caution near steps',
      });
    const codeId = createRes.body.data.yellowCode.id;

    // Authorized member gets the active geofence; other-group member does not
    const listA = await request(app)
      .get('/api/yellow-codes/active-geofences')
      .set('Authorization', `Bearer ${userA2Token}`);
    expect(listA.status).toBe(200);
    expect(listA.body.data.geofences).toHaveLength(1);
    expect(listA.body.data.geofences[0].radiusMeters).toBe(200);

    const listB = await request(app)
      .get('/api/yellow-codes/active-geofences')
      .set('Authorization', `Bearer ${userBToken}`);
    expect(listB.status).toBe(200);
    expect(listB.body.data.geofences).toHaveLength(0);

    // Other-group user cannot post geofence event
    const forbiddenEv = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userBToken}`)
      .send({ yellowCodeId: codeId, eventType: 'enter' });
    expect(forbiddenEv.status).toBe(403);

    // Authorized member posts enter event (even if extra lat/lng are passed, they are never stored)
    const enterEv = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({
        yellowCodeId: codeId,
        eventType: 'enter',
        latitude: -37.8137,
        longitude: 144.9631,
        source: 'android_geofence',
      });
    expect(enterEv.status).toBe(201);
    expect(enterEv.body.data.recorded).toBe(true);
    expect(enterEv.body.data.event.latitude).toBeUndefined();
    expect(enterEv.body.data.event.longitude).toBeUndefined();

    const storedDoc = await YellowCodeGeofenceEvent.findById(enterEv.body.data.event.id).lean();
    expect(storedDoc.latitude).toBeUndefined();
    expect(storedDoc.longitude).toBeUndefined();

    // Duplicate enter while inside is suppressed
    const dupEv = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({ yellowCodeId: codeId, eventType: 'enter' });
    expect(dupEv.status).toBe(200);
    expect(dupEv.body.data.duplicate).toBe(true);

    // Exit then re-entry succeeds
    const exitEv = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({ yellowCodeId: codeId, eventType: 'exit' });
    expect(exitEv.status).toBe(201);

    const reenterEv = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({ yellowCodeId: codeId, eventType: 'enter' });
    expect(reenterEv.status).toBe(201);
    expect(reenterEv.body.data.recorded).toBe(true);
  });

  test('suppresses an EXIT event without a prior ENTER state', async () => {
    const createRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        latitude: -37.8136,
        longitude: 144.9631,
        address: 'Test hazard',
        riskLevel: 'Low',
        notes: 'Exit dedupe fixture',
      });
    const codeId = createRes.body.data.yellowCode.id;

    const exitEv = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({yellowCodeId: codeId, eventType: 'exit'});

    expect(exitEv.status).toBe(200);
    expect(exitEv.body.data.recorded).toBe(false);
    expect(exitEv.body.data.duplicate).toBe(true);
  });

  test('silently records the creator already inside, then alerts on a later re-entry', async () => {
    const createRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        latitude: -37.8136,
        longitude: 144.9631,
        creatorLatitude: -37.8136,
        creatorLongitude: 144.9631,
        creatorAccuracy: 5,
        creatorLocationCapturedAt: new Date().toISOString(),
        riskLevel: 'High',
        notes: 'Creator is inside the zone',
      });
    const codeId = createRes.body.data.yellowCode.id;
      const creator = await User.findOne({username: 'geousera1'});

    const creatorGeofences = await request(app)
      .get('/api/yellow-codes/active-geofences')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(creatorGeofences.body.data.geofences[0].creatorInitialInside).toBe(true);

    const silentEnter = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({yellowCodeId: codeId, eventType: 'enter', eventId: 'creator-initial'});
    expect(silentEnter.status).toBe(201);
    expect(silentEnter.body.data.event.notificationStatus).toBe('suppressed_creator_initial');
    expect(await Notification.countDocuments({recipientUserId: creator._id})).toBe(0);

    const exit = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({yellowCodeId: codeId, eventType: 'exit', eventId: 'creator-exit'});
    expect(exit.body.data.recorded).toBe(true);

    const reentry = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({yellowCodeId: codeId, eventType: 'enter', eventId: 'creator-reentry'});
    expect(reentry.body.data.event.notificationStatus).toBe('pending');
    expect(reentry.body.data.notificationId).toBeTruthy();
    expect(await Notification.countDocuments({category: 'yellow_code'})).toBe(1);
  });

  test('creates one recipient notification for an inside-user entry and deduplicates retries', async () => {
    const createRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        latitude: -37.8136,
        longitude: 144.9631,
        riskLevel: 'Medium',
      });
    const codeId = createRes.body.data.yellowCode.id;
    const eventBody = {yellowCodeId: codeId, eventType: 'enter', eventId: 'member-entry-1'};

    const first = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send(eventBody);
    expect(first.status).toBe(201);
    expect(first.body.data.notificationId).toBeTruthy();

    const retry = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send(eventBody);
    expect(retry.status).toBe(200);
    expect(retry.body.data.duplicate).toBe(true);
    expect(await Notification.countDocuments({category: 'yellow_code'})).toBe(1);
  });

  test('initial fresh proximity evaluation alerts an authorized member already inside and rejects stale fixes', async () => {
    const createRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        latitude: -37.8136,
        longitude: 144.9631,
        riskLevel: 'Medium',
      });

    const stale = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({
        latitude: -37.8136,
        longitude: 144.9631,
        accuracy: 5,
        capturedAt: new Date(Date.now() - 31_000).toISOString(),
      });
    expect(stale.body.data.skippedReason).toBe('stale_location');
    const member = await User.findOne({username: 'geousera2'});
    const code = await YellowCode.findById(createRes.body.data.yellowCode.id).lean();
    expect(code.geofenceTracks.some(track => String(track.userId) === String(member._id))).toBe(false);

    const initialInside = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({
        latitude: -37.8136,
        longitude: 144.9631,
        accuracy: 5,
        capturedAt: new Date().toISOString(),
        foreground: true,
      });
    expect(initialInside.body.data.triggeredAlerts).toHaveLength(1);
    expect(await Notification.countDocuments({recipientUserId: member._id, category: 'yellow_code'})).toBe(1);
  });
});

