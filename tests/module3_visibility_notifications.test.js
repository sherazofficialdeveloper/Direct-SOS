const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Sos = require('../src/modules/sos/sos.model');
const Notification = require('../src/modules/notifications/notification.model');
const WelfareCheckCycle = require('../src/modules/welfare/welfareCycle.model');
const notificationService = require('../src/modules/notifications/notification.service');
const welfareService = require('../src/modules/welfare/welfare.service');
const { hashPassword } = require('../src/utils/password');
const { generateToken } = require('../src/utils/jwt');

jest.setTimeout(60000);

describe('Module 3: People Leader Data Visibility vs Event-Specific Notification Routing', () => {
  let mongoServer;
  let orgA;
  let orgB;
  let groupA1;
  let groupA2;
  let groupB1;
  let leaderA1;
  let leaderA12;
  let leaderUnassigned;
  let leaderInactive;
  let leaderDeleted;
  let leaderOrgB;
  let multiGroupUser;
  let peerUserA1;
  let leaderUnassignedToken;
  let multiGroupUserToken;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  beforeEach(async () => {
    const cols = await mongoose.connection.db.collections();
    for (const c of cols) {
      // eslint-disable-next-line no-await-in-loop
      await c.deleteMany({});
    }

    orgA = await Organization.create({ name: 'Org Alpha', code: 'ALPHA', status: 'active' });
    orgB = await Organization.create({ name: 'Org Beta', code: 'BETA', status: 'active' });

    groupA1 = await Collection.create({
      type: 'workers',
      name: 'Group A1',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });
    groupA2 = await Collection.create({
      type: 'workers',
      name: 'Group A2',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });
    groupB1 = await Collection.create({
      type: 'workers',
      name: 'Group B1',
      organizationId: orgB._id,
      emergencyCallNumber: '000',
    });

    const passwordHash = await hashPassword('Passw0rd123!');

    leaderA1 = await User.create({
      username: 'leader_a1',
      email: 'leader_a1@dotsos.test',
      mobileNumber: '0400700001',
      passwordHash,
      role: 'people leader',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'people leader' }],
      status: 'active',
    });

    // Assigned to BOTH groupA1 and groupA2 — must receive only ONE notification, never duplicates
    leaderA12 = await User.create({
      username: 'leader_a12',
      email: 'leader_a12@dotsos.test',
      mobileNumber: '0400700002',
      passwordHash,
      role: 'people leader',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [
        { collectionId: groupA1._id, role: 'people leader' },
        { collectionId: groupA2._id, role: 'people leader' },
      ],
      status: 'active',
    });

    // Same org, NOT assigned to groupA1 or groupA2
    leaderUnassigned = await User.create({
      username: 'leader_unassigned',
      email: 'leader_unassigned@dotsos.test',
      mobileNumber: '0400700003',
      passwordHash,
      role: 'people leader',
      organizationId: orgA._id,
      collectionId: null,
      groupMemberships: [],
      status: 'active',
    });

    leaderInactive = await User.create({
      username: 'leader_inactive',
      email: 'leader_inactive@dotsos.test',
      mobileNumber: '0400700004',
      passwordHash,
      role: 'people leader',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'people leader' }],
      status: 'inactive',
    });

    leaderDeleted = await User.create({
      username: 'leader_deleted',
      email: 'leader_deleted@dotsos.test',
      mobileNumber: '0400700005',
      passwordHash,
      role: 'people leader',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'people leader' }],
      status: 'active',
      deletedAt: new Date(),
    });

    leaderOrgB = await User.create({
      username: 'leader_orgb',
      email: 'leader_orgb@dotsos.test',
      mobileNumber: '0400700006',
      passwordHash,
      role: 'people leader',
      organizationId: orgB._id,
      collectionId: groupB1._id,
      groupMemberships: [{ collectionId: groupB1._id, role: 'people leader' }],
      status: 'active',
    });

    // User belonging to BOTH groupA1 and groupA2
    multiGroupUser = await User.create({
      username: 'multi_user',
      email: 'multi_user@dotsos.test',
      mobileNumber: '0400700007',
      passwordHash,
      role: 'user',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [
        { collectionId: groupA1._id, role: 'user' },
        { collectionId: groupA2._id, role: 'user' },
      ],
      status: 'active',
    });

    peerUserA1 = await User.create({
      username: 'peer_user_a1',
      email: 'peer_user_a1@dotsos.test',
      mobileNumber: '0400700008',
      passwordHash,
      role: 'user',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'user' }],
      status: 'active',
    });

    leaderUnassignedToken = generateToken({ sub: leaderUnassigned._id.toString(), role: leaderUnassigned.role });
    multiGroupUserToken = generateToken({ sub: multiGroupUser._id.toString(), role: multiGroupUser.role });
  });

  it('allows unassigned People Leader to view organization-wide SOS and Welfare data while blocking cross-org access', async () => {
    const sosA = await Sos.create({
      userId: multiGroupUser._id,
      collectionId: groupA1._id,
      organizationId: orgA._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Help needed',
      emergencyToken: 'tok-sos-a-1',
    });
    const sosB = await Sos.create({
      userId: leaderOrgB._id,
      collectionId: groupB1._id,
      organizationId: orgB._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Beta help',
      emergencyToken: 'tok-sos-b-1',
    });

    const listRes = await request(app)
      .get('/api/sos')
      .set('Authorization', `Bearer ${leaderUnassignedToken}`);
    expect(listRes.status).toBe(200);
    const listIds = (listRes.body.data.sos || listRes.body.data.sosList || listRes.body.data.items || []).map((s) => String(s.id || s._id));
    expect(listIds).toContain(String(sosA._id));
    expect(listIds).not.toContain(String(sosB._id));

    const detailA = await request(app)
      .get(`/api/sos/${sosA._id}`)
      .set('Authorization', `Bearer ${leaderUnassignedToken}`);
    expect(detailA.status).toBe(200);

    const detailB = await request(app)
      .get(`/api/sos/${sosB._id}`)
      .set('Authorization', `Bearer ${leaderUnassignedToken}`);
    expect(detailB.status).toBe(403);
  });

  it('routes Primary SOS notifications ONLY to active assigned People Leaders without duplicates', async () => {
    const sos = await Sos.create({
      userId: multiGroupUser._id,
      collectionId: groupA1._id,
      organizationId: orgA._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Primary SOS test',
      emergencyToken: 'tok-sos-primary-1',
    });

    const created = await notificationService.createForSos(sos, { user: multiGroupUser, collection: groupA1 });
    const recipientIds = created.map((c) => String(c.recipient._id));

    expect(recipientIds.sort()).toEqual([String(leaderA1._id), String(leaderA12._id)].sort());
    expect(recipientIds).not.toContain(String(leaderUnassigned._id));
    expect(recipientIds).not.toContain(String(peerUserA1._id));
    expect(recipientIds).not.toContain(String(leaderInactive._id));
    expect(recipientIds).not.toContain(String(leaderDeleted._id));
    expect(recipientIds).not.toContain(String(leaderOrgB._id));

    // Verify no duplicate notification rows for leaderA12 who belongs to both groupA1 and groupA2
    const leaderA12Notifs = await Notification.find({ sosId: sos._id, recipientUserId: leaderA12._id });
    expect(leaderA12Notifs).toHaveLength(1);
  });

  it('routes Check-In and Check-Out notifications ONLY to assigned People Leaders without duplicates', async () => {
    const checkInRes = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${multiGroupUserToken}`)
      .send({ latitude: -38.15, longitude: 144.36, address: 'Geelong' });
    expect(checkInRes.status).toBe(201);

    const checkInNotifs = await Notification.find({ category: 'check_in', title: 'Member Checked In' });
    const checkInRecipients = checkInNotifs.map((n) => String(n.recipientUserId));
    expect(checkInRecipients.sort()).toEqual([String(leaderA1._id), String(leaderA12._id)].sort());
    expect(checkInRecipients).not.toContain(String(leaderUnassigned._id));
    expect(checkInRecipients).not.toContain(String(leaderInactive._id));
    expect(checkInRecipients).not.toContain(String(leaderDeleted._id));
    expect(checkInRecipients).not.toContain(String(leaderOrgB._id));

    const checkOutRes = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${multiGroupUserToken}`)
      .send({ latitude: -38.15, longitude: 144.36, address: 'Geelong' });
    expect(checkOutRes.status).toBe(200);

    const checkOutNotifs = await Notification.find({ category: 'check_in', title: 'Member Checked Out' });
    const checkOutRecipients = checkOutNotifs.map((n) => String(n.recipientUserId));
    expect(checkOutRecipients.sort()).toEqual([String(leaderA1._id), String(leaderA12._id)].sort());
  });

  it('keeps Yellow Code broadcast organization-wide while excluding inactive, deleted, and cross-org accounts', async () => {
    const ycRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${multiGroupUserToken}`)
      .send({
        riskLevel: 'High',
        riskCategory: 'Flood',
        address: '10 River Rd',
        latitude: -38.15,
        longitude: 144.36,
      });
    expect(ycRes.status).toBe(201);

    const ycNotifs = await Notification.find({ category: 'yellow_code' });
    const recipientIds = ycNotifs.map((n) => String(n.recipientUserId));

    // All active orgA members (including unassigned leader and peer user), excluding creator, inactive, deleted, orgB
    expect(recipientIds).toContain(String(leaderA1._id));
    expect(recipientIds).toContain(String(leaderA12._id));
    expect(recipientIds).toContain(String(leaderUnassigned._id));
    expect(recipientIds).toContain(String(peerUserA1._id));
    expect(recipientIds).not.toContain(String(multiGroupUser._id));
    expect(recipientIds).not.toContain(String(leaderInactive._id));
    expect(recipientIds).not.toContain(String(leaderDeleted._id));
    expect(recipientIds).not.toContain(String(leaderOrgB._id));
  });

  it('routes Welfare Check escalation notifications ONLY to assigned Welfare leaderIds', async () => {
    groupA1.isWelfareCheckGroup = true;
    groupA1.welfareSchedule = {
      enabled: true,
      type: 'overnight',
      intervalMinutes: 30,
      workingHours: { start: '09:00', end: '17:00' },
      memberIds: [multiGroupUser._id],
      leaderIds: [leaderA1._id],
      memberSchedules: [],
    };
    await groupA1.save();

    const cycle = await WelfareCheckCycle.create({
      userId: multiGroupUser._id,
      collectionId: groupA1._id,
      organizationId: orgA._id,
      cycleKey: `cycle-${multiGroupUser._id}-2026-12-30`,
      scheduleType: 'overnight',
      scheduledDateKey: '2026-12-30',
      responseStatus: 'pending',
    });

    await welfareService.handleEscalationJob({ cycleId: cycle._id });
    const welfareNotifs = await Notification.find({ title: 'Welfare Check Escalation SOS' });
    const recipientIds = welfareNotifs.map((n) => String(n.recipientUserId));
    expect(recipientIds).toEqual([String(leaderA1._id)]);
  });
});

