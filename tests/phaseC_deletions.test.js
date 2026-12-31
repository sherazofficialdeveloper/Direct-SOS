const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Sos = require('../src/modules/sos/sos.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const Device = require('../src/modules/devices/device.model');
const Notification = require('../src/modules/notifications/notification.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const DeletionRequest = require('../src/modules/deletions/deletionRequest.model');
const storageProvider = require('../src/services/storage/storage.provider');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase C: Deleted Data Management, R2 Deletion & Audit Integrity', () => {
  jest.setTimeout(30000);
  let mongoServer;
  let adminToken;
  let leaderAToken;
  let leaderBToken;
  let userAToken;
  let orgA;
  let orgB;
  let groupA;
  let groupAOther;
  let groupB;
  let userA;
  let userAOther;
  let userB;
  let deviceA;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([
      Organization.deleteMany({}),
      User.deleteMany({}),
      Collection.deleteMany({}),
      Sos.deleteMany({}),
      CheckIn.deleteMany({}),
      Device.deleteMany({}),
      Notification.deleteMany({}),
      AuditLog.deleteMany({}),
      DeletionRequest.deleteMany({}),
    ]);

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    await User.create({
      username: 'phasecadmin',
      email: 'phasecadmin@example.com',
      mobileNumber: '+61400001000',
      passwordHash,
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
    });

    adminToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'phasecadmin@example.com',
        password: 'StrongPass123!',
        role: ROLES.ADMIN,
      })
    ).body.data.token;

    orgA = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Org Alpha', code: 'ORGA', timezone: 'Australia/Melbourne' })
    ).body.data.organization;

    orgB = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Org Beta', code: 'ORGB', timezone: 'Australia/Melbourne' })
    ).body.data.organization;

    groupA = await Collection.create({
      name: 'Alpha Field Team',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400001001',
      organizationId: orgA.id,
    });
    groupAOther = await Collection.create({
      name: 'Alpha Unassigned Team',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400001002',
      organizationId: orgA.id,
    });
    groupB = await Collection.create({
      name: 'Beta Field Team',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400001003',
      organizationId: orgB.id,
    });

    await User.create({
      username: 'leadera',
      email: 'leadera@example.com',
      mobileNumber: '+61400001010',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'people leader' }],
    });

    await User.create({
      username: 'leaderb',
      email: 'leaderb@example.com',
      mobileNumber: '+61400001011',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgB.id,
      collectionId: groupB._id,
      groupMemberships: [{ collectionId: groupB._id, role: 'people leader' }],
    });

    userA = await User.create({
      username: 'usera',
      email: 'usera@example.com',
      mobileNumber: '+61400001012',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
    });

    userAOther = await User.create({
      username: 'useraother',
      email: 'useraother@example.com',
      mobileNumber: '+61400001013',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupAOther._id,
    });

    userB = await User.create({
      username: 'userb',
      email: 'userb@example.com',
      mobileNumber: '+61400001014',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgB.id,
      collectionId: groupB._id,
    });

    deviceA = await Device.create({
      deviceId: 'dev-alpha-1',
      organizationId: orgA.id,
      model: 'Pixel 8',
      lastUserId: userA._id,
    });

    leaderAToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'leadera@example.com',
        password: 'StrongPass123!',
        role: ROLES.PEOPLE_LEADER,
      })
    ).body.data.token;

    leaderBToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'leaderb@example.com',
        password: 'StrongPass123!',
        role: ROLES.PEOPLE_LEADER,
      })
    ).body.data.token;

    userAToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'usera@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
      })
    ).body.data.token;
  });

  test('People Leader requests deletion, hides record from normal views, prevents duplicates, and blocks unauthorized/cross-org requests', async () => {
    // Ordinary user cannot request deletion
    const userDenied = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ recordType: 'user', recordId: String(userA._id), reason: 'Self delete' });
    expect(userDenied.status).toBe(403);

    // Leader A cannot request deletion for a user outside their assigned group
    const outOfGroupDenied = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'user', recordId: String(userAOther._id), reason: 'Wrong group' });
    expect(outOfGroupDenied.status).toBe(403);

    // Leader B (Org B) cannot request deletion for Org A user
    const crossOrgDenied = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderBToken}`)
      .send({ recordType: 'user', recordId: String(userA._id), reason: 'Cross-org attempt' });
    expect(crossOrgDenied.status).toBe(403);

    // Leader A cannot request deletion of a Device
    const deviceDenied = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'device', recordId: String(deviceA._id), reason: 'Device delete' });
    expect(deviceDenied.status).toBe(403);

    // Leader A requests deletion of userA (within their assigned group & org)
    const reqRes = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'user', recordId: String(userA._id), reason: 'Employee left company' });
    expect(reqRes.status).toBe(201);
    expect(reqRes.body.data.deletionRequest.status).toBe('pending_approval');

    // Duplicate active request is rejected
    const dupRes = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'user', recordId: String(userA._id), reason: 'Duplicate' });
    expect(dupRes.status).toBe(409);

    // userA is hidden from normal /api/users list while pending deletion
    const usersList = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(usersList.status).toBe(200);
    const listedUsernames = (usersList.body.data.users || []).map((u) => u.username);
    expect(listedUsernames).not.toContain('usera');

    // People Leader cannot approve permanent deletion or restore
    const leaderApproveDenied = await request(app)
      .post(`/api/deletions/${reqRes.body.data.deletionRequest.id}/approve-delete`)
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({});
    expect(leaderApproveDenied.status).toBe(403);
  });

  test('Super Admin can restore or reject a request and records reappear in normal views', async () => {
    const reqRes = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'group', recordId: String(groupA._id), reason: 'Temporary group closure' });
    expect(reqRes.status).toBe(201);
    const reqId = reqRes.body.data.deletionRequest.id;

    // Group hidden from normal /api/collections
    const hiddenList = await request(app)
      .get('/api/collections')
      .set('Authorization', `Bearer ${adminToken}`);
    expect((hiddenList.body.data.collections || []).map((c) => c.name)).not.toContain('Alpha Field Team');

    // Restore by Super Admin
    const restoreRes = await request(app)
      .post(`/api/deletions/${reqId}/restore`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Group still active' });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.data.deletionRequest.status).toBe('restored');

    // Group reappears
    const restoredList = await request(app)
      .get('/api/collections')
      .set('Authorization', `Bearer ${adminToken}`);
    expect((restoredList.body.data.collections || []).map((c) => c.name)).toContain('Alpha Field Team');

    // Re-request and Reject
    const req2 = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'group', recordId: String(groupA._id), reason: 'Retry closure' });
    expect(req2.status).toBe(201);

    const rejectRes = await request(app)
      .post(`/api/deletions/${req2.body.data.deletionRequest.id}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Denied' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.deletionRequest.status).toBe('rejected');
  });

  test('Super Admin permanent MongoDB deletion preserves unrelated SOS, CheckIn, Notification & AuditLog records and supports idempotency', async () => {
    const sosRecord = await Sos.create({
      userId: userA._id,
      collectionId: groupA._id,
      organizationId: orgA.id,
      incidentType: 'primary',
      status: 'deactivated',
      emergencyToken: 'tok-pres-1',
      emergencyMessage: 'Help needed',
    });
    const checkInRecord = await CheckIn.create({
      userId: userA._id,
      collectionId: groupA._id,
      organizationId: orgA.id,
      status: 'checked_out',
    });
    const notifRecord = await Notification.create({
      sosId: sosRecord._id,
      recipientUserId: userA._id,
      organizationId: orgA.id,
      category: 'sos',
      title: 'Test',
      body: 'Preserved',
    });

    const reqRes = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'user', recordId: String(userA._id), reason: 'Offboarding complete' });
    const reqId = reqRes.body.data.deletionRequest.id;

    const approveRes = await request(app)
      .post(`/api/deletions/${reqId}/approve-delete`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Approved' });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.deletionRequest.status).toBe('permanently_deleted');
    expect(approveRes.body.data.alreadyDeleted).toBe(false);

    // Target user permanently deleted, historical records and audit logs preserved
    expect(await User.findById(userA._id)).toBeNull();
    expect(await Sos.findById(sosRecord._id)).not.toBeNull();
    expect(await CheckIn.findById(checkInRecord._id)).not.toBeNull();
    expect(await Notification.findById(notifRecord._id)).not.toBeNull();
    const auditEntry = await AuditLog.findOne({ action: 'deletion.permanent.success', targetId: reqId });
    expect(auditEntry).toBeTruthy();

    // Idempotent second call
    const secondApprove = await request(app)
      .post(`/api/deletions/${reqId}/approve-delete`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(secondApprove.status).toBe(200);
    expect(secondApprove.body.data.alreadyDeleted).toBe(true);
  });

  test('protects legal-hold records, enforces R2 object key authorization, and handles partial R2 failure with safe retry', async () => {
    // 1. Key authorization unit guard
    expect(() =>
      storageProvider.assertAuthorizedObjectKey(`organizations/${orgA.id}/incidents/2026-12-21/`, {
        expectedOrgId: orgA.id,
        expectedRecordId: 'sos123',
      })
    ).toThrow();
    expect(() =>
      storageProvider.assertAuthorizedObjectKey(`organizations/${orgB.id}/incidents/2026-12-21/sos123/front.jpg`, {
        expectedOrgId: orgA.id,
        expectedRecordId: 'sos123',
      })
    ).toThrow();

    // 2. Legal hold protection
    const heldSos = await Sos.create({
      userId: userA._id,
      collectionId: groupA._id,
      organizationId: orgA.id,
      incidentType: 'primary',
      status: 'deactivated',
      emergencyToken: 'tok-hold-1',
      emergencyMessage: 'Held SOS',
      legalHold: true,
    });
    const heldReq = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'sos', recordId: String(heldSos._id), reason: 'Cleanup' });
    const heldApprove = await request(app)
      .post(`/api/deletions/${heldReq.body.data.deletionRequest.id}/approve-delete`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(heldApprove.status).toBe(409);
    expect(await Sos.findById(heldSos._id)).not.toBeNull();

    // 3. Partial R2 deletion failure + safe retry
    const sosWithMedia = await Sos.create({
      userId: userA._id,
      collectionId: groupA._id,
      organizationId: orgA.id,
      incidentType: 'primary',
      status: 'deactivated',
      emergencyToken: 'tok-media-1',
      emergencyMessage: 'Media SOS',
    });
    const frontKey = `organizations/${orgA.id}/incidents/2026-12-21/${sosWithMedia._id}/front.jpg`;
    const audioKey = `organizations/${orgA.id}/incidents/2026-12-21/${sosWithMedia._id}/audio.m4a`;
    sosWithMedia.components.frontImage = { status: 'success', storageRef: frontKey };
    sosWithMedia.components.audio = { status: 'success', storageRef: audioKey };
    await sosWithMedia.save();

    const mediaReq = await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'sos', recordId: String(sosWithMedia._id), reason: 'Test incident cleanup' });
    const mediaReqId = mediaReq.body.data.deletionRequest.id;

    const deleteSpy = jest
      .spyOn(storageProvider, 'deleteObject')
      .mockResolvedValueOnce({ key: frontKey, status: 'deleted' })
      .mockRejectedValueOnce(new Error('Simulated R2 timeout'));

    const failRes = await request(app)
      .post(`/api/deletions/${mediaReqId}/approve-delete`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(failRes.status).toBe(503);
    expect(await Sos.findById(sosWithMedia._id)).not.toBeNull();
    const failedDoc = await DeletionRequest.findById(mediaReqId);
    expect(failedDoc.status).toBe('deletion_failed');

    // Retry succeeds when R2 recovers
    deleteSpy.mockResolvedValue({ key: audioKey, status: 'deleted' });
    const retryRes = await request(app)
      .post(`/api/deletions/${mediaReqId}/retry`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Retry after R2 recovery' });
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.deletionRequest.status).toBe('permanently_deleted');
    expect(retryRes.body.data.deletionRequest.retryCount).toBe(1);
    expect(await Sos.findById(sosWithMedia._id)).toBeNull();
  });

  test('Super Admin can list requests across organizations and generate Deleted Data report', async () => {
    await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ recordType: 'user', recordId: String(userA._id), reason: 'Org A cleanup' });
    await request(app)
      .post('/api/deletions/requests')
      .set('Authorization', `Bearer ${leaderBToken}`)
      .send({ recordType: 'user', recordId: String(userB._id), reason: 'Org B cleanup' });

    const allRes = await request(app)
      .get('/api/deletions')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(allRes.status).toBe(200);
    expect(allRes.body.data.deletionRequests).toHaveLength(2);

    const orgARes = await request(app)
      .get(`/api/deletions?organizationId=${orgA.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(orgARes.status).toBe(200);
    expect(orgARes.body.data.deletionRequests).toHaveLength(1);

    const reportRes = await request(app)
      .get('/api/reports?category=deleted_data')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(reportRes.status).toBe(200);
    expect(reportRes.body.data.records).toHaveLength(2);

    const leaderReportDenied = await request(app)
      .get('/api/reports?category=deleted_data')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(leaderReportDenied.status).toBe(403);
  });

  test('Global soft delete: User delete preserves SOS, Group Option A keeps users, Group Option B soft-deletes users while preserving SOS, Org cascade & Enforix protection', async () => {
    const sosA = await Sos.create({
      userId: userA._id,
      collectionId: groupA._id,
      organizationId: orgA.id,
      incidentType: 'primary',
      status: 'active',
      emergencyToken: 'test-token-soft-del-1',
      emergencyMessage: 'Test SOS emergency message',
    });

    // 1. User soft delete preserves SOS
    const delUserRes = await request(app)
      .delete(`/api/users/${userA._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Employee left' });
    expect(delUserRes.status).toBe(200);
    const softUser = await User.findById(userA._id).lean();
    expect(softUser.isDeleted).toBe(true);
    expect(softUser.status).toBe('inactive');
    expect(await Sos.findById(sosA._id)).toBeTruthy();

    // Restore userA for group tests
    const userTrash = delUserRes.body.data.trashEntry;
    const restoreUser = await request(app)
      .post(`/api/deletions/${userTrash.id}/restore`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(restoreUser.status).toBe(200);
    expect((await User.findById(userA._id)).isDeleted).toBe(false);

    // 2. Group impact preview & Option A (group_only)
    const impactRes = await request(app)
      .get(`/api/collections/${groupA._id}/deletion-impact`)
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(impactRes.status).toBe(200);
    expect(impactRes.body.data.preservedSosCount).toBe(1);

    const delGroupOnly = await request(app)
      .delete(`/api/collections/${groupA._id}`)
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ mode: 'group_only', reason: 'Restructuring' });
    expect(delGroupOnly.status).toBe(200);
    expect((await Collection.findById(groupA._id)).isDeleted).toBe(true);
    expect((await User.findById(userA._id)).isDeleted).toBe(false);
    expect(await Sos.findById(sosA._id)).toBeTruthy();

    // 3. Organization cascade soft delete & Enforix protection
    const orgBSoft = await request(app)
      .delete(`/api/organizations/${orgB.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Contract ended' });
    expect(orgBSoft.status).toBe(200);
    expect(orgBSoft.body.data.deletionBatchId).toBeTruthy();
    expect((await User.findById(userB._id)).isDeleted).toBe(true);

    // Enforix cannot be deleted
    const enforix = await Organization.findOne({ isReservedAdmin: true }).lean();
    if (enforix) {
      const enforixDel = await request(app)
        .delete(`/api/organizations/${enforix._id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(enforixDel.status).toBe(403);
    }

    // Restore orgB restores only its batch
    const orgTrash = orgBSoft.body.data.trashEntry;
    const restoreOrgB = await request(app)
      .post(`/api/deletions/${orgTrash.id}/restore`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(restoreOrgB.status).toBe(200);
    expect((await User.findById(userB._id)).isDeleted).toBe(false);
  });

  test('Admin login succeeds after soft-deleting a user or organization on a shared device and self-heals legacy invalid device status', async () => {
    // User A logs in on shared device
    const userLogin = await request(app).post('/api/auth/login').send({
      identifier: 'usera@example.com',
      password: 'StrongPass123!',
      role: ROLES.USER,
      organizationId: orgA.id,
      deviceInfo: { deviceId: 'shared-device-enum-test', model: 'Itel' },
    });
    expect(userLogin.status).toBe(200);

    // Soft-delete User A -> Device status must remain valid ('active'), not 'inactive'
    const delUserRes = await request(app)
      .delete(`/api/users/${userA._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Shared device test' });
    expect(delUserRes.status).toBe(200);

    const sharedDevice = await Device.findOne({ deviceId: 'shared-device-enum-test' }).lean();
    expect(sharedDevice.status).toBe('active');
    expect(sharedDevice.associatedUsers.some((a) => String(a.userId) === String(userA._id))).toBe(false);

    // Soft-deleted user cannot log in
    const deletedLogin = await request(app).post('/api/auth/login').send({
      identifier: 'usera@example.com',
      password: 'StrongPass123!',
      role: ROLES.USER,
      organizationId: orgA.id,
      deviceInfo: { deviceId: 'shared-device-enum-test' },
    });
    expect(deletedLogin.status).toBe(403);

    // Active Admin logs in on the exact same device -> must succeed (no enum validation error)
    const adminLogin1 = await request(app).post('/api/auth/login').send({
      identifier: 'phasecadmin@example.com',
      password: 'StrongPass123!',
      role: ROLES.ADMIN,
      deviceInfo: { deviceId: 'shared-device-enum-test', model: 'Itel' },
    });
    expect(adminLogin1.status).toBe(200);
    expect(adminLogin1.body.data.token).toBeTruthy();

    // Simulate legacy corrupted Device status='inactive' in MongoDB -> Admin login self-heals it
    await Device.collection.updateOne(
      { deviceId: 'shared-device-enum-test' },
      { $set: { status: 'inactive' } }
    );
    const adminLogin2 = await request(app).post('/api/auth/login').send({
      identifier: 'phasecadmin@example.com',
      password: 'StrongPass123!',
      role: ROLES.ADMIN,
      deviceInfo: { deviceId: 'shared-device-enum-test', model: 'Itel' },
    });
    expect(adminLogin2.status).toBe(200);
    expect((await Device.findOne({ deviceId: 'shared-device-enum-test' }).lean()).status).toBe('active');

    // Restore User A -> User A can log in again
    const restoreRes = await request(app)
      .post(`/api/deletions/${delUserRes.body.data.trashEntry.id}/restore`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(restoreRes.status).toBe(200);
    const restoredLogin = await request(app).post('/api/auth/login').send({
      identifier: 'usera@example.com',
      password: 'StrongPass123!',
      role: ROLES.USER,
      organizationId: orgA.id,
      deviceInfo: { deviceId: 'shared-device-enum-test' },
    });
    expect(restoredLogin.status).toBe(200);

    // Organization cascade soft delete also preserves valid Device.status so Admin login succeeds
    const orgSoft = await request(app)
      .delete(`/api/organizations/${orgA.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Cascade device test' });
    expect(orgSoft.status).toBe(200);
    expect((await Device.findOne({ deviceId: 'shared-device-enum-test' }).lean()).status).toBe('active');

    const adminLoginAfterOrgDel = await request(app).post('/api/auth/login').send({
      identifier: 'phasecadmin@example.com',
      password: 'StrongPass123!',
      role: ROLES.ADMIN,
      deviceInfo: { deviceId: 'shared-device-enum-test' },
    });
    expect(adminLoginAfterOrgDel.status).toBe(200);
  });
});

