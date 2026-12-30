const request = require('supertest');
const mongoose = require('mongoose');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Sos = require('../src/modules/sos/sos.model');
const LiveLocationUpdate = require('../src/modules/sos/liveLocationUpdate.model');
const YellowCode = require('../src/modules/yellowcode/yellowCode.model');
const YellowCodeGeofenceEvent = require('../src/modules/yellowcode/yellowCodeGeofenceEvent.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const Notification = require('../src/modules/notifications/notification.model');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');

describe('GPS Privacy & Data Minimization Enforcement', () => {
  let org;
  let group;
  let user;
  let userToken;

  beforeAll(async () => {
    await connect();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  beforeEach(async () => {
    await clearDatabase();
    org = await Organization.create({
      name: 'Privacy Org',
      code: 'PRIV',
      status: 'active',
      features: {
        locationTracking: { enabled: true },
        yellowCode: { enabled: true },
        checkInOut: { enabled: true },
      },
    });
    group = await Collection.create({
      name: 'Field Team',
      type: 'employees',
      emergencyCallNumber: '000',
      organizationId: org._id,
      status: 'active',
    });
    user = new User({
      username: 'privacy.user',
      fullName: 'Privacy User',
      email: 'privacy.user@example.com',
      mobileNumber: '+61400555111',
      role: ROLES.USER,
      organizationId: org._id,
      collectionId: group._id,
      groupMemberships: [{ collectionId: group._id }],
      status: 'active',
    });
    await user.setPassword('Password123!');
    await user.save();
    userToken = generateToken({
      sub: user._id.toString(),
      role: user.role,
      organizationId: org._id.toString(),
    });
  });

  test('Yellow Code proximity checks and geofence events never persist ordinary user GPS coordinates in MongoDB', async () => {
    const hazard = await YellowCode.create({
      organizationId: org._id,
      collectionId: group._id,
      createdBy: user._id,
      riskLevel: 'High',
      latitude: -37.8136,
      longitude: 144.9631,
      address: '100 Collins St',
      notes: 'Wet floor',
      status: 'active',
    });

    // Simulate repeated ordinary user GPS proximity checks near the hazard
    const proxRes = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ latitude: -37.81361, longitude: 144.96311, accuracy: 10, capturedAt: new Date().toISOString() });

    expect(proxRes.status).toBe(200);
    expect(proxRes.body.data.triggeredAlerts).toHaveLength(1);

    // Record native geofence enter event
    const geoRes = await request(app)
      .post('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        yellowCodeId: hazard._id.toString(),
        eventType: 'exit',
        source: 'android_geofence',
      });
    expect(geoRes.status).toBe(201);

    // Continuous GPS history collection must remain completely empty
    expect(await LiveLocationUpdate.countDocuments({})).toBe(0);

    // Geofence event and tracks must contain NO user latitude/longitude
    const events = await YellowCodeGeofenceEvent.find({}).lean();
    expect(events).toHaveLength(2);
    for (const ev of events) {
      expect(ev.latitude).toBeUndefined();
      expect(ev.longitude).toBeUndefined();
    }

    const updatedHazard = await YellowCode.findById(hazard._id).lean();
    expect(updatedHazard.geofenceTracks[0].latitude).toBeUndefined();
    expect(updatedHazard.geofenceTracks[0].longitude).toBeUndefined();

    const notifs = await Notification.find({ recipientUserId: user._id }).lean();
    expect(notifs).toHaveLength(1);
    expect(notifs[0].metadata?.userLatitude).toBeUndefined();
    expect(notifs[0].metadata?.userLongitude).toBeUndefined();
  });

  test('Live location pings are rejected when SOS live location is inactive or past the 5-minute limit', async () => {
    const sos = await Sos.create({
      userId: user._id,
      organizationId: org._id,
      collectionId: group._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Test SOS',
      emergencyToken: 'test-token-gps-privacy',
    });

    // Ping while liveLocation is inactive must be rejected and must not write LiveLocationUpdate
    const inactiveRes = await request(app)
      .post(`/api/sos/${sos._id}/live-location/ping`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ latitude: -37.81, longitude: 144.96, capturedAt: new Date().toISOString() });

    expect(inactiveRes.status).toBe(409);
    expect(await LiveLocationUpdate.countDocuments({ sosId: sos._id })).toBe(0);

    // Simulate expired 5-minute live location session
    await Sos.updateOne(
      { _id: sos._id },
      {
        $set: {
          'liveLocation.status': 'active',
          'liveLocation.startedAt': new Date(Date.now() - 6 * 60 * 1000),
          'liveLocation.expiresAt': new Date(Date.now() - 60 * 1000),
        },
      }
    );

    const expiredRes = await request(app)
      .post(`/api/sos/${sos._id}/live-location/ping`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ latitude: -37.81, longitude: 144.96, capturedAt: new Date().toISOString() });

    expect(expiredRes.status).toBe(409);
    expect(await LiveLocationUpdate.countDocuments({ sosId: sos._id })).toBe(0);
  });

  test('Check-In and Check-Out record only event snapshots without creating continuous location history', async () => {
    const checkInRes = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        location: { latitude: -37.8123, longitude: 144.9631, address: '18 Lonsdale St' },
      });
    expect(checkInRes.status).toBe(201);

    const checkOutRes = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        location: { latitude: -37.8124, longitude: 144.9632, address: '18 Lonsdale St' },
      });
    expect(checkOutRes.status).toBe(200);

    expect(await CheckIn.countDocuments({ userId: user._id })).toBe(1);
    expect(await LiveLocationUpdate.countDocuments({})).toBe(0);
  });
});
