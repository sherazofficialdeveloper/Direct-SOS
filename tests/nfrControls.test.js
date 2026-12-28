const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');

const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Sos = require('../src/modules/sos/sos.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const { generateToken } = require('../src/utils/jwt');
const { generateTotpCode } = require('../src/utils/totp');
const { retryWithBackoff } = require('../src/utils/retryWithBackoff');
const dispatchService = require('../src/modules/sos/dispatch.service');
const pushProvider = require('../src/services/push/push.provider');
const emailProvider = require('../src/services/email/email.provider');
const { ROLES } = require('../src/constants/roles');

describe('NFR Controls: MFA, Correlation IDs, Diagnostics & Dispatch Latency/Retries', () => {
  let org;
  let group;
  let adminUser;
  let regularUser;
  let adminToken;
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
      name: 'NFR Org',
      code: 'NFRO',
      status: 'active',
    });
    group = await Collection.create({
      name: 'NFR Group',
      type: 'employees',
      emergencyCallNumber: '000',
      organizationId: org._id,
      status: 'active',
    });
    adminUser = new User({
      username: 'nfr.admin',
      fullName: 'NFR Admin',
      email: 'nfr.admin@example.com',
      mobileNumber: '+61400777001',
      role: ROLES.ADMIN,
      organizationId: org._id,
      status: 'active',
    });
    await adminUser.setPassword('Password123!');
    await adminUser.save();

    regularUser = new User({
      username: 'nfr.user',
      fullName: 'NFR User',
      email: 'nfr.user@example.com',
      mobileNumber: '+61400777002',
      role: ROLES.USER,
      organizationId: org._id,
      collectionId: group._id,
      groupMemberships: [{ collectionId: group._id }],
      status: 'active',
    });
    await regularUser.setPassword('Password123!');
    await regularUser.save();

    adminToken = generateToken({
      sub: adminUser._id.toString(),
      role: adminUser.role,
      organizationId: org._id.toString(),
    });
    userToken = generateToken({
      sub: regularUser._id.toString(),
      role: regularUser.role,
      organizationId: org._id.toString(),
    });
  });

  test('MFA enrollment, challenge enforcement, single-use recovery code, disable, and audit logs', async () => {
    // 1. Enroll MFA
    const enrollRes = await request(app)
      .post('/api/auth/mfa/enroll')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(enrollRes.status).toBe(200);
    const { secret, otpauthUrl } = enrollRes.body.data;
    expect(secret).toBeTruthy();
    expect(otpauthUrl).toContain('otpauth://totp/');

    // 2. Verify enrollment with TOTP code
    const code1 = generateTotpCode(secret);
    const verifyEnrollRes = await request(app)
      .post('/api/auth/mfa/verify-enrollment')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: code1 });
    expect(verifyEnrollRes.status).toBe(200);
    expect(verifyEnrollRes.body.data.enabled).toBe(true);
    const recoveryCodes = verifyEnrollRes.body.data.recoveryCodes;
    expect(recoveryCodes).toHaveLength(8);

    // 3. Login now returns mfaChallengeToken instead of session token
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'nfr.admin', password: 'Password123!' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.mfaRequired).toBe(true);
    const challengeToken = loginRes.body.data.mfaChallengeToken;
    expect(challengeToken).toBeTruthy();

    // Challenge token cannot access protected APIs
    const meWithChallenge = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${challengeToken}`);
    expect(meWithChallenge.status).toBe(401);

    // 4. Verify challenge using single-use recovery code
    const mfaLoginRes = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: challengeToken, code: recoveryCodes[0] });
    expect(mfaLoginRes.status).toBe(200);
    expect(mfaLoginRes.body.data.token).toBeTruthy();

    // Reusing the same recovery code must fail
    const reuseRes = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: challengeToken, code: recoveryCodes[0] });
    expect(reuseRes.status).toBe(401);

    // 5. Disable MFA (use next unused time-step within clock skew since code1 step was already consumed)
    const code2 = generateTotpCode(secret, Date.now() + 30000);
    const disableRes = await request(app)
      .post('/api/auth/mfa/disable')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ password: 'Password123!', code: code2 });
    expect(disableRes.status).toBe(200);
    expect(disableRes.body.data.enabled).toBe(false);

    const mfaAudit = await AuditLog.findOne({ action: 'auth.mfa.enabled', actorId: adminUser._id });
    expect(mfaAudit).toBeTruthy();
  });

  test('Failed login records AuditLog without leaking credentials', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'nfr.user', password: 'WrongPassword!' });
    expect(res.status).toBe(401);

    const failAudit = await AuditLog.findOne({ action: 'auth.login.failed', actorId: regularUser._id }).lean();
    expect(failAudit).toBeTruthy();
    expect(failAudit.outcome).toBe('failure');
    expect(JSON.stringify(failAudit)).not.toContain('WrongPassword!');
  });

  test('Health liveness, correlation IDs, and Admin-only diagnostics', async () => {
    const liveRes = await request(app)
      .get('/api/health/live')
      .set('X-Request-Id', 'req-nfr-trace-123');
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers['x-request-id']).toBe('req-nfr-trace-123');
    expect(liveRes.body.data.status).toBe('alive');

    const userDiag = await request(app)
      .get('/api/health/diagnostics')
      .set('Authorization', `Bearer ${userToken}`);
    expect(userDiag.status).toBe(403);

    const adminDiag = await request(app)
      .get('/api/health/diagnostics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminDiag.status).toBe(200);
    expect(adminDiag.body.data.sosDispatchMetrics).toBeDefined();
    expect(adminDiag.body.data.memoryMb).toBeDefined();
  });

  test('retryWithBackoff retries transient errors and dispatchSos records latency & deliveryState', async () => {
    let calls = 0;
    const retried = await retryWithBackoff(
      async () => {
        calls += 1;
        if (calls < 2) throw new Error('Transient error');
        return 'ok';
      },
      { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 20 }
    );
    expect(retried.result).toBe('ok');
    expect(retried.attempts).toBe(2);

    const pushSpy = jest.spyOn(pushProvider, 'sendToToken').mockResolvedValue({ status: 'sent' });
    const emailSpy = jest.spyOn(emailProvider, 'send').mockResolvedValue({ status: 'sent' });

    const sos = await Sos.create({
      userId: regularUser._id,
      organizationId: org._id,
      collectionId: group._id,
      status: 'active',
      incidentType: 'primary',
      emergencyMessage: 'Need help',
      emergencyToken: 'nfr-dispatch-token',
    });

    await dispatchService.dispatchSos(sos);
    const updated = await Sos.findById(sos._id).lean();
    expect(updated.dispatchMetrics.dispatchedAt).toBeTruthy();
    expect(typeof updated.dispatchMetrics.dispatchLatencyMs).toBe('number');
    expect(['provider_accepted', 'failed', 'pending_retry']).toContain(updated.dispatchMetrics.deliveryState);
    expect(updated.dispatchMetrics.deliveryState).not.toBe('delivered');

    pushSpy.mockRestore();
    emailSpy.mockRestore();
  });

  test('MFA security: invalid TOTP, tampered/expired challenge, unauthorized disable, tokenVersion revocation, and multi-role support', async () => {
    const leaderUser = new User({
      username: 'nfr.leader',
      fullName: 'NFR Leader',
      email: 'nfr.leader@example.com',
      mobileNumber: '+61400777003',
      role: ROLES.PEOPLE_LEADER,
      organizationId: org._id,
      collectionId: group._id,
      groupMemberships: [{ collectionId: group._id, role: 'boss' }],
      status: 'active',
    });
    await leaderUser.setPassword('Password123!');
    await leaderUser.save();

    const leaderToken = generateToken({
      sub: leaderUser._id.toString(),
      role: leaderUser.role,
      organizationId: org._id.toString(),
    });

    // Verify enrollment without starting enrollment returns 400
    const noEnrollRes = await request(app)
      .post('/api/auth/mfa/verify-enrollment')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ code: '123456' });
    expect(noEnrollRes.status).toBe(400);

    // Enroll and verify for People Leader
    const enrollRes = await request(app)
      .post('/api/auth/mfa/enroll')
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(enrollRes.status).toBe(200);
    const { secret } = enrollRes.body.data;

    // Invalid TOTP during enrollment must fail
    const badEnrollVerify = await request(app)
      .post('/api/auth/mfa/verify-enrollment')
      .set('Authorization', `Bearer ${leaderToken}`)
      .send({ code: '000000' });
    expect([400, 401]).toContain(badEnrollVerify.status);

    // Valid TOTP completes enrollment
    const validEnrollVerify = await request(app)
      .post('/api/auth/mfa/verify-enrollment')
      .set('Authorization', `Bearer ${leaderToken}`)
      .send({ code: generateTotpCode(secret) });
    expect(validEnrollVerify.status).toBe(200);
    const recoveryCodes = validEnrollVerify.body.data.recoveryCodes;
    expect(recoveryCodes).toHaveLength(8);

    // /api/auth/me exposes mfaEnabled: true without leaking encrypted secret or hashes
    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.user.mfaEnabled).toBe(true);
    expect(meRes.body.data.user.mfa).toBeUndefined();

    // Login produces mfaChallengeToken
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'nfr.leader', password: 'Password123!', role: 'people leader' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.mfaRequired).toBe(true);
    const challengeToken = loginRes.body.data.mfaChallengeToken;

    // Invalid TOTP on challenge fails
    const badChallengeRes = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: challengeToken, code: '000000' });
    expect(badChallengeRes.status).toBe(401);

    // Tampered / invalid challenge token fails
    const tamperedRes = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: `${challengeToken}tamper`, code: generateTotpCode(secret) });
    expect(tamperedRes.status).toBe(401);

    // Expired challenge token fails
    const jwt = require('jsonwebtoken');
    const env = require('../src/config/env');
    const expiredChallenge = jwt.sign(
      { sub: leaderUser._id.toString(), purpose: 'mfa_challenge', tokenVersion: 0 },
      env.jwtSecret,
      { expiresIn: -10 }
    );
    const expiredRes = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: expiredChallenge, code: generateTotpCode(secret) });
    expect(expiredRes.status).toBe(401);

    // Unauthorized disable (wrong password or wrong code) fails
    const wrongPassDisable = await request(app)
      .post('/api/auth/mfa/disable')
      .set('Authorization', `Bearer ${leaderToken}`)
      .send({ password: 'WrongPassword!', code: generateTotpCode(secret) });
    expect(wrongPassDisable.status).toBe(401);

    const wrongCodeDisable = await request(app)
      .post('/api/auth/mfa/disable')
      .set('Authorization', `Bearer ${leaderToken}`)
      .send({ password: 'Password123!', code: '000000' });
    expect(wrongCodeDisable.status).toBe(401);

    // Recovery after authenticator loss: login with recoveryCodes[0], then disable using recoveryCodes[1]
    const recoveryLoginRes = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: challengeToken, code: recoveryCodes[0] });
    expect(recoveryLoginRes.status).toBe(200);
    expect(recoveryLoginRes.body.data.token).toBeTruthy();

    // Session/challenge revocation via tokenVersion increment invalidates remaining challenge tokens
    const loginRes2 = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'nfr.leader', password: 'Password123!', role: 'people leader' });
    const challenge2 = loginRes2.body.data.mfaChallengeToken;
    await User.updateOne({ _id: leaderUser._id }, { $inc: { tokenVersion: 1 } });

    const revokedChallengeRes = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: challenge2, code: recoveryCodes[1] });
    expect(revokedChallengeRes.status).toBe(401);

    // Fresh token after tokenVersion bump can disable MFA using recoveryCodes[1]
    const freshLeaderToken = generateToken({
      sub: leaderUser._id.toString(),
      role: leaderUser.role,
      organizationId: org._id.toString(),
      tokenVersion: 1,
    });
    const disableWithRecovery = await request(app)
      .post('/api/auth/mfa/disable')
      .set('Authorization', `Bearer ${freshLeaderToken}`)
      .send({ password: 'Password123!', code: recoveryCodes[1] });
    expect(disableWithRecovery.status).toBe(200);
    expect(disableWithRecovery.body.data.enabled).toBe(false);
  });

  test('Email OTP MFA: enable, email OTP delivery on login, single-use, resend cooldown, failed email blocks bypass, and disable', async () => {
    const emailSpy = jest.spyOn(emailProvider, 'send').mockResolvedValue({ status: 'sent' });

    // Enable Email OTP MFA
    const enableRes = await request(app)
      .post('/api/auth/mfa/email/enable')
      .set('Authorization', `Bearer ${userToken}`);
    expect(enableRes.status).toBe(200);
    expect(enableRes.body.data.enabled).toBe(true);
    expect(enableRes.body.data.method).toBe('email');
    expect(enableRes.body.data.recoveryCodes).toHaveLength(8);
    expect(emailSpy).toHaveBeenCalledTimes(1);

    // Login triggers Email OTP
    emailSpy.mockClear();
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'nfr.user', password: 'Password123!', role: 'user' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.mfaRequired).toBe(true);
    expect(loginRes.body.data.mfaMethod).toBe('email');
    const challengeToken = loginRes.body.data.mfaChallengeToken;
    expect(emailSpy).toHaveBeenCalledTimes(1);

    const sentText = emailSpy.mock.calls[0][0].text;
    const otpMatch = sentText.match(/\b(\d{6})\b/);
    expect(otpMatch).toBeTruthy();
    const otp1 = otpMatch[1];

    // Resend cooldown must reject immediate resend
    const resendTooSoon = await request(app)
      .post('/api/auth/mfa/resend')
      .send({ mfaChallengeToken: challengeToken });
    expect({ status: resendTooSoon.status, body: resendTooSoon.body }).toEqual({ status: 429, body: expect.any(Object) });

    // Wrong OTP fails
    const badOtp = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: challengeToken, code: '000000' });
    expect(badOtp.status).toBe(401);

    // Valid OTP succeeds
    const okOtp = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: challengeToken, code: otp1 });
    expect(okOtp.status).toBe(200);
    expect(okOtp.body.data.token).toBeTruthy();

    // Reusing same OTP fails
    const reuseOtp = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfaChallengeToken: challengeToken, code: otp1 });
    expect(reuseOtp.status).toBe(401);

    // Failed email delivery on login must NOT bypass MFA
    emailSpy.mockResolvedValueOnce({ status: 'failed', reason: 'smtp_down' });
    const failedDeliveryLogin = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'nfr.user', password: 'Password123!', role: 'user' });
    expect(failedDeliveryLogin.status).toBe(503);

    // Disable Email OTP MFA using recovery code
    const disableRes = await request(app)
      .post('/api/auth/mfa/disable')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ password: 'Password123!', code: enableRes.body.data.recoveryCodes[0] });
    expect(disableRes.status).toBe(200);
    expect(disableRes.body.data.enabled).toBe(false);

    emailSpy.mockRestore();
  });
});

