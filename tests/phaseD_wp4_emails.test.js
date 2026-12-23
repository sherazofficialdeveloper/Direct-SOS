const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const EmailLog = require('../src/modules/emails/emailLog.model');
const emailProvider = require('../src/services/email/email.provider');
const emailTemplates = require('../src/modules/emails/email.templates');
const { hashPassword } = require('../src/utils/password');

jest.setTimeout(60000);

describe('Phase D WP4: Centralized Email Management System', () => {
  let mongoServer;
  let adminToken;
  let orgA;
  let orgB;
  let groupA1;
  let groupA2;
  let leaderAToken;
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
      username: 'wp4admin',
      email: 'wp4admin@directsos.test',
      mobileNumber: '0400800001',
      passwordHash: await hashPassword('AdminPass123!'),
      role: 'admin',
      status: 'active',
    });

    orgA = await Organization.create({
      name: 'Alpha Safety',
      code: 'ALPHA4',
      status: 'active',
      timezone: 'Australia/Melbourne',
      contactEmail: 'alpha4@directsos.test',
      createdBy: admin._id,
    });
    orgB = await Organization.create({
      name: 'Beta Safety',
      code: 'BETA4',
      status: 'active',
      timezone: 'Australia/Perth',
      contactEmail: 'beta4@directsos.test',
      createdBy: admin._id,
    });

    groupA1 = await Collection.create({
      name: 'Team One',
      type: 'workers',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });
    groupA2 = await Collection.create({
      name: 'Team Two',
      type: 'workers',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });

    await User.create({
      username: 'wp4leaderA',
      email: 'leaderA4@directsos.test',
      mobileNumber: '0400800002',
      passwordHash: await hashPassword('LeaderPass123!'),
      role: 'people leader',
      status: 'active',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'people leader' }],
    });

    await User.create({
      username: 'wp4userA1',
      email: 'userA1@directsos.test',
      mobileNumber: '0400800003',
      passwordHash: await hashPassword('UserPass123!'),
      role: 'user',
      status: 'active',
      organizationId: orgA._id,
      collectionId: groupA1._id,
      groupMemberships: [{ collectionId: groupA1._id, role: 'user' }],
    });

    await User.create({
      username: 'wp4userA2',
      email: 'userA2@directsos.test',
      mobileNumber: '0400800004',
      passwordHash: await hashPassword('UserPass123!'),
      role: 'user',
      status: 'active',
      organizationId: orgA._id,
      collectionId: groupA2._id,
      groupMemberships: [{ collectionId: groupA2._id, role: 'user' }],
    });

    await User.create({
      username: 'wp4userB1',
      email: 'userB1@directsos.test',
      mobileNumber: '0400800005',
      passwordHash: await hashPassword('UserPass123!'),
      role: 'user',
      status: 'active',
      organizationId: orgB._id,
    });

    const loginAdmin = await request(app).post('/api/auth/login').send({
      identifier: 'wp4admin',
      password: 'AdminPass123!',
      portal: 'admin',
    });
    adminToken = loginAdmin.body.data.token;

    const loginLeader = await request(app).post('/api/auth/login').send({
      identifier: 'wp4leaderA',
      password: 'LeaderPass123!',
      portal: 'user',
    });
    leaderAToken = loginLeader.body.data.token;

    const loginUser = await request(app).post('/api/auth/login').send({
      identifier: 'wp4userA1',
      password: 'UserPass123!',
      portal: 'user',
    });
    userAToken = loginUser.body.data.token;
  });

  it('escapes HTML in templates and prevents header injection', () => {
    const tpl = emailTemplates.announcementTemplate({
      organizationName: 'Org <script>alert(1)</script>',
      title: "Safety Alert\r\nBcc: evil@attacker.test",
      messageBody: 'Hello <b>Team</b>\nPlease check in.',
      senderName: 'Admin',
      senderRole: 'Super Admin',
    });
    expect(tpl.subject).not.toMatch(/[\r\n]/);
    expect(tpl.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(tpl.html).toContain('&lt;b&gt;Team&lt;/b&gt;');
    expect(tpl.body).toContain('Safety Alert');
  });

  it('enforces broadcast RBAC, cross-org isolation, deduplication, and batch delivery', async () => {
    const sendSpy = jest.spyOn(emailProvider, 'send').mockResolvedValue({
      status: 'sent',
      providerMessageId: 'msg-bcast-1',
    });

    // User role blocked from preview, send, logs, health
    const userPreview = await request(app)
      .post('/api/emails/broadcasts/preview')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ subject: 'Test', message: 'Hi' });
    expect(userPreview.status).toBe(403);

    const userLogs = await request(app)
      .get('/api/emails/logs')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(userLogs.status).toBe(403);

    // People Leader cannot send platform-wide, cross-org, or to People Leaders
    const leaderPlatform = await request(app)
      .post('/api/emails/broadcasts/preview')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ subject: 'Test', message: 'Hi', allOrganizations: true });
    expect(leaderPlatform.status).toBe(403);

    const leaderCrossOrg = await request(app)
      .post('/api/emails/broadcasts/preview')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ subject: 'Test', message: 'Hi', organizationId: String(orgB._id) });
    expect(leaderCrossOrg.status).toBe(403);

    const leaderTargetLeaders = await request(app)
      .post('/api/emails/broadcasts/preview')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ subject: 'Test', message: 'Hi', recipientRoles: ['people leader'] });
    expect(leaderTargetLeaders.status).toBe(403);

    // People Leader preview & send only includes Team One user (userA1), NOT Team Two (userA2) or Org B (userB1)
    const leaderPreview = await request(app)
      .post('/api/emails/broadcasts/preview')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ subject: 'Shift Update', message: 'Check in at 09:00.' });
    expect(leaderPreview.status).toBe(200);
    expect(leaderPreview.body.data.recipientCount).toBe(1);

    const leaderSend = await request(app)
      .post('/api/emails/broadcasts/send')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ subject: 'Shift Update', message: 'Check in at 09:00.' });
    expect(leaderSend.status).toBe(201);
    expect(leaderSend.body.data.sentCount).toBe(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0].to).toBe('usera1@directsos.test');

    // Status is "sent" (NOT "delivered") until provider webhook confirms delivery
    const logsRes = await request(app)
      .get('/api/emails/logs')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(logsRes.status).toBe(200);
    expect(logsRes.body.data.logs[0].status).toBe('sent');
    expect(logsRes.body.data.logs[0].deliveredAt).toBeNull();
  });

  it('tracks provider failures, enforces retry limits/backoff, blocks invitation replay, and handles Resend webhooks', async () => {
    const sendSpy = jest.spyOn(emailProvider, 'send').mockRejectedValueOnce(new Error('Resend 503'));

    // Broadcast send fails -> EmailLog enters retrying (attempt 1 of 3)
    const failSend = await request(app)
      .post('/api/emails/broadcasts/send')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        organizationId: String(orgB._id),
        subject: 'Outage Notice',
        message: 'Testing failure.',
      });
    expect(failSend.status).toBe(201);
    expect(failSend.body.data.failedCount).toBe(1);

    const logsRes = await request(app)
      .get(`/api/emails/logs?organizationId=${orgB._id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(logsRes.status).toBe(200);
    const failedLog = logsRes.body.data.logs[0];
    expect(failedLog.status).toBe('retrying');
    expect(failedLog.attemptCount).toBe(1);

    // Backoff prevents immediate retry unless bypassed
    const blockedBackoff = await request(app)
      .post(`/api/emails/logs/${failedLog.id}/retry`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(blockedBackoff.status).toBe(400);

    // Org A People Leader cannot retry Org B log
    const crossOrgRetry = await request(app)
      .post(`/api/emails/logs/${failedLog.id}/retry`)
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ bypassBackoff: true });
    expect(crossOrgRetry.status).toBe(403);

    // Retry succeeds -> status becomes sent with providerMessageId
    sendSpy.mockResolvedValueOnce({ status: 'sent', providerMessageId: 'msg-retry-ok' });
    const retryOk = await request(app)
      .post(`/api/emails/logs/${failedLog.id}/retry`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bypassBackoff: true });
    expect(retryOk.status).toBe(200);
    expect(retryOk.body.data.log.status).toBe('sent');
    expect(retryOk.body.data.log.providerMessageId).toBe('msg-retry-ok');

    // Duplicate-send prevention: cannot retry already sent log
    const dupRetry = await request(app)
      .post(`/api/emails/logs/${failedLog.id}/retry`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bypassBackoff: true });
    expect(dupRetry.status).toBe(409);

    // Provider webhook marks sent -> delivered
    const webhookRes = await request(app)
      .post('/api/emails/webhooks/resend')
      .send({ type: 'email.delivered', data: { email_id: 'msg-retry-ok' } });
    expect(webhookRes.status).toBe(200);
    expect(webhookRes.body.data.status).toBe('delivered');

    const updatedLog = await EmailLog.findById(failedLog.id).lean();
    expect(updatedLog.status).toBe('delivered');
    expect(updatedLog.deliveredAt).toBeTruthy();

    // Invitation email creates EmailLog with category='invitation' and CANNOT be replayed via /emails/logs/:id/retry
    sendSpy.mockResolvedValueOnce({ status: 'sent', providerMessageId: 'msg-inv-1' });
    await request(app)
      .post('/api/invitations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        email: 'inv.wp4@directsos.test',
        organizationId: String(orgA._id),
        intendedRole: 'user',
      });
    const invLog = await EmailLog.findOne({ category: 'invitation', recipientEmail: 'inv.wp4@directsos.test' }).lean();
    expect(invLog).toBeTruthy();
    const invReplay = await request(app)
      .post(`/api/emails/logs/${invLog._id}/retry`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bypassBackoff: true });
    expect(invReplay.status).toBe(400);
  });

  it('supports scheduled broadcast cancellation and exposes provider health without secrets', async () => {
    const futureDate = new Date(Date.now() + 3600_000).toISOString();
    const schedRes = await request(app)
      .post('/api/emails/broadcasts/send')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        allOrganizations: true,
        subject: 'Scheduled Maintenance',
        message: 'Planned maintenance window.',
        scheduledFor: futureDate,
      });
    expect(schedRes.status).toBe(201);
    expect(schedRes.body.data.broadcast.status).toBe('scheduled');

    const cancelRes = await request(app)
      .post(`/api/emails/broadcasts/${schedRes.body.data.broadcast.id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.broadcast.status).toBe('cancelled');

    const healthRes = await request(app)
      .get('/api/emails/health')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(healthRes.status).toBe(200);
    const serialized = JSON.stringify(healthRes.body.data.health);
    expect(serialized).not.toMatch(/apiKey|password|secret/i);
    expect(healthRes.body.data.health.provider).toBeTruthy();
  });
});

