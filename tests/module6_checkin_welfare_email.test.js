const request = require('supertest');
const { connect, closeDatabase, clearDatabase } = require('./testUtils/dbHandler');
const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const CheckIn = require('../src/modules/checkins/checkIn.model');
const EmailLog = require('../src/modules/emails/emailLog.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const bcrypt = require('bcryptjs');
const { ROLES } = require('../src/constants/roles');
const { findActiveScheduleWindow } = require('../src/modules/welfare/schedule.util');

describe('Module 6 Backend: Check-In/Out, Welfare Timers & Email Management', () => {
  let orgA;
  let orgB;
  let groupA;
  let adminToken;
  let leaderAToken;
  let userAToken;
  let userA;
  let userB;

  beforeAll(async () => {
    await connect();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  beforeEach(async () => {
    await clearDatabase();

    orgA = await Organization.create({ name: 'Alpha Care', code: 'ALPHA6', status: 'active', timezone: 'Australia/Melbourne' });
    orgB = await Organization.create({ name: 'Beta Care', code: 'BETA6', status: 'active', timezone: 'Australia/Melbourne' });
    groupA = await Collection.create({ name: 'Field Team', type: 'workers', organizationId: orgA._id, emergencyCallNumber: '+61400111222' });

    const pw = await bcrypt.hash('StrongPass123!', 10);
    await User.create({
      username: 'superadmin6',
      email: 'admin6@enforix.local',
      mobileNumber: '+61400000001',
      passwordHash: pw,
      role: ROLES.ADMIN,
      status: 'active',
    });
    await User.create({
      username: 'leader6a',
      email: 'leader6a@alpha.local',
      mobileNumber: '+61400000002',
      passwordHash: pw,
      role: ROLES.PEOPLE_LEADER,
      organizationId: orgA._id,
      status: 'active',
    });
    userA = await User.create({
      username: 'user6a',
      email: 'user6a@alpha.local',
      mobileNumber: '+61400000003',
      passwordHash: pw,
      role: ROLES.USER,
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'user' }],
      status: 'active',
    });
    userB = await User.create({
      username: 'user6b',
      email: 'user6b@beta.local',
      mobileNumber: '+61400000004',
      passwordHash: pw,
      role: ROLES.USER,
      organizationId: orgB._id,
      status: 'active',
    });

    const [aLogin, lLogin, uLogin] = await Promise.all([
      request(app).post('/api/auth/login').send({ identifier: 'superadmin6', password: 'StrongPass123!', role: ROLES.ADMIN }),
      request(app).post('/api/auth/login').send({ identifier: 'leader6a', password: 'StrongPass123!', role: ROLES.PEOPLE_LEADER }),
      request(app).post('/api/auth/login').send({ identifier: 'user6a', password: 'StrongPass123!', role: ROLES.USER }),
    ]);
    adminToken = aLogin.body.data.token;
    leaderAToken = lLogin.body.data.token;
    userAToken = uLogin.body.data.token;
  });

  test('Check-In/Out records sync with dashboard and People Leader has org-wide access', async () => {
    const ciRes = await request(app)
      .post('/api/check-ins')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        location: { latitude: -37.8136, longitude: 144.9631, address: 'Melbourne CBD' },
        idempotencyKey: 'mod6-ci-1',
      });
    expect(ciRes.status).toBe(201);

    const coRes = await request(app)
      .post('/api/check-ins/check-out')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        location: { latitude: -37.815, longitude: 144.965, address: 'Flinders St' },
        idempotencyKey: 'mod6-co-1',
      });
    expect(coRes.status).toBe(200);
    expect(coRes.body.data.checkIn.checkInAt).toBeTruthy();
    expect(coRes.body.data.checkIn.checkOutAt).toBeTruthy();

    // People Leader with no group assigned still sees org-wide check-ins
    const listRes = await request(app)
      .get('/api/check-ins')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.checkIns).toHaveLength(1);
    expect(listRes.body.data.checkIns[0].organizationId.name).toBe('Alpha Care');

    const dashRes = await request(app)
      .get('/api/reports/dashboard-analytics')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.data.analytics.safety.checkInTotal).toBe(1);
  });

  test('Welfare Timer supports Weekdays Daytime, Weekdays After-hours overnight, and Weekends 24h', () => {
    const monDay = new Date('2027-01-04T00:00:00.000Z'); // 11:00 AM AEDT (Monday)
    expect(findActiveScheduleWindow({
      now: monDay,
      timeZone: 'Australia/Melbourne',
      type: 'weekdays_daytime',
      groupWorkingHours: { start: '08:00', end: '17:00' },
      memberWorkingHours: { start: '08:00', end: '17:00' },
    })).toBeTruthy();

    const monNight = new Date('2027-01-04T12:00:00.000Z'); // 11:00 PM AEDT (Monday)
    expect(findActiveScheduleWindow({
      now: monNight,
      timeZone: 'Australia/Melbourne',
      type: 'weekdays_afterhours',
      groupWorkingHours: { start: '17:00', end: '08:00' },
      memberWorkingHours: { start: '17:00', end: '08:00' },
    })).toBeTruthy();

    const satAfternoon = new Date('2027-01-02T03:00:00.000Z'); // 2:00 PM AEDT (Saturday)
    expect(findActiveScheduleWindow({
      now: satAfternoon,
      timeZone: 'Australia/Melbourne',
      type: 'weekends_24h',
      groupWorkingHours: { start: '00:00', end: '23:59' },
      memberWorkingHours: { start: '00:00', end: '23:59' },
    })).toBeTruthy();
  });

  test('Email recipients tabs, preview without groups, and People Leader log deletion with audit', async () => {
    const recipRes = await request(app)
      .get('/api/emails/recipients')
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(recipRes.status).toBe(200);
    expect(recipRes.body.data.counts.users).toBe(1);
    expect(recipRes.body.data.counts.peopleLeaders).toBe(1);
    expect(recipRes.body.data.users.every((u) => u.email !== userB.email)).toBe(true);

    // Preview works even when leader has no assigned groups, and creates 0 EmailLogs
    const previewRes = await request(app)
      .post('/api/emails/broadcasts/preview')
      .set('Authorization', `Bearer ${leaderAToken}`)
      .send({ subject: 'Safety Notice', message: 'Check in safely.' });
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data.recipientCount).toBe(1);
    expect(await EmailLog.countDocuments({})).toBe(0);

    const logA = await EmailLog.create({
      organizationId: orgA._id,
      category: 'broadcast',
      recipientEmail: userA.email,
      subject: 'Org A Notice',
      status: 'sent',
      provider: 'smtp',
    });
    const logB = await EmailLog.create({
      organizationId: orgB._id,
      category: 'broadcast',
      recipientEmail: userB.email,
      subject: 'Org B Notice',
      status: 'sent',
      provider: 'smtp',
    });

    const userDel = await request(app)
      .delete(`/api/emails/logs/${logA._id}`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(userDel.status).toBe(403);

    const crossDel = await request(app)
      .delete(`/api/emails/logs/${logB._id}`)
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(crossDel.status).toBe(403);

    const okDel = await request(app)
      .delete(`/api/emails/logs/${logA._id}`)
      .set('Authorization', `Bearer ${leaderAToken}`);
    expect(okDel.status).toBe(200);
    expect(await EmailLog.findById(logA._id)).toBeNull();
    const audit = await AuditLog.findOne({ action: 'email_log.delete', targetId: logA._id }).lean();
    expect(audit).toBeTruthy();

    const adminRecip = await request(app)
      .get('/api/emails/recipients')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRecip.status).toBe(200);
    expect(adminRecip.body.data.counts.users).toBe(2);
  });
});
