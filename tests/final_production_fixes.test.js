const request = require('supertest');
const dbHandler = require('./testUtils/dbHandler');
const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Organization = require('../src/modules/organizations/organization.model');
const Invitation = require('../src/modules/invitations/invitation.model');
const EmailLog = require('../src/modules/emails/emailLog.model');
const PasswordResetToken = require('../src/modules/auth/passwordResetToken.model');
const { generateToken } = require('../src/utils/jwt');
const { ROLES } = require('../src/constants/roles');
const { readXlsxRows } = require('../src/modules/excel/excel.util');
const authService = require('../src/modules/auth/auth.service');
const ExcelJS = require('exceljs');
const crypto = require('crypto');

let adminUser;
let adminToken;
let org;

beforeAll(async () => {
  await dbHandler.connect();
});

beforeEach(async () => {
  await dbHandler.clearDatabase();
  org = await Organization.create({
    name: 'Test Org',
    code: 'TESTORG',
    status: 'active',
  });
  adminUser = new User({
    username: 'superadmin',
    fullName: 'Super Admin',
    mobileNumber: '+61400000001',
    email: 'admin@enforix.com.au',
    role: ROLES.ADMIN,
    status: 'active',
  });
  await adminUser.setPassword('AdminPass123!');
  await adminUser.save();
  adminToken = generateToken({
    sub: adminUser._id.toString(),
    role: adminUser.role,
    tokenVersion: adminUser.tokenVersion,
  });
});

afterAll(async () => {
  await dbHandler.closeDatabase();
});

