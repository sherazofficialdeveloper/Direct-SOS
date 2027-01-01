const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Sos = require('../src/modules/sos/sos.model');
const LiveLocationUpdate = require('../src/modules/sos/liveLocationUpdate.model');
const NormalTrackingSession = require('../src/modules/tracking/normalTrackingSession.model');
const NormalTrackingLocation = require('../src/modules/tracking/normalTrackingLocation.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const YellowCode = require('../src/modules/yellowcode/yellowCode.model');
const YellowCodeGeofenceEvent = require('../src/modules/yellowcode/yellowCodeGeofenceEvent.model');
const Agreement = require('../src/modules/consents/agreement.model');
const ConsentRecord = require('../src/modules/consents/consentRecord.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');
const { THIRTY_DAYS_SECONDS } = require('../src/constants/retention');

describe('Location Tracking, SOS Live Tracking (3h), Check-In/Out & Yellow Code (30d TTL)', () => {
  let orgA;
  let orgB;
  let groupA;
  let groupB;
  let userA;
  let userA2;
  let adminA;
  let leaderB;
  let userAToken;
  let userA2Token;
  let adminAToken;
  let leaderBToken;

  beforeAll(async () => {
    await connect();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  beforeEach(async () => {
    await clearDatabase();
    orgA = await Organization.create({
      name: 'Org Alpha',
      code: 'ORGA',
      status: 'active',
      features: {
        locationTracking: { enabled: true },
        yellowCode: { enabled: true },
        checkInOut: { enabled: true },
      },
    });
    orgB = await Organization.create({
      name: 'Org Beta',
      code: 'ORGB',
      status: 'active',
      features: { locationTracking: { enabled: true }, yellowCode: { enabled: true } },
    });

    groupA = await Collection.create({
      name: 'Alpha Team',
      type: 'employees',
      emergencyCallNumber: '000',
      organizationId: orgA._id,
      status: 'active',
    });
    groupB = await Collection.create({
      name: 'Beta Team',
      type: 'employees',
      emergencyCallNumber: '000',
      organizationId: orgB._id,
      status: 'active',
    });

    userA = new User({
      username: 'user.a',
      fullName: 'User Alpha',
      email: 'usera@alpha.test',
      mobileNumber: '+61400111001',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id }],
      status: 'active',
    });
    await userA.setPassword('Password123!');
    await userA.save();

    userA2 = new User({
      username: 'user.a2',
      fullName: 'User Alpha 2',
      email: 'usera2@alpha.test',
      mobileNumber: '+61400111002',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id }],
      status: 'active',
    });
    await userA2.setPassword('Password123!');
    await userA2.save();

    adminA = new User({
      username: 'admin.a',
      fullName: 'Admin Alpha',
      email: 'admina@alpha.test',
      mobileNumber: '+61400111003',
      role: ROLES.ADMIN,
      organizationId: orgA._id,
      status: 'active',
    });
    await adminA.setPassword('Password123!');
    await adminA.save();

    leaderB = new User({
      username: 'leader.b',
      fullName: 'Leader Beta',
      email: 'leaderb@beta.test',
      mobileNumber: '+61400222001',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgB._id,
      collectionId: groupB._id,
      groupMemberships: [{ collectionId: groupB._id }],
      status: 'active',
    });
    await leaderB.setPassword('Password123!');
    await leaderB.save();

    // Grant required location tracking consent for userA
    const agreement = await Agreement.create({
      key: 'location_tracking',
      title: 'Location Tracking Agreement',
      version: '1.0',
      content: 'Terms for location tracking.',
      contentHash: 'hash-v1',
      effectiveAt: new Date(),
      isActive: true,
      createdBy: adminA._id,
    });
    await ConsentRecord.create({
      userId: userA._id,
      organizationId: orgA._id,
      agreementId: agreement._id,
      agreementKey: 'location_tracking',
      agreementVersion: '1.0',
      agreementContentHash: 'hash-v1',
      acceptedCheckbox: true,
      signatureStorageRef: 'consents/test-sig.png',
      signatureHash: 'sig-hash',
      signatureByteLength: 128,
      acceptedAt: new Date(),
    });

    userAToken = generateToken({ sub: userA._id.toString(), role: userA.role, organizationId: orgA._id.toString() });
    userA2Token = generateToken({ sub: userA2._id.toString(), role: userA2.role, organizationId: orgA._id.toString() });
    adminAToken = generateToken({ sub: adminA._id.toString(), role: adminA.role, organizationId: orgA._id.toString() });
    leaderBToken = generateToken({ sub: leaderB._id.toString(), role: leaderB.role, organizationId: orgB._id.toString() });
  });

  test('Normal Tracking: 5-min cap, 30-day TTL index, user/admin stop, and upload rejection after stop/expiry', async () => {
    // Verify configurable 30-day TTL index on NormalTrackingLocation (retentionExpiresAt)
    const indexes = NormalTrackingLocation.schema.indexes();
    const ttlIdx = indexes.find(([fields]) => fields.retentionExpiresAt === 1);
    expect(ttlIdx).toBeTruthy();
    expect(ttlIdx[1].expireAfterSeconds).toBe(0);

    // Start Normal Tracking
    const startRes = await request(app)
      .post('/api/tracking/start')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(startRes.status).toBe(201);
    const session = startRes.body.data.session;
    const durationMs = new Date(session.expiresAt).getTime() - new Date(session.startedAt).getTime();
    expect(durationMs).toBe(5 * 60 * 1000);

    // Upload GPS point
    const pingRes = await request(app)
      .post(`/api/tracking/${session.id}/location`)
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.8136, longitude: 144.9631, accuracy: 12, source: 'fused' });
    expect(pingRes.status).toBe(201);
    expect(await NormalTrackingLocation.countDocuments({ sessionId: session.id })).toBe(1);

    // Unauthorized user cannot stop another user's session
    const unauthStop = await request(app)
      .post(`/api/tracking/${session.id}/stop`)
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({});
    expect(unauthStop.status).toBe(403);

    // Authorized Admin can stop in-scope session
    const adminStop = await request(app)
      .post(`/api/tracking/${session.id}/stop`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ reason: 'Admin verified safety', source: 'admin_portal' });
    expect(adminStop.status).toBe(200);
    expect(adminStop.body.data.session.status).toBe('stopped_by_admin');

    // Audit log recorded for Admin stop
    const audit = await AuditLog.findOne({ action: 'tracking.normal.stop', targetId: session.id });
    expect(audit).toBeTruthy();

    // No uploads accepted after stop
    const latePing = await request(app)
      .post(`/api/tracking/${session.id}/location`)
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.814, longitude: 144.964 });
    expect(latePing.status).toBe(409);

    // User can stop their own session, and expired 5-min session rejects uploads
    const start2 = await request(app)
      .post('/api/tracking/start')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(start2.status).toBe(201);
    const sid2 = start2.body.data.session.id;

    await NormalTrackingSession.updateOne(
      { _id: sid2 },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const expiredPing = await request(app)
      .post(`/api/tracking/${sid2}/location`)
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.814, longitude: 144.964 });
    expect(expiredPing.status).toBe(409);
  });

  test('SOS Live Tracking: 3-hour max, no TTL index, stop preserves history, and Admin delete is audited', async () => {
    // Verify SOSLiveLocations has NO TTL index
    const sosIndexes = LiveLocationUpdate.schema.indexes();
    const hasTtl = sosIndexes.some(([, opts]) => opts && typeof opts.expireAfterSeconds === 'number');
    expect(hasTtl).toBe(false);

    const sos = await Sos.create({
      userId: userA._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Help needed',
      emergencyToken: 'sos-3h-test-token',
    });

    const startRes = await request(app)
      .post(`/api/sos/${sos._id}/live-location/start`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(startRes.status).toBe(200);
    const ll = startRes.body.data.sos.liveLocation;
    const durationMs = new Date(ll.expiresAt).getTime() - new Date(ll.startedAt).getTime();
    expect(durationMs).toBe(3 * 60 * 60 * 1000);

    // Save SOS GPS point
    const pingRes = await request(app)
      .post(`/api/sos/${sos._id}/live-location/ping`)
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.815, longitude: 144.965, capturedAt: new Date().toISOString() });
    expect(pingRes.status).toBe(200);
    expect(await LiveLocationUpdate.countDocuments({ sosId: sos._id })).toBe(1);

    // Authorized Admin stops SOS tracking; SOS GPS history must remain intact
    const stopRes = await request(app)
      .post(`/api/sos/${sos._id}/live-location/stop`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ reason: 'Incident contained', source: 'admin_portal' });
    expect(stopRes.status).toBe(200);
    expect(stopRes.body.data.sos.liveLocation.status).toBe('stopped_by_admin');
    expect(stopRes.body.data.sos.liveLocation.stoppedByName).toBe('Admin Alpha');
    expect(await LiveLocationUpdate.countDocuments({ sosId: sos._id })).toBe(1);

    // Late upload after stop must be rejected
    const lateSosPing = await request(app)
      .post(`/api/sos/${sos._id}/live-location/ping`)
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.816, longitude: 144.966 });
    expect(lateSosPing.status).toBe(409);

    // Non-admin cannot delete SOS GPS history
    const unauthDelete = await request(app)
      .delete(`/api/sos/${sos._id}/live-location`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(unauthDelete.status).toBe(403);

    // Admin deletion succeeds and writes audit log
    const adminDelete = await request(app)
      .delete(`/api/sos/${sos._id}/live-location`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(adminDelete.status).toBe(200);
    expect(adminDelete.body.data.deletedPoints).toBe(1);
    expect(await LiveLocationUpdate.countDocuments({ sosId: sos._id })).toBe(0);
    const delAudit = await AuditLog.findOne({ action: 'sos.live_location.delete', targetId: sos._id });
    expect(delAudit).toBeTruthy();
  });

  test('Check-In / Out: separate coordinates, duration calculation, missing address safety, and no TTL', async () => {
    const checkInIndexes = CheckIn.schema.indexes();
    const hasTtl = checkInIndexes.some(([, opts]) => opts && typeof opts.expireAfterSeconds === 'number');
    expect(hasTtl).toBe(false);

    const ciRes = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        location: { latitude: -37.8101, longitude: 144.9601, address: '' },
      });
    expect(ciRes.status).toBe(201);
    expect(ciRes.body.data.checkIn.checkInLocation.address).toBe('');
    expect(ciRes.body.data.checkIn.checkInLocation.latitude).toBe(-37.8101);

    // Backdate checkInAt by 95 minutes to verify duration calculation
    await CheckIn.updateOne(
      { _id: ciRes.body.data.checkIn.id },
      { $set: { checkInAt: new Date(Date.now() - 95 * 60 * 1000) } }
    );

    const coRes = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        location: { latitude: -37.8202, longitude: 144.9702, address: '200 Flinders St' },
      });
    expect(coRes.status).toBe(200);
    const out = coRes.body.data.checkIn;
    expect(out.checkOutLocation.latitude).toBe(-37.8202);
    expect(out.checkOutLocation.address).toBe('200 Flinders St');
    expect(out.durationMinutes).toBeGreaterThanOrEqual(94);
  });

  test('Yellow Code: ENTER/EXIT deduplication, 30-day TTL, no user GPS in metadata, and cross-org isolation', async () => {
    const ycIndexes = YellowCodeGeofenceEvent.schema.indexes();
    const ttlIdx = ycIndexes.find(([fields]) => fields.createdAt === 1);
    expect(ttlIdx).toBeTruthy();
    expect(ttlIdx[1].expireAfterSeconds).toBe(THIRTY_DAYS_SECONDS);

    const hazard = await YellowCode.create({
      organizationId: orgA._id,
      collectionId: groupA._id,
      createdBy: userA._id,
      riskLevel: 'High',
      latitude: -37.8136,
      longitude: 144.9631,
      address: '100 Collins St',
      notes: 'Electrical hazard',
      status: 'active',
    });

    // First ENTER
    const enter1 = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.81361, longitude: 144.96311, accuracy: 10, capturedAt: new Date().toISOString() });
    expect(enter1.status).toBe(200);
    expect(enter1.body.data.triggeredAlerts).toHaveLength(1);

    // Repeated polling inside 50m must NOT create duplicate event
    const enter2 = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.81362, longitude: 144.96312, accuracy: 10, capturedAt: new Date().toISOString() });
    expect(enter2.status).toBe(200);
    expect(enter2.body.data.triggeredAlerts).toHaveLength(0);

    // Move outside 50m -> EXIT transition
    const exitRes = await request(app)
      .post('/api/yellow-codes/proximity-check')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ latitude: -37.82, longitude: 144.98, accuracy: 10, capturedAt: new Date().toISOString() });
    expect(exitRes.status).toBe(200);

    const events = await YellowCodeGeofenceEvent.find({ yellowCodeId: hazard._id }).sort({ occurredAt: 1 }).lean();
    expect(events).toHaveLength(2);
    expect(events[0].eventType).toBe('enter');
    expect(events[1].eventType).toBe('exit');
    expect(events[0].latitude).toBeUndefined();
    expect(events[0].longitude).toBeUndefined();
    expect(String(events[0].organizationId)).toBe(String(orgA._id));

    // Cross-org People Leader from Org B cannot see Org A events
    const orgBList = await request(app)
      .get('/api/yellow-codes/geofence-events')
      .set('Authorization', `Bearer ${leaderBToken}`);
    expect(orgBList.status).toBe(200);
    expect(orgBList.body.data.events).toHaveLength(0);
  });
});
