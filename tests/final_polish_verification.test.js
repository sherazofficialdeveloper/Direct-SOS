const request = require('supertest');
const bcrypt = require('bcryptjs');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');
const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Sos = require('../src/modules/sos/sos.model');
const Notification = require('../src/modules/notifications/notification.model');
const emailProvider = require('../src/services/email/email.provider');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Final Polish Verification: Notifications, Repeat OTP, and Org-Wide Yellow Code', () => {
  let orgA;
  let orgB;
  let groupA1;
  let groupA2;
  let adminUser;
  let leaderA;
  let userA1;
  let userA2;
  let userB1;
  let adminToken;
  let leaderAToken;
  let userA1Token;
  let userA2Token;
  let userB1Token;

  beforeAll(async () => {
    await connect();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  beforeEach(async () => {
    await clearDatabase();
    jest.restoreAllMocks();

    orgA = await Organization.create({ name: 'Org Alpha', code: 'ORGA_P', status: 'active' });
    orgB = await Organization.create({ name: 'Org Beta', code: 'ORGB_P', status: 'active' });
    groupA1 = await Collection.create({ name: 'Alpha Team 1', type: COLLECTION_TYPES.EMPLOYEES, organizationId: orgA._id, emergencyCallNumber: '+61400111001' });
    groupA2 = await Collection.create({ name: 'Alpha Team 2', type: COLLECTION_TYPES.EMPLOYEES, organizationId: orgA._id, emergencyCallNumber: '+61400111002' });

    const pw = await bcrypt.hash('StrongPass123!', 10);
    adminUser = await User.create({ username: 'admin_p', email: 'admin_p@enforix.local', mobileNumber: '+61400111010', passwordHash: pw, role: ROLES.ADMIN, status: USER_STATUS.ACTIVE });
    leaderA = await User.create({ username: 'leader_pa', email: 'leader_pa@alpha.local', mobileNumber: '+61400111011', passwordHash: pw, role: ROLES.PEOPLE_LEADER, organizationId: orgA._id, collectionId: groupA2._id, status: USER_STATUS.ACTIVE });
    userA1 = await User.create({ username: 'user_pa1', email: 'user_pa1@alpha.local', mobileNumber: '+61400111012', passwordHash: pw, role: ROLES.USER, organizationId: orgA._id, collectionId: groupA1._id, status: USER_STATUS.ACTIVE });
    userA2 = await User.create({ username: 'user_pa2', email: 'user_pa2@alpha.local', mobileNumber: '+61400111013', passwordHash: pw, role: ROLES.USER, organizationId: orgA._id, collectionId: groupA2._id, status: USER_STATUS.ACTIVE });
    userB1 = await User.create({ username: 'user_pb1', email: 'user_pb1@beta.local', mobileNumber: '+61400111014', passwordHash: pw, role: ROLES.USER, organizationId: orgB._id, status: USER_STATUS.ACTIVE });

    const logins = await Promise.all([
      request(app).post('/api/auth/login').send({ identifier: 'admin_p', password: 'StrongPass123!', role: ROLES.ADMIN }),
      request(app).post('/api/auth/login').send({ identifier: 'leader_pa', password: 'StrongPass123!', role: ROLES.PEOPLE_LEADER }),
      request(app).post('/api/auth/login').send({ identifier: 'user_pa1', password: 'StrongPass123!', role: ROLES.USER }),
      request(app).post('/api/auth/login').send({ identifier: 'user_pa2', password: 'StrongPass123!', role: ROLES.USER }),
      request(app).post('/api/auth/login').send({ identifier: 'user_pb1', password: 'StrongPass123!', role: ROLES.USER }),
    ]);
    adminToken = logins[0].body.data.token;
    leaderAToken = logins[1].body.data.token;
    userA1Token = logins[2].body.data.token;
    userA2Token = logins[3].body.data.token;
    userB1Token = logins[4].body.data.token;
  });

  test('1. Notification unreadCount excludes deactivated/deleted SOS and read notifications', async () => {
    const activeSos = await Sos.create({ userId: userA1._id, organizationId: orgA._id, collectionId: groupA1._id, status: 'active', emergencyMessage: 'Help 1', emergencyToken: 'tok-active-1' });
    const deactivatedSos = await Sos.create({ userId: userA1._id, organizationId: orgA._id, collectionId: groupA1._id, status: 'deactivated', emergencyMessage: 'Help 2', emergencyToken: 'tok-deact-2' });
    const deletedSos = await Sos.create({ userId: userA1._id, organizationId: orgA._id, collectionId: groupA1._id, status: 'active', pendingDeletion: true, emergencyMessage: 'Help 3', emergencyToken: 'tok-del-3' });

    await Notification.create([
      { recipientUserId: leaderA._id, organizationId: orgA._id, sosId: activeSos._id, category: 'sos', title: 'Active SOS', body: 'Active', isRead: false },
      { recipientUserId: leaderA._id, organizationId: orgA._id, sosId: deactivatedSos._id, category: 'sos', title: 'Deactivated SOS', body: 'Old', isRead: false },
      { recipientUserId: leaderA._id, organizationId: orgA._id, sosId: deletedSos._id, category: 'sos', title: 'Deleted SOS', body: 'Deleted', isRead: false },
      { recipientUserId: leaderA._id, organizationId: orgA._id, category: 'yellow_code', title: 'Read Yellow', body: 'Read', isRead: true },
      { recipientUserId: leaderA._id, organizationId: orgA._id, category: 'yellow_code', title: 'Unread Yellow', body: 'Unread', isRead: false },
    ]);

    const res = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.meta.unreadCount).toBe(2); // Active SOS + Unread Yellow only
    const titles = res.body.data.notifications.map((n) => n.title);
    expect(titles).toContain('Active SOS');
    expect(titles).toContain('Unread Yellow');
    expect(titles).not.toContain('Deleted SOS');

    const activeRes = await request(app)
      .get('/api/notifications?onlyActive=true')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(activeRes.status).toBe(200);
    const activeTitles = activeRes.body.data.notifications.map((n) => n.title);
    expect(activeTitles).toContain('Active SOS');
    expect(activeTitles).not.toContain('Deactivated SOS');
  });

  test('2. Email OTP is delivered on repeated login/logout cycles and stops when disabled', async () => {
    const sentCodes = [];
    jest.spyOn(emailProvider, 'send').mockImplementation(async ({ text }) => {
      const m = /verification code is:\s*(\d{6})/i.exec(String(text || '')) || /code:\s*(\d{6})/i.exec(String(text || ''));
      if (m) sentCodes.push(m[1]);
      return { status: 'sent', provider: 'mock', messageId: `msg-${sentCodes.length}` };
    });

    // Enable Email OTP MFA
    const enableRes = await request(app)
      .post('/api/auth/mfa/email/enable')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({});
    expect(enableRes.status).toBe(200);

    // Login #1 -> OTP #1
    const login1 = await request(app).post('/api/auth/login').send({ identifier: 'user_pa1', password: 'StrongPass123!', role: ROLES.USER });
    expect(login1.status).toBe(200);
    expect(login1.body.data.mfaRequired).toBe(true);
    const otp1 = sentCodes[sentCodes.length - 1];
    expect(otp1).toMatch(/^\d{6}$/);

    const verify1 = await request(app).post('/api/auth/mfa/verify').send({
      mfaChallengeToken: login1.body.data.mfaChallengeToken,
      code: otp1,
    });
    expect(verify1.status).toBe(200);
    expect(verify1.body.data.token).toBeTruthy();

    // Logout
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${verify1.body.data.token}`)
      .send({});
    expect(logoutRes.status).toBe(200);

    // Login #2 after logout -> fresh OTP #2 delivered & verified
    const login2 = await request(app).post('/api/auth/login').send({ identifier: 'user_pa1', password: 'StrongPass123!', role: ROLES.USER });
    expect(login2.status).toBe(200);
    expect(login2.body.data.mfaRequired).toBe(true);
    expect(sentCodes.length).toBeGreaterThanOrEqual(2);
    const otp2 = sentCodes[sentCodes.length - 1];

    const verify2 = await request(app).post('/api/auth/mfa/verify').send({
      mfaChallengeToken: login2.body.data.mfaChallengeToken,
      code: otp2,
    });
    expect(verify2.status).toBe(200);

    // Disable MFA with password + recovery code -> subsequent login skips OTP
    const recoveryCode = enableRes.body.data.recoveryCodes[0];
    const disableRes = await request(app)
      .post('/api/auth/mfa/disable')
      .set('Authorization', `Bearer ${verify2.body.data.token}`)
      .send({ password: 'StrongPass123!', code: recoveryCode });
    expect(disableRes.status).toBe(200);

    const login3 = await request(app).post('/api/auth/login').send({ identifier: 'user_pa1', password: 'StrongPass123!', role: ROLES.USER });
    expect(login3.status).toBe(200);
    expect(login3.body.data.mfaRequired).toBeFalsy();
    expect(login3.body.data.token).toBeTruthy();
  });

  test('3. Yellow Code reaches all org members across groups, respects Admin/PL/org isolation, and avoids duplicates', async () => {
    const createRes = await request(app)
      .post('/api/yellow-codes')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({
        latitude: -37.8136,
        longitude: 144.9631,
        address: 'Melbourne Central',
        riskLevel: 'High',
        notes: 'Org-wide hazard test',
      });
    expect(createRes.status).toBe(201);
    const ycId = createRes.body.data.yellowCode.id;

    // Both userA2 (different group, same org) and leaderA see it, and NOT userB1 (unrelated org)
    const [a2List, leaderList, adminList, b1List, b1Detail] = await Promise.all([
      request(app).get('/api/yellow-codes').set('Authorization', `Bearer ${userA2Token}`),
      request(app).get('/api/yellow-codes').set('Authorization', `Bearer ${leaderAToken}`),
      request(app).get(`/api/yellow-codes?organizationId=${orgA._id}`).set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/yellow-codes').set('Authorization', `Bearer ${userB1Token}`),
      request(app).get(`/api/yellow-codes/${ycId}`).set('Authorization', `Bearer ${userB1Token}`),
    ]);
    expect(a2List.body.data.yellowCodes.some((y) => y.id === ycId)).toBe(true);
    expect(leaderList.body.data.yellowCodes.some((y) => y.id === ycId)).toBe(true);
    expect(adminList.body.data.yellowCodes.some((y) => y.id === ycId)).toBe(true);
    expect(b1List.body.data.yellowCodes.some((y) => y.id === ycId)).toBe(false);
    expect(b1Detail.status).toBe(403);

    // Notifications: 1 each for userA2 and leaderA; 0 for submitter userA1; 0 for orgB userB1
    const [notifsA2, notifsLeaderA, notifsA1, notifsB1] = await Promise.all([
      Notification.find({ recipientUserId: userA2._id, category: 'yellow_code' }).lean(),
      Notification.find({ recipientUserId: leaderA._id, category: 'yellow_code' }).lean(),
      Notification.find({ recipientUserId: userA1._id, category: 'yellow_code' }).lean(),
      Notification.find({ recipientUserId: userB1._id, category: 'yellow_code' }).lean(),
    ]);
    expect(notifsA2).toHaveLength(1);
    expect(notifsLeaderA).toHaveLength(1);
    expect(notifsA1).toHaveLength(0);
    expect(notifsB1).toHaveLength(0);
  });
});