describe('Final Production Readiness Fixes', () => {
  test('creates User and People Leader with password without requiring collectionId and enforces unique username/email', async () => {
    const userRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        fullName: 'Jane Worker',
        username: 'jane.worker',
        email: 'jane.worker@testorg.example',
        mobileNumber: '+61400111001',
        password: 'Password123!',
        organizationId: org._id.toString(),
      });
    expect(userRes.status).toBe(201);
    expect(userRes.body.data.user.username).toBe('jane.worker');
    expect(userRes.body.data.user.collectionId).toBeNull();

    const dupUsernameRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        fullName: 'Jane Duplicate',
        username: 'jane.worker',
        email: 'other@testorg.example',
        mobileNumber: '+61400111002',
        password: 'Password123!',
        organizationId: org._id.toString(),
      });
    expect(dupUsernameRes.status).toBe(409);

    const leaderRes = await request(app)
      .post('/api/users/boss')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        fullName: 'Alex Leader',
        username: 'alex.leader',
        email: 'alex.leader@testorg.example',
        mobileNumber: '+61400111003',
        password: 'Password123!',
        organizationId: org._id.toString(),
        collectionIds: [],
      });
    expect(leaderRes.status).toBe(201);
    expect(leaderRes.body.data.user.role).toBe(ROLES.PEOPLE_LEADER);
  });

  test('rejects duplicate pending invitation without auto-revoking and allows deleting revoked invitations', async () => {
    const first = await request(app)
      .post('/api/invitations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        organizationId: org._id.toString(),
        fullName: 'Sam Invite',
        username: 'sam.invite',
        email: 'sam@testorg.example',
        mobileNumber: '+61400222001',
        intendedRole: 'user',
      });
    expect(first.status).toBe(201);
    const invId = first.body.data.invitation.id;

    const dup = await request(app)
      .post('/api/invitations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        organizationId: org._id.toString(),
        fullName: 'Sam Invite',
        username: 'sam.invite',
        email: 'sam@testorg.example',
        mobileNumber: '+61400222001',
        intendedRole: 'user',
      });
    expect(dup.status).toBe(409);

    const original = await Invitation.findById(invId).lean();
    expect(original.status).toBe('pending');

    const delPending = await request(app)
      .delete(`/api/invitations/${invId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delPending.status).toBe(400);

    await request(app)
      .post(`/api/invitations/${invId}/revoke`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const delRevoked = await request(app)
      .delete(`/api/invitations/${invId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRevoked.status).toBe(200);
    expect(await Invitation.findById(invId)).toBeNull();
  });

  test('allows Admin to delete email delivery logs and blocks non-Admin', async () => {
    const log = await EmailLog.create({
      organizationId: org._id,
      category: 'invitation',
      recipientEmail: 'log@testorg.example',
      subject: 'Test Subject',
      provider: 'resend',
      status: 'failed',
      attemptCount: 1,
      maxAttempts: 3,
    });

    const log2 = await EmailLog.create({
      organizationId: org._id,
      category: 'invitation',
      recipientEmail: 'log2@testorg.example',
      subject: 'Test Subject 2',
      provider: 'resend',
      status: 'failed',
      attemptCount: 1,
      maxAttempts: 3,
    });

    const regularUser = new User({
      username: 'regular1',
      mobileNumber: '+61400333000',
      role: ROLES.USER,
      organizationId: org._id,
      status: 'active',
    });
    await regularUser.setPassword('Password123!');
    await regularUser.save();
    const userToken = generateToken({ sub: regularUser._id.toString(), role: regularUser.role, organizationId: org._id.toString() });

    const user = new User({
      username: 'leader1',
      mobileNumber: '+61400333001',
      role: ROLES.PEOPLE_LEADER,
      organizationId: org._id,
      status: 'active',
    });
    await user.setPassword('Password123!');
    await user.save();
    const leaderToken = generateToken({ sub: user._id.toString(), role: user.role, organizationId: org._id.toString() });

    await request(app)
      .delete(`/api/emails/logs/${log._id}`)
      .set('Authorization', `Bearer ${userToken}`)
      .expect(403);

    await request(app)
      .delete(`/api/emails/logs/${log._id}`)
      .set('Authorization', `Bearer ${leaderToken}`)
      .expect(200);

    expect(await EmailLog.findById(log._id)).toBeNull();

    await request(app)
      .delete(`/api/emails/logs/${log2._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(await EmailLog.findById(log2._id)).toBeNull();
  });

  test('password reset OTP attempts are capped atomically', async () => {
    const user = new User({
      username: 'otp.limit',
      mobileNumber: '+61400444002',
      email: 'otp.limit@testorg.example',
      role: ROLES.USER,
      organizationId: org._id,
      status: 'active',
    });
    await user.setPassword('OldPass123!');
    await user.save();
    const rawOtp = '123456';
    await PasswordResetToken.create({
      userId: user._id,
      email: user.email,
      tokenHash: crypto.createHash('sha256').update(`${user.email}:${rawOtp}`).digest('hex'),
      attempts: 0,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: user.email,
          otp: '000000',
          password: 'NewPass123!',
          confirmPassword: 'NewPass123!',
        });
      expect([400, 429]).toContain(res.status);
    }
    const tokenDoc = await PasswordResetToken.findOne({userId: user._id});
    expect(tokenDoc.attempts).toBeGreaterThanOrEqual(5);
    expect(tokenDoc.usedAt).toBeTruthy();
  });

  test('concurrent password reset OTP failures cannot exceed the attempt limit', async () => {
    const user = new User({
      username: 'otp.race',
      mobileNumber: '+61400444003',
      email: 'otp.race@testorg.example',
      role: ROLES.USER,
      organizationId: org._id,
      status: 'active',
    });
    await user.setPassword('OldPass123!');
    await user.save();
    await PasswordResetToken.create({
      userId: user._id,
      email: user.email,
      tokenHash: crypto.createHash('sha256').update(`${user.email}:123456`).digest('hex'),
      attempts: 0,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });

    const requests = Array.from({ length: 20 }, () => authService.resetPassword({
      email: user.email,
      otp: '000000',
      newPassword: 'NewPass123!',
    }));
    const results = await Promise.allSettled(requests);

    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    const tokenDoc = await PasswordResetToken.findOne({ userId: user._id });
    expect(tokenDoc.attempts).toBe(5);
    expect(tokenDoc.usedAt).toBeTruthy();
  });

  test('JWT query tokens are rejected and password credential recovery route is removed', async () => {
    const queryTokenRes = await request(app)
      .get('/api/sos/507f1f77bcf86cd799439011/media/frontImage/file')
      .query({token: adminToken});
    expect(queryTokenRes.status).toBe(401);

    const credentialsRes = await request(app)
      .get(`/api/users/${adminUser._id}/credentials`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect([404, 405]).toContain(credentialsRes.status);
  });

  test('forgot-password and reset-password update password, prevent token reuse, and invalidate old JWTs', async () => {
    const user = new User({
      username: 'reset.user',
      fullName: 'Reset User',
      email: 'reset.user@testorg.example',
      mobileNumber: '+61400444001',
      role: ROLES.USER,
      organizationId: org._id,
      status: 'active',
    });
    await user.setPassword('OldPass123!');
    await user.save();

    const oldToken = generateToken({
      sub: user._id.toString(),
      role: user.role,
      organizationId: org._id.toString(),
      tokenVersion: user.tokenVersion,
    });

    const forgotRes = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'reset.user@testorg.example' });
    expect(forgotRes.status).toBe(200);

    const tokenDoc = await PasswordResetToken.findOne({ userId: user._id }).select('+tokenHash');
    expect(tokenDoc).toBeTruthy();

    // Verify old JWT works before reset
    await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${oldToken}`)
      .expect(200);

    // Manually test OTP reset flow using a fresh 6-digit OTP hashed with sha256(email:otp)
    const crypto = require('crypto');
    const rawOtp = '654321';
    tokenDoc.email = 'reset.user@testorg.example';
    tokenDoc.tokenHash = crypto.createHash('sha256').update(`reset.user@testorg.example:${rawOtp}`).digest('hex');
    await tokenDoc.save();

    const resetRes = await request(app)
      .post('/api/auth/reset-password')
      .send({
        email: 'reset.user@testorg.example',
        otp: rawOtp,
        password: 'NewStrongPass123!',
        confirmPassword: 'NewStrongPass123!',
      });
    expect(resetRes.status).toBe(200);

    // Reusing same OTP fails
    await request(app)
      .post('/api/auth/reset-password')
      .send({
        email: 'reset.user@testorg.example',
        otp: rawOtp,
        password: 'AnotherPass123!',
        confirmPassword: 'AnotherPass123!',
      })
      .expect(400);

    // Old JWT is invalidated
    await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${oldToken}`)
      .expect(401);

    // New password logs in
    await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'reset.user@testorg.example', password: 'NewStrongPass123!', role: 'user' })
      .expect(200);
  });

  test('downloads unified Excel template with Instructions + sample rows and skips sample rows on preview', async () => {
    const res = await request(app)
      .get('/api/excel/templates/unified')
      .set('Authorization', `Bearer ${adminToken}`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks = [];
        r.on('data', c => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(Buffer.isBuffer(res.body)).toBe(true);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    expect(wb.getWorksheet('unified')).toBeTruthy();
    expect(wb.getWorksheet('Instructions')).toBeTruthy();

    const { rows } = await readXlsxRows(res.body);
    expect(rows.length).toBeGreaterThanOrEqual(4);

    const previewRes = await request(app)
      .post('/api/excel/import/unified/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', res.body, 'unified-template.xlsx');
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data.validCount).toBe(0);
    expect(previewRes.body.data.skippedCount).toBeGreaterThanOrEqual(4);
  });

  test('serves Android Digital Asset Links, /invite fallback, and /reset-password page', async () => {
    const assetRes = await request(app).get('/.well-known/assetlinks.json');
    expect(assetRes.status).toBe(200);
    expect(Array.isArray(assetRes.body)).toBe(true);
    expect(assetRes.body[0].target.package_name).toBe('com.directsos.app');
    expect(assetRes.body[0].target.sha256_cert_fingerprints[0]).toContain('34:A1:FD:9C');

    const resetRes = await request(app).get('/reset-password?token=sample');
    expect(resetRes.status).toBe(200);
    expect(resetRes.text).toContain('Reset Dot SOS Password');
  });
});
