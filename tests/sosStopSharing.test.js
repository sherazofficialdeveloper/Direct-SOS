const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Sos = require('../src/modules/sos/sos.model');
const LiveLocationUpdate = require('../src/modules/sos/liveLocationUpdate.model');
const Agreement = require('../src/modules/consents/agreement.model');
const ConsentRecord = require('../src/modules/consents/consentRecord.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');

describe('SOS Details — Stop Sharing Authorization (User, People Leader, Admin)', () => {
  let orgA;
  let orgB;
  let groupA1;
  let groupA2;
  let groupB1;
  let ownerA;
  let otherUserA;
  let leaderA1;
  let unassignedLeaderA2;
  let adminA;
  let leaderB;
  let ownerAToken;
  let otherUserAToken;
  let leaderA1Token;
  let unassignedLeaderA2Token;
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
      features: { locationTracking: { enabled: true } },
    });
    orgB = await Organization.create({
      name: 'Org Beta',
      code: 'ORGB',
      status: 'active',
      features: { locationTracking: { enabled: true } },
    });

    groupA1 = await Collection.create({
      name: 'Alpha Group 1',
      type: 'employees',
      emergencyCallNumber: '000',
      organizationId: orgA._id,
      status: 'active',
    });
    groupA2 = await Collection.create({
      name: 'Alpha Group 2',
      type: 'employees',
      emergencyCallNumber: '000',
      organizationId: orgA._id,
      status: 'active',
    });
    groupB1 = await Collection.create({
      name: 'Beta Group 1',
      type: 'employees',
      emergencyCallNumber: '000',
      organizationId: orgB._id,
      status: 'active',
    });

    const mkUser = async (attrs) => {
      const u = new User({ status: 'active', ...attrs });
      await u.setPassword('Password123!');
      await u.save();
      return u;
    };

    ownerA = await mkUser({
      username: 'owner.a',
      fullName: 'Owner Alpha',
      email: 'ownera@alpha.test',
      mobileNumber: '+61400111001',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id }],
    });
    otherUserA = await mkUser({
      username: 'other.a',
      fullName: 'Other User Alpha',
      email: 'othera@alpha.test',
      mobileNumber: '+61400111002',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id }],
    });
    leaderA1 = await mkUser({
      username: 'leader.a1',
      fullName: 'Leader A1',
      email: 'leadera1@alpha.test',
      mobileNumber: '+61400111003',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id }],
    });
    unassignedLeaderA2 = await mkUser({
      username: 'leader.a2',
      fullName: 'Leader A2',
      email: 'leadera2@alpha.test',
      mobileNumber: '+61400111004',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      collectionId: groupA2._id,
      groupMemberships: [{ collectionId: groupA2._id }],
    });
    adminA = await mkUser({
      username: 'admin.a',
      fullName: 'Admin Alpha',
      email: 'admina@alpha.test',
      mobileNumber: '+61400111005',
      role: ROLES.ADMIN,
      organizationId: orgA._id,
    });
    leaderB = await mkUser({
      username: 'leader.b',
      fullName: 'Leader Beta',
      email: 'leaderb@beta.test',
      mobileNumber: '+61400222001',
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgB._id,
      collectionId: groupB1._id,
      groupMemberships: [{ collectionId: groupB1._id }],
    });

    const agreement = await Agreement.create({
      key: 'location_tracking',
      title: 'Location Tracking Agreement',
      version: '1.0',
      content: 'Terms',
      contentHash: 'hash-1',
      effectiveAt: new Date(),
      isActive: true,
      createdBy: adminA._id,
    });
    await ConsentRecord.create({
      userId: ownerA._id,
      organizationId: orgA._id,
      agreementId: agreement._id,
      agreementKey: 'location_tracking',
      agreementVersion: '1.0',
      agreementContentHash: 'hash-1',
      acceptedCheckbox: true,
      signatureStorageRef: 'consents/sig.png',
      signatureHash: 'sig-hash',
      signatureByteLength: 64,
      acceptedAt: new Date(),
    });

    ownerAToken = generateToken({ sub: ownerA._id.toString(), role: ownerA.role, organizationId: orgA._id.toString() });
    otherUserAToken = generateToken({ sub: otherUserA._id.toString(), role: otherUserA.role, organizationId: orgA._id.toString() });
    leaderA1Token = generateToken({ sub: leaderA1._id.toString(), role: leaderA1.role, organizationId: orgA._id.toString() });
    unassignedLeaderA2Token = generateToken({ sub: unassignedLeaderA2._id.toString(), role: unassignedLeaderA2.role, organizationId: orgA._id.toString() });
    adminAToken = generateToken({ sub: adminA._id.toString(), role: adminA.role, organizationId: orgA._id.toString() });
    leaderBToken = generateToken({ sub: leaderB._id.toString(), role: leaderB.role, organizationId: orgB._id.toString() });
  });

  async function createActiveSosWithPing(tokenSuffix) {
    const sos = await Sos.create({
      userId: ownerA._id,
      organizationId: orgA._id,
      collectionId: groupA1._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Emergency!',
      emergencyToken: `tok-${tokenSuffix}`,
    });
    await request(app)
      .post(`/api/sos/${sos._id}/live-location/start`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .expect(200);
    await request(app)
      .post(`/api/sos/${sos._id}/live-location/ping`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ latitude: -37.8136, longitude: 144.9631, capturedAt: new Date().toISOString() })
      .expect(200);
    return sos;
  }

  test('User (owner) can stop own SOS sharing, preserves GPS history, rejects late pings, and writes audit log', async () => {
    const sos = await createActiveSosWithPing('owner');

    const res = await request(app)
      .post(`/api/sos/${sos._id}/live-location/stop`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ reason: 'Safe now', source: 'user_app' });
    expect(res.status).toBe(200);
    expect(res.body.data.sos.liveLocation.status).toBe('stopped_by_user');
    expect(res.body.data.sos.liveLocation.stoppedByRole).toBe(ROLES.USER);
    expect(res.body.data.sos.liveLocation.stoppedAt).toBeTruthy();

    // History preserved, late pings rejected
    expect(await LiveLocationUpdate.countDocuments({ sosId: sos._id })).toBe(1);
    const latePing = await request(app)
      .post(`/api/sos/${sos._id}/live-location/ping`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ latitude: -37.814, longitude: 144.964 });
    expect(latePing.status).toBe(409);

    const audit = await AuditLog.findOne({ action: 'sos.live_location.stop', targetId: sos._id });
    expect(audit).toBeTruthy();
    expect(audit.actorRole).toBe(ROLES.USER);
  });

  test('Assigned People Leader can stop SOS sharing while unassigned/cross-org/other-user are blocked', async () => {
    const sos = await createActiveSosWithPing('leader');

    // Non-owner User in same group blocked
    await request(app)
      .post(`/api/sos/${sos._id}/live-location/stop`)
      .set('Authorization', `Bearer ${otherUserAToken}`)
      .send({})
      .expect(403);

    // Unassigned People Leader in same org blocked
    await request(app)
      .post(`/api/sos/${sos._id}/live-location/stop`)
      .set('Authorization', `Bearer ${unassignedLeaderA2Token}`)
      .send({})
      .expect(403);

    // Cross-org People Leader blocked
    await request(app)
      .post(`/api/sos/${sos._id}/live-location/stop`)
      .set('Authorization', `Bearer ${leaderBToken}`)
      .send({})
      .expect(403);

    // Assigned People Leader succeeds
    const res = await request(app)
      .post(`/api/sos/${sos._id}/live-location/stop`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ reason: 'Leader confirmed safe', source: 'people_leader_app' });
    expect(res.status).toBe(200);
    expect(res.body.data.sos.liveLocation.stoppedByRole).toBe(ROLES.PEOPLE_LEADER);
    expect(res.body.data.sos.liveLocation.stoppedByName).toBe('Leader A1');
    expect(await LiveLocationUpdate.countDocuments({ sosId: sos._id })).toBe(1);

    // People Leader cannot delete SOS GPS history (Admin-only)
    await request(app)
      .delete(`/api/sos/${sos._id}/live-location`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .expect(403);
  });

  test('Admin can stop SOS sharing in org scope and separately delete SOS GPS history', async () => {
    const sos = await createActiveSosWithPing('admin');

    const res = await request(app)
      .post(`/api/sos/${sos._id}/live-location/stop`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ reason: 'Admin stopped sharing', source: 'admin_portal' });
    expect(res.status).toBe(200);
    expect(res.body.data.sos.liveLocation.stoppedByRole).toBe(ROLES.ADMIN);
    expect(await LiveLocationUpdate.countDocuments({ sosId: sos._id })).toBe(1);

    const delRes = await request(app)
      .delete(`/api/sos/${sos._id}/live-location`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.data.deletedPoints).toBe(1);
    expect(await LiveLocationUpdate.countDocuments({ sosId: sos._id })).toBe(0);
  });
});

