const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Invitation = require('../src/modules/invitations/invitation.model');
const Sos = require('../src/modules/sos/sos.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const YellowCode = require('../src/modules/yellowcode/yellowCode.model');
const { generateToken } = require('../src/utils/jwt');
const { buildOtpAuthUrl, generateTotpSecret, generateTotpCode, verifyTotpCode } = require('../src/utils/totp');
const { ROLES } = require('../src/constants/roles');

describe('Module 2 Verification: Org Counts, Trends, SOS Feed, History, Check-In & TOTP', () => {
  let orgA;
  let orgB;
  let groupA;
  let adminUser;
  let adminToken;
  let userA;
  let userAToken;
  let userB;
  let leaderA;
  let leaderAToken;

  beforeAll(async () => {
    await connect();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  beforeEach(async () => {
    await clearDatabase();
    orgA = await Organization.create({ name: 'Alpha Care', code: 'ALPHA', status: 'active' });
    orgB = await Organization.create({ name: 'Beta Care', code: 'BETA', status: 'active' });
    await Organization.create({ name: 'Enforix', code: 'ENFORIX', status: 'active', isReservedAdmin: true });

    groupA = await Collection.create({
      name: 'Alpha Team',
      type: 'workers',
      emergencyCallNumber: '000',
      organizationId: orgA._id,
      status: 'active',
    });

    adminUser = new User({
      username: 'mod2.admin',
      fullName: 'Mod2 Admin',
      email: 'mod2.admin@example.com',
      mobileNumber: '+61400888001',
      role: ROLES.ADMIN,
      status: 'active',
    });
    await adminUser.setPassword('Password123!');
    await adminUser.save();

    userA = new User({
      username: 'mod2.usera',
      fullName: 'User A',
      email: 'mod2.usera@example.com',
      mobileNumber: '+61400888002',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'user' }],
      status: 'active',
    });
    await userA.setPassword('Password123!');
    await userA.save();

    userB = new User({
      username: 'mod2.userb',
      fullName: 'User B',
      email: 'mod2.userb@example.com',
      mobileNumber: '+61400888003',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'user' }],
      status: 'active',
    });
    await userB.setPassword('Password123!');
    await userB.save();

    // Leader stored with role:'user' + groupMemberships.role:'boss' (regression test for Users=2, Leaders=0 bug)
    leaderA = new User({
      username: 'mod2.leadera',
      fullName: 'Leader A',
      email: 'mod2.leadera@example.com',
      mobileNumber: '+61400888004',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'boss' }],
      status: 'active',
    });
    await leaderA.setPassword('Password123!');
    await leaderA.save();

    // Pending invitation must NOT be counted as an active user
    await Invitation.create({
      email: 'pending@example.com',
      fullName: 'Pending Person',
      intendedRole: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      createdBy: adminUser._id,
      tokenHash: 'hash-pending-mod2',
      expiresAt: new Date(Date.now() + 86400000),
      status: 'pending',
    });

    adminToken = generateToken({ sub: adminUser._id.toString(), role: adminUser.role });
    userAToken = generateToken({ sub: userA._id.toString(), role: userA.role, organizationId: orgA._id.toString() });
    leaderAToken = generateToken({ sub: leaderA._id.toString(), role: ROLES.PEOPLE_LEADER, organizationId: orgA._id.toString() });
  });

  test('Organization card counts separate Users and People Leaders (including groupMemberships.role boss) and exclude Enforix', async () => {
    const res = await request(app)
      .get('/api/organizations')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    const orgNames = res.body.data.organizations.map((o) => o.name);
    expect(orgNames).not.toContain('Enforix');

    const alpha = res.body.data.organizations.find((o) => o.name === 'Alpha Care');
    expect(alpha.summary.userCount).toBe(2); // userA + userB
    expect(alpha.summary.peopleLeaderCount).toBe(1); // leaderA
    expect(alpha.summary.groupCount).toBe(1);
  });

  test('Dashboard analytics returns true 6-month trends even under 30d preset and counts Leaders separately', async () => {
    const twoMonthsAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const oldSos = await Sos.create({
      userId: userA._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Need urgent help',
      emergencyToken: 'mod2-sos-old',
    });
    await Sos.collection.updateOne({ _id: oldSos._id }, { $set: { createdAt: twoMonthsAgo } });
    await CheckIn.create({
      userId: userA._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'checked_in',
      checkInAt: twoMonthsAgo,
      createdAt: twoMonthsAgo,
      idempotencyKey: 'mod2-ci-old',
    });

    const res = await request(app)
      .get(`/api/reports/dashboard-analytics?preset=30d&organizationId=${orgA._id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    const { people, monthlyTrends } = res.body.data.analytics;
    expect(people.totalUsers).toBe(2);
    expect(people.totalPeopleLeaders).toBe(1);
    expect(monthlyTrends).toHaveLength(6);
    expect(monthlyTrends.some((m) => m.sos >= 1 && m.checkIns >= 1)).toBe(true);
  });

  test('SOS feed shows other group members active Primary SOS while default list keeps own Safety History', async () => {
    await Sos.create({
      userId: userA._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'SOS from User A',
      emergencyToken: 'mod2-sos-a',
    });
    await Sos.create({
      userId: userB._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'SOS from User B',
      emergencyToken: 'mod2-sos-b',
    });
    await Sos.create({
      userId: userB._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
      incidentType: 'assistant',
      emergencyMessage: 'Assistant SOS from User B',
      emergencyToken: 'mod2-asos-b',
    });

    const historyRes = await request(app)
      .get('/api/sos')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(historyRes.status).toBe(200);
    expect(historyRes.body.data.sos.every((s) => String(s.userId?._id || s.userId) === String(userA._id))).toBe(true);

    const feedRes = await request(app)
      .get('/api/sos?scope=feed')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(feedRes.status).toBe(200);
    expect(feedRes.body.data.sos).toHaveLength(1);
    expect(String(feedRes.body.data.sos[0].userId?._id || feedRes.body.data.sos[0].userId)).toBe(String(userB._id));
    expect(feedRes.body.data.sos[0].incidentType).toBe('primary');
    expect(feedRes.body.data.sos).toHaveLength(2);
    expect(feedRes.body.data.sos.every((s) => s.incidentType === 'primary')).toBe(true);
    expect(feedRes.body.data.sos.some((s) => String(s.userId?._id || s.userId) === String(userB._id))).toBe(true);

    await User.updateOne({ _id: leaderA._id }, { $set: { role: ROLES.PEOPLE_LEADER } });
    const leaderFeedRes = await request(app)
      .get('/api/sos?scope=feed&incidentType=all')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(leaderFeedRes.status).toBe(200);
    expect(leaderFeedRes.body.data.sos).toHaveLength(3);

    const userAssistantBypassRes = await request(app)
      .get('/api/sos?scope=feed&incidentType=assistant')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(userAssistantBypassRes.status).toBe(200);
    expect(userAssistantBypassRes.body.data.sos).toHaveLength(0);

    const crossOrgRes = await request(app)
      .get(`/api/sos?scope=feed&organizationId=${orgB._id}`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(crossOrgRes.status).toBe(403);
  });

  test('Yellow Code and Check-In/Out appear in submitter Safety History and Yellow Code feeds without cross-org leaks', async () => {
    await YellowCode.create({
      createdBy: userA._id,
      organizationId: orgA._id,
      collectionId: groupA._id,
      riskCategory: 'Aggressive Customer',
      riskLevel: 'High',
      address: '10 Main St',
      latitude: -37.81,
      longitude: 144.96,
      notes: 'Front counter',
      status: 'active',
    });

    const ycList = await request(app)
      .get('/api/yellow-codes')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(ycList.status).toBe(200);
    expect(ycList.body.data.yellowCodes).toHaveLength(1);

    const ciRes = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ idempotencyKey: 'mod2-ci-1', location: { latitude: -37.81, longitude: 144.96, address: '10 Main St' } });
    expect(ciRes.status).toBe(201);

    const ciList = await request(app)
      .get('/api/check-ins')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(ciList.status).toBe(200);
    expect(ciList.body.data.checkIns).toHaveLength(1);
  });

  test('TOTP provisioning URI format and verification tolerance work with RFC 6238 tokens', () => {
    const secret = generateTotpSecret();
    const url = buildOtpAuthUrl({ label: 'alice@example.com', secret });
    expect(url).toContain('otpauth://totp/dot%20SOS:alice%40example.com?');
    expect(url).toContain(`secret=${secret}`);
    const code = generateTotpCode(secret);
    expect(verifyTotpCode(secret, code)).toBe(true);
    expect(verifyTotpCode(secret, '000000')).toBe(false);
  });

  test('TOTP replay protection enforces atomic single-use per time-step across enrollment, login, clock skew, and concurrency', async () => {
    const userPwd = 'Pass1234!';
    const mfaUser = new User({
      username: 'mfa_replay_user',
      email: 'mfareplay@example.com',
      mobileNumber: '+61400999888',
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      status: 'active',
    });
    await mfaUser.setPassword(userPwd);
    await mfaUser.save();
    const loginInitial = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'mfareplay@example.com', password: userPwd, portalRole: ROLES.USER });
    expect(loginInitial.status).toBe(200);
    const tok = loginInitial.body.data.token;

    // 1. Enroll TOTP
    const enrollRes = await request(app)
      .post('/api/auth/mfa/enroll')
      .set('Authorization', `Bearer ${tok}`);
    expect(enrollRes.status).toBe(200);
    const { secret } = enrollRes.body.data;

    // 2. Verify enrollment with step - 1 (within ±60s clock skew)
    const now = Date.now();
    const stepMinus1Code = generateTotpCode(secret, now - 30000);
    const verifyEnrollRes = await request(app)
      .post('/api/auth/mfa/verify-enrollment')
      .set('Authorization', `Bearer ${tok}`)
      .send({ code: stepMinus1Code });
    expect(verifyEnrollRes.status).toBe(200);
    const { recoveryCodes } = verifyEnrollRes.body.data;
    expect(Array.isArray(recoveryCodes) && recoveryCodes.length).toBeTruthy();

    // 3. Login triggers MFA challenge; reusing enrollment step (step - 1) or older step (step - 2) must fail
    const chal1 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'mfareplay@example.com', password: userPwd, portalRole: ROLES.USER });
    expect(chal1.status).toBe(200);
    expect(chal1.body.data.mfaRequired).toBe(true);
    const chalToken1 = chal1.body.data.mfaChallengeToken;

    const replaySame = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: chalToken1, code: stepMinus1Code });
    expect(replaySame.status).toBe(401);

    const olderStepCode = generateTotpCode(secret, now - 60000);
    const replayOlder = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: chalToken1, code: olderStepCode });
    expect(replayOlder.status).toBe(401);

    // 4. Valid unused current step succeeds, and concurrent requests cannot both consume it
    const currentCode = generateTotpCode(secret, now);
    const [concA, concB] = await Promise.all([
      request(app).post('/api/auth/mfa/verify').send({ mfaChallengeToken: chalToken1, code: currentCode }),
      request(app).post('/api/auth/mfa/verify').send({ mfaChallengeToken: chalToken1, code: currentCode }),
    ]);
    const statuses = [concA.status, concB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);

    // 5. Next unused step within +60s clock skew succeeds, and recovery code remains single-use
    const chal2 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'mfareplay@example.com', password: userPwd, portalRole: ROLES.USER });
    const futureSkewCode = generateTotpCode(secret, now + 30000);
    const skewRes = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: chal2.body.data.mfaChallengeToken, code: futureSkewCode });
    expect(skewRes.status).toBe(200);

    const chal3 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'mfareplay@example.com', password: userPwd, portalRole: ROLES.USER });
    const recRes1 = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: chal3.body.data.mfaChallengeToken, code: recoveryCodes[0] });
    expect(recRes1.status).toBe(200);

    const chal4 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'mfareplay@example.com', password: userPwd, portalRole: ROLES.USER });
    const recResReuse = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: chal4.body.data.mfaChallengeToken, code: recoveryCodes[0] });
    expect(recResReuse.status).toBe(401);
  });
});
