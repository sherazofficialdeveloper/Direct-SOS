const request = require('supertest');
const ExcelJS = require('exceljs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Invitation = require('../src/modules/invitations/invitation.model');
const MonthlyReport = require('../src/modules/reports/monthlyReport.model');
const Sos = require('../src/modules/sos/sos.model');
const emailProvider = require('../src/services/email/email.provider');
const monthlyReportService = require('../src/modules/reports/monthlyReport.service');
const schedulerService = require('../src/modules/scheduler/scheduler.service');
const { sanitizeExcelCell, buildWorkbookBuffer } = require('../src/modules/excel/excel.util');
const { hashPassword } = require('../src/utils/password');

jest.setTimeout(60000);

describe('Phase D WP3: Invitations, Excel .xlsx Import/Export & Monthly Reports', () => {
  let mongoServer;
  let adminToken;
  let orgA;
  let orgB;
  let groupA1;
  let groupA2;
  let leaderA;
  let leaderAToken;
  let userA;
  let userAToken;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  beforeEach(async () => {
    const collections = await mongoose.connection.db.collections();
    for (const c of collections) {
      // eslint-disable-next-line no-await-in-loop
      await c.deleteMany({});
    }
    jest.restoreAllMocks();

    const admin = await User.create({
      username: 'wp3admin',
      email: 'wp3admin@directsos.test',
      mobileNumber: '0400900001',
      passwordHash: await hashPassword('AdminPass123!'),
      role: 'admin',
      status: 'active',
    });

    orgA = await Organization.create({
      name: 'Org Alpha',
      code: 'ALPHA',
      status: 'active',
      timezone: 'Australia/Melbourne',
      contactEmail: 'alpha-safety@directsos.test',
      createdBy: admin._id,
    });
    orgB = await Organization.create({
      name: 'Org Beta',
      code: 'BETA',
      status: 'active',
      timezone: 'Australia/Perth',
      contactEmail: 'beta-safety@directsos.test',
      createdBy: admin._id,
    });

    groupA1 = await Collection.create({
      name: 'Alpha Team 1',
      type: 'workers',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });
    groupA2 = await Collection.create({
      name: 'Alpha Team 2',
      type: 'workers',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });

    leaderA = await User.create({
      username: 'wp3leaderA',
      email: 'leaderA@directsos.test',
      mobileNumber: '0400900002',
      passwordHash: await hashPassword('LeaderPass123!'),
      role: 'people leader',
      status: 'active',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'people leader' }],
    });

    userA = await User.create({
      username: 'wp3userA',
      email: 'userA@directsos.test',
      mobileNumber: '0400900003',
      passwordHash: await hashPassword('UserPass123!'),
      role: 'user',
      status: 'active',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'user' }],
    });

    const loginAdmin = await request(app).post('/api/auth/login').send({
      identifier: 'wp3admin',
      password: 'AdminPass123!',
      portal: 'admin',
    });
    adminToken = loginAdmin.body.data.token;

    const loginLeader = await request(app).post('/api/auth/login').send({
      identifier: 'wp3leaderA',
      password: 'LeaderPass123!',
      portal: 'user',
    });
    leaderAToken = loginLeader.body.data.token;

    const loginUser = await request(app).post('/api/auth/login').send({
      identifier: 'wp3userA',
      password: 'UserPass123!',
      portal: 'user',
    });
    userAToken = loginUser.body.data.token;
  });

  function extractTokenFromEmailCall(sendSpy, callIndex = 0) {
    const emailArg = sendSpy.mock.calls[callIndex]?.[0];
    const match = /token=([A-Za-z0-9_-]+)/.exec(emailArg?.body || '');
    return match ? decodeURIComponent(match[1]) : null;
  }

  describe('Invitations & Platform-Specific Activation', () => {
    it('creates, verifies, and activates a User invitation on mobile only (rejects web activation & replay)', async () => {
      const sendSpy = jest.spyOn(emailProvider, 'send').mockResolvedValue({
        status: 'sent',
        providerMessageId: 'msg-1',
      });

      const createRes = await request(app)
        .post('/api/invitations')
        .set('Authorization', `Bearer ${leaderAToken}`)
        .send({
          email: 'new.worker@directsos.test',
          fullName: 'New Worker',
          mobileNumber: '0411222333',
          intendedRole: 'user',
          groupIds: [String(groupA1._id)],
        });

      expect(createRes.status).toBe(201);
      expect(createRes.body.data.invitation.deliveryStatus).toBe('sent');
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const emailPayload = sendSpy.mock.calls[0][0];
      expect(emailPayload.body).not.toMatch(/password:/i);
      expect(emailPayload.body).toContain('72 hours');

      const rawToken = extractTokenFromEmailCall(sendSpy, 0);
      expect(rawToken).toBeTruthy();

      // Verify token returns mobileOnly: true and does not leak tokenHash
      const verifyRes = await request(app).get('/api/invitations/verify').query({ token: rawToken });
      expect(verifyRes.status).toBe(200);
      expect(verifyRes.body.data.mobileOnly).toBe(true);
      expect(verifyRes.body.data.organizationName).toBe('Org Alpha');

      // Web password creation MUST be blocked for USER role
      const webAcceptRes = await request(app).post('/api/invitations/accept').send({
        token: rawToken,
        password: 'MyStrongPassword1!',
        clientPlatform: 'web',
      });
      expect(webAcceptRes.status).toBe(403);

      // Mobile app activation succeeds
      const mobileAcceptRes = await request(app).post('/api/invitations/accept').send({
        token: rawToken,
        password: 'MyStrongPassword1!',
        clientPlatform: 'android',
      });
      expect(mobileAcceptRes.status).toBe(200);
      expect(mobileAcceptRes.body.data.user.role).toBe('user');

      // Single-use replay rejected
      const replayRes = await request(app).post('/api/invitations/accept').send({
        token: rawToken,
        password: 'MyStrongPassword1!',
        clientPlatform: 'android',
      });
      expect(replayRes.status).toBe(409);
    });

    it('invalidates old token on resend, rejects expired/revoked tokens, and enforces RBAC & tenant isolation', async () => {
      const sendSpy = jest.spyOn(emailProvider, 'send').mockResolvedValue({ status: 'sent', providerMessageId: 'm1' });

      // People Leader cannot invite People Leader or Admin, nor cross-org
      const leaderForbiddenRole = await request(app)
        .post('/api/invitations')
        .set('Authorization', `Bearer ${leaderAToken}`)
        .send({ email: 'bad@directsos.test', intendedRole: 'people leader' });
      expect(leaderForbiddenRole.status).toBe(403);

      const leaderCrossOrg = await request(app)
        .post('/api/invitations')
        .set('Authorization', `Bearer ${leaderAToken}`)
        .send({ email: 'bad2@directsos.test', organizationId: String(orgB._id), intendedRole: 'user' });
      expect(leaderCrossOrg.status).toBe(403);

      const adminInviteAdmin = await request(app)
        .post('/api/invitations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email: 'bad3@directsos.test', organizationId: String(orgA._id), intendedRole: 'admin' });
      expect(adminInviteAdmin.status).toBe(403);

      const userForbidden = await request(app)
        .post('/api/invitations')
        .set('Authorization', `Bearer ${userAToken}`)
        .send({ email: 'bad4@directsos.test', intendedRole: 'user' });
      expect(userForbidden.status).toBe(403);

      // Valid invitation + resend invalidates old token
      const createRes = await request(app)
        .post('/api/invitations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          email: 'pl.invite@directsos.test',
          fullName: 'Invited Leader',
          organizationId: String(orgA._id),
          intendedRole: 'people leader',
          groupIds: [String(groupA1._id)],
        });
      expect(createRes.status).toBe(201);
      const oldToken = extractTokenFromEmailCall(sendSpy, 0);
      const invId = createRes.body.data.invitation.id;

      const resendRes = await request(app)
        .post(`/api/invitations/${invId}/resend`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(resendRes.status).toBe(200);
      const newToken = extractTokenFromEmailCall(sendSpy, 1);
      expect(newToken).not.toBe(oldToken);

      const oldVerify = await request(app).get('/api/invitations/verify').query({ token: oldToken });
      expect(oldVerify.status).toBe(404);

      const newVerify = await request(app).get('/api/invitations/verify').query({ token: newToken });
      expect(newVerify.status).toBe(200);

      // Revoke prevents acceptance
      const revokeRes = await request(app)
        .post(`/api/invitations/${invId}/revoke`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(revokeRes.status).toBe(200);

      const revokedVerify = await request(app).get('/api/invitations/verify').query({ token: newToken });
      expect(revokedVerify.status).toBe(400);

      // Expired invitation rejected
      const expRes = await request(app)
        .post('/api/invitations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email: 'exp@directsos.test', organizationId: String(orgA._id), intendedRole: 'user' });
      const expToken = extractTokenFromEmailCall(sendSpy, 2);
      await Invitation.updateOne({ _id: expRes.body.data.invitation.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

      const expVerify = await request(app).get('/api/invitations/verify').query({ token: expToken });
      expect(expVerify.status).toBe(400);
      expect(expVerify.body.message).toMatch(/expired/i);
    });
  });

  describe('Excel .xlsx Import, Export & Security', () => {
    it('exports genuine .xlsx with formula injection protection and enforces role restrictions', async () => {
      await User.create({
        username: '=CMD("calc")',
        email: 'formula@directsos.test',
        mobileNumber: '0499888777',
        passwordHash: await hashPassword('UserPass123!'),
        role: 'user',
        status: 'active',
        organizationId: orgA._id,
        collectionId: groupA1._id,
      });

      expect(sanitizeExcelCell('=1+1')).toBe("'=1+1");
      expect(sanitizeExcelCell('+SUM(A1)')).toBe("'+SUM(A1)");
      expect(sanitizeExcelCell('-2+3')).toBe("'-2+3");
      expect(sanitizeExcelCell('@IMPORT')).toBe("'@IMPORT");
      expect(sanitizeExcelCell(' \t=IMPORT')).toBe("' \t=IMPORT");
      expect(sanitizeExcelCell('\u0000@IMPORT')).toBe("'\u0000@IMPORT");

      // User role blocked
      const userExport = await request(app)
        .get('/api/excel/export/users')
        .set('Authorization', `Bearer ${userAToken}`);
      expect(userExport.status).toBe(403);

      // People Leader blocked from exporting organizations
      const leaderOrgExport = await request(app)
        .get('/api/excel/export/organizations')
        .set('Authorization', `Bearer ${leaderAToken}`);
      expect(leaderOrgExport.status).toBe(403);

      // Super Admin export returns genuine .xlsx readable by ExcelJS with sanitized cell
      const adminExport = await request(app)
        .get(`/api/excel/export/users?organizationId=${orgA._id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });

      expect(adminExport.status).toBe(200);
      expect(adminExport.headers['content-type']).toContain('spreadsheetml.sheet');

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(adminExport.body);
      const sheet = wb.worksheets[0];
      const exportedNames = [];
      sheet.eachRow((row, idx) => {
        if (idx > 1) exportedNames.push(row.getCell(2).value);
      });
      expect(exportedNames).toContain("'=CMD(\"calc\")");
    });

    it('previews and commits partial-valid .xlsx user imports, rejects missing columns & invalid files, and enforces tenant isolation', async () => {
      jest.spyOn(emailProvider, 'send').mockResolvedValue({ status: 'sent', providerMessageId: 'm-xlsx' });

      // Invalid non-xlsx file rejected
      const badFileRes = await request(app)
        .post('/api/excel/import/users/preview')
        .set('Authorization', `Bearer ${adminToken}`)
        .attach('file', Buffer.from('a,b\n1,2'), { filename: 'bad.csv', contentType: 'text/csv' });
      expect(badFileRes.status).toBe(400);

      // Missing required columns rejected
      const missingColsBuf = await buildWorkbookBuffer([
        {
          name: 'users',
          columns: [{ header: 'email', key: 'email' }],
          rows: [{ email: 'only@directsos.test' }],
        },
      ]);
      const missingColsRes = await request(app)
        .post('/api/excel/import/users/preview')
        .set('Authorization', `Bearer ${adminToken}`)
        .attach('file', missingColsBuf, {
          filename: 'missing.xlsx',
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });
      expect(missingColsRes.status).toBe(400);

      // Partial row failures + duplicate detection + valid row import
      const mixedBuf = await buildWorkbookBuffer([
        {
          name: 'users',
          columns: [
            { header: 'email', key: 'email' },
            { header: 'fullName', key: 'fullName' },
            { header: 'mobileNumber', key: 'mobileNumber' },
            { header: 'organizationCode', key: 'organizationCode' },
            { header: 'groupNames', key: 'groupNames' },
          ],
          rows: [
            {
              email: 'good.import@directsos.test',
              fullName: 'Good Import',
              mobileNumber: '0411000111',
              organizationCode: 'ALPHA',
              groupNames: 'Alpha Team 1',
            },
            {
              email: 'userA@directsos.test', // duplicate existing user -> skipped
              fullName: 'Dup User',
              mobileNumber: '0411000112',
              organizationCode: 'ALPHA',
              groupNames: 'Alpha Team 1',
            },
            {
              email: 'bad-email', // invalid -> failed
              fullName: 'Bad Email',
              mobileNumber: '0411000113',
              organizationCode: 'ALPHA',
              groupNames: 'Alpha Team 1',
            },
          ],
        },
      ]);

      const commitRes = await request(app)
        .post('/api/excel/import/users/commit')
        .set('Authorization', `Bearer ${leaderAToken}`)
        .attach('file', mixedBuf, {
          filename: 'users.xlsx',
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });

      expect(commitRes.status).toBe(200);
      expect(commitRes.body.data.createdCount).toBe(1);
      expect(commitRes.body.data.skippedCount).toBe(1);
      expect(commitRes.body.data.failedCount).toBe(1);

      // People Leader cannot import into unauthorized group (Alpha Team 2)
      const crossGroupBuf = await buildWorkbookBuffer([
        {
          name: 'users',
          columns: [
            { header: 'email', key: 'email' },
            { header: 'fullName', key: 'fullName' },
            { header: 'mobileNumber', key: 'mobileNumber' },
            { header: 'organizationCode', key: 'organizationCode' },
            { header: 'groupNames', key: 'groupNames' },
          ],
          rows: [
            {
              email: 'unauth.group@directsos.test',
              fullName: 'Unauth Group',
              mobileNumber: '0411000114',
              organizationCode: 'ALPHA',
              groupNames: 'Alpha Team 2',
            },
          ],
        },
      ]);

      const crossGroupRes = await request(app)
        .post('/api/excel/import/users/commit')
        .set('Authorization', `Bearer ${leaderAToken}`)
        .attach('file', crossGroupBuf, {
          filename: 'cross.xlsx',
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });
      expect(crossGroupRes.status).toBe(200);
      expect(crossGroupRes.body.data.createdCount).toBe(0);
      expect(crossGroupRes.body.data.failedCount).toBe(1);
    });
  });

  describe('Automated Monthly Reports & Scheduler Recovery', () => {
    it('computes previous month in org timezone, enforces idempotency, isolates leader groups, and handles email failure + retry', async () => {
      // Seed SOS in previous calendar month (2026-10-15 UTC)
      await Sos.create({
        userId: userA._id,
        organizationId: orgA._id,
        collectionId: groupA1._id,
        type: 'primary',
        status: 'active',
        emergencyMessage: 'Test SOS alert',
        emergencyToken: 'wp3-test-sos-token-1',
        location: { latitude: -37.81, longitude: 144.96 },
        createdAt: new Date('2026-10-15T12:00:00Z'),
      });

      // Invalid timezone throws explicit CONFIG_ERROR
      expect(() => monthlyReportService.validateOrganizationTimezone('')).toThrow(/CONFIG_ERROR/);
      expect(() => monthlyReportService.validateOrganizationTimezone('Mars/Olympus')).toThrow(/CONFIG_ERROR/);

      // Email fails on first run — report must STILL be generated and downloadable
      const failEmailSpy = jest.spyOn(emailProvider, 'send').mockRejectedValue(new Error('SMTP timeout'));

      // 2026-11-01 08:05 Australia/Melbourne (AEDT = UTC+11 => 2026-10-31T21:05:00Z)
      const dueTime = new Date('2026-10-31T21:05:00Z');
      schedulerService.registerPeriodicHook('monthly-test', (now) => monthlyReportService.runScheduledMonthlyReports(now), 0);
      const summary1 = await monthlyReportService.runScheduledMonthlyReports(dueTime);
      expect(summary1.generated).toBeGreaterThanOrEqual(2); // orgA + leaderA

      // Idempotency: second run for same period creates 0 duplicates
      const summary2 = await monthlyReportService.runScheduledMonthlyReports(dueTime);
      expect(summary2.generated).toBe(0);

      const leaderReportsRes = await request(app)
        .get('/api/reports/monthly')
        .set('Authorization', `Bearer ${leaderAToken}`);
      expect(leaderReportsRes.status).toBe(200);
      expect(leaderReportsRes.body.data.reports.length).toBe(1);
      const leaderReport = leaderReportsRes.body.data.reports[0];
      expect(leaderReport.periodKey).toBe('2026-10');
      expect(leaderReport.status).toBe('generated');
      expect(leaderReport.deliveryStatus).toBe('failed');
      expect(leaderReport.metricsSnapshot.primarySos).toBe(1);

      // Retry email delivery succeeds independently
      failEmailSpy.mockRestore();
      jest.spyOn(emailProvider, 'send').mockResolvedValue({ status: 'sent', providerMessageId: 'retry-1' });
      const retryRes = await request(app)
        .post(`/api/reports/monthly/${leaderReport.id}/retry-delivery`)
        .set('Authorization', `Bearer ${leaderAToken}`);
      expect(retryRes.status).toBe(200);
      expect(retryRes.body.data.report.deliveryStatus).toBe('sent');

      // Download .xlsx and verify Leader workbook only contains authorized group sheet ("Alpha Team 1"), NOT "Alpha Team 2"
      const downloadRes = await request(app)
        .get(`/api/reports/monthly/${leaderReport.id}/download`)
        .set('Authorization', `Bearer ${leaderAToken}`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(downloadRes.status).toBe(200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(downloadRes.body);
      const sheetNames = wb.worksheets.map((ws) => ws.name);
      expect(sheetNames).toContain('Summary');
      expect(sheetNames).toContain('Alpha Team 1');
      expect(sheetNames).not.toContain('Alpha Team 2');

      // Cross-organization isolation: Org B leader cannot download Org A report
      const leaderB = await User.create({
        username: 'wp3leaderB',
        email: 'leaderB@directsos.test',
        mobileNumber: '0400900099',
        passwordHash: await hashPassword('LeaderPass123!'),
        role: 'people leader',
        status: 'active',
        organizationId: orgB._id,
      });
      const loginLeaderB = await request(app).post('/api/auth/login').send({
        identifier: leaderB.username,
        password: 'LeaderPass123!',
        portal: 'user',
      });
      const crossDownload = await request(app)
        .get(`/api/reports/monthly/${leaderReport.id}/download`)
        .set('Authorization', `Bearer ${loginLeaderB.body.data.token}`);
      expect(crossDownload.status).toBe(403);

      // Verify MonthlyReport collection count didn't duplicate
      const totalOrgAReports = await MonthlyReport.countDocuments({ organizationId: orgA._id, periodKey: '2026-10' });
      expect(totalOrgAReports).toBe(2); // 1 org-wide + 1 leaderA
    });
  });
});

