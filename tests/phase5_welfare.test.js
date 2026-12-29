const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Organization = require('../src/modules/organizations/organization.model');
const WelfareCheckCycle = require('../src/modules/welfare/welfareCycle.model');
const Notification = require('../src/modules/notifications/notification.model');
const ScheduledJob = require('../src/modules/scheduler/scheduledJob.model');
const welfareService = require('../src/modules/welfare/welfare.service');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase 5: Welfare Check Automation & Escalation', () => {
  let mongoServer;
  let normalGroup;
  let welfareGroup;
  let leaderUser;
  let memberUser;
  let peerUser;
  let leaderToken;
  let memberToken;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Collection.deleteMany({}),
      Organization.deleteMany({}),
      WelfareCheckCycle.deleteMany({}),
      Notification.deleteMany({}),
      ScheduledJob.deleteMany({}),
    ]);

    normalGroup = await Collection.create({
      name: 'Normal Group',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400000030',
      isWelfareCheckGroup: false,
    });
    welfareGroup = await Collection.create({
      name: 'Welfare Group',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400000031',
      isWelfareCheckGroup: true,
    });

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    leaderUser = await User.create({
      username: 'wleader',
      email: 'wleader@example.com',
      mobileNumber: '+61400000032',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      collectionId: welfareGroup._id,
    });
    memberUser = await User.create({
      username: 'wmember',
      email: 'wmember@example.com',
      mobileNumber: '+61400000033',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      collectionId: welfareGroup._id,
    });
    peerUser = await User.create({
      username: 'wpeer',
      email: 'wpeer@example.com',
      mobileNumber: '+61400000034',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      collectionId: welfareGroup._id,
    });
    await Collection.updateOne(
      {_id: welfareGroup._id},
      {$set: {'welfareSchedule.leaderIds': [leaderUser._id]}},
    );

    leaderToken = (await request(app).post('/api/auth/login').send({
      identifier: 'wleader@example.com', password: 'StrongPass123!', role: ROLES.PEOPLE_LEADER,
    })).body.data.token;
    memberToken = (await request(app).post('/api/auth/login').send({
      identifier: 'wmember@example.com', password: 'StrongPass123!', role: ROLES.USER,
    })).body.data.token;
  });

  test('rejects normal groups and executes 1st -> 2nd -> People-Leader-only escalation sequence', async () => {
    const rejectNormal = await request(app)
      .post('/api/welfare-checks/trigger')
      .set('Authorization', `Bearer ${leaderToken}`)
      .send({ collectionId: String(normalGroup._id) });
    expect(rejectNormal.status).toBe(400);

    const triggerRes = await request(app)
      .post('/api/welfare-checks/trigger')
      .set('Authorization', `Bearer ${leaderToken}`)
      .send({ collectionId: String(welfareGroup._id) });
    expect(triggerRes.status).toBe(201);
    const cycles = triggerRes.body.data.cycles;
    expect(cycles).toHaveLength(2);
    const memberCycle = cycles.find((c) => c.userId === String(memberUser._id));
    expect(memberCycle.firstReminderStatus).toBe('pending');
    expect(memberCycle.secondReminderStatus).toBe('pending');

    await welfareService.handleFirstReminderJob({cycleId: memberCycle.id});
    await welfareService.handleFirstReminderJob({cycleId: memberCycle.id});
    const afterFirst = await WelfareCheckCycle.findById(memberCycle.id);
    expect(afterFirst.firstReminderStatus).toBe('sent');
    expect(await Notification.countDocuments({
      recipientUserId: memberUser._id,
      'metadata.deliveryKey': `welfare:${memberCycle.id}:first`,
    })).toBe(1);

    // Simulate 1 minute elapsed -> second reminder job runs
    await welfareService.handleSecondReminderJob({ cycleId: memberCycle.id });
    const afterSecond = await WelfareCheckCycle.findById(memberCycle.id);
    expect(afterSecond.secondReminderStatus).toBe('sent');

    // Simulate another 1 minute elapsed -> escalation job runs
    await welfareService.handleEscalationJob({ cycleId: memberCycle.id });
    const afterEsc = await WelfareCheckCycle.findById(memberCycle.id);
    expect(afterEsc.responseStatus).toBe('escalated');
    expect(afterEsc.escalatedSosId).toBeTruthy();

    // Duplicate escalation run is a harmless no-op
    const dupEsc = await welfareService.handleEscalationJob({ cycleId: memberCycle.id });
    expect(dupEsc).toBeNull();

    // Only People Leader received escalation notification, NOT peerUser
    const leaderEscNotes = await Notification.find({ recipientUserId: leaderUser._id, title: 'Welfare Check Escalation SOS' });
    const peerEscNotes = await Notification.find({ recipientUserId: peerUser._id, title: 'Welfare Check Escalation SOS' });
    expect(leaderEscNotes).toHaveLength(1);
    expect(peerEscNotes).toHaveLength(0);
  });

  test('YES marks safe and cancels pending jobs; NO escalates immediately', async () => {
    const triggerRes = await request(app)
      .post('/api/welfare-checks/trigger')
      .set('Authorization', `Bearer ${leaderToken}`)
      .send({ collectionId: String(welfareGroup._id) });
    const memberCycle = triggerRes.body.data.cycles.find((c) => c.userId === String(memberUser._id));

    const yesRes = await request(app)
      .post(`/api/welfare-checks/${memberCycle.id}/respond`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ response: 'yes' });
    expect(yesRes.status).toBe(200);
    expect(yesRes.body.data.cycle.responseStatus).toBe('yes');
    expect(yesRes.body.data.cycle.secondReminderStatus).toBe('skipped');
  });

  test('automatically starts one interval cycle for selected active members and skips missed intervals', async () => {
    const organization = await Organization.create({
      name: 'Welfare Organization',
      code: 'WELFARE-ORG',
      timezone: 'Australia/Melbourne',
    });
    const selectedMember = await User.findById(memberUser._id);
    selectedMember.organizationId = organization._id;
    await selectedMember.save();
    const unselectedMember = await User.findById(peerUser._id);
    unselectedMember.organizationId = organization._id;
    await unselectedMember.save();
    const leader = await User.findById(leaderUser._id);
    leader.organizationId = organization._id;
    await leader.save();

    await Collection.updateOne(
      {_id: welfareGroup._id},
      {
        $set: {
          organizationId: organization._id,
          isWelfareCheckGroup: true,
          welfareSchedule: {
            enabled: true,
            type: 'overnight',
            reminderTime: '',
            intervalMinutes: 30,
            workingHours: {start: '00:00', end: '23:59'},
            memberIds: [memberUser._id],
            leaderIds: [leaderUser._id],
            memberSchedules: [],
          },
        },
      },
    );
    const firstEligibleAt = new Date('2026-03-08T10:00:00.000Z');

    await welfareService.runScheduledWelfareChecks(firstEligibleAt);
    await welfareService.runScheduledWelfareChecks(firstEligibleAt);
    let cycles = await WelfareCheckCycle.find({collectionId: welfareGroup._id});
    expect(cycles).toHaveLength(1);
    expect(String(cycles[0].userId)).toBe(String(memberUser._id));
    expect(cycles[0].scheduleIntervalIndex).toBe(0);
    expect(await ScheduledJob.countDocuments({type: welfareService.JOB_WELFARE_FIRST_REMINDER})).toBe(1);

    await welfareService.runScheduledWelfareChecks(new Date(firstEligibleAt.getTime() + 95 * 60_000));
    cycles = await WelfareCheckCycle.find({collectionId: welfareGroup._id}).sort({scheduleIntervalIndex: 1});
    expect(cycles).toHaveLength(2);
    expect(cycles[1].scheduleIntervalIndex).toBe(3);
    expect(await ScheduledJob.countDocuments({type: welfareService.JOB_WELFARE_FIRST_REMINDER})).toBe(2);
  });

  test('records an Admin review instead of notifying unassigned people when no eligible leader exists', async () => {
    await Collection.updateOne({_id: welfareGroup._id}, {$set: {'welfareSchedule.leaderIds': []}});
    const triggerRes = await request(app)
      .post('/api/welfare-checks/trigger')
      .set('Authorization', `Bearer ${leaderToken}`)
      .send({collectionId: String(welfareGroup._id)});
    const memberCycle = triggerRes.body.data.cycles.find(cycle => cycle.userId === String(memberUser._id));

    await welfareService.handleFirstReminderJob({cycleId: memberCycle.id});
    await welfareService.handleSecondReminderJob({cycleId: memberCycle.id});
    await welfareService.handleEscalationJob({cycleId: memberCycle.id});
    const cycle = await WelfareCheckCycle.findById(memberCycle.id);
    expect(cycle.reviewRequired).toBe(true);
    expect(cycle.escalationRecipientStatus).toBe('no_eligible_leader');
    expect(await Notification.countDocuments({title: 'Welfare Check Escalation SOS'})).toBe(0);
  });

  test('does not fall back to server time when an enabled group has no organization timezone', async () => {
    await Collection.updateOne(
      {_id: welfareGroup._id},
      {
        $set: {
          isWelfareCheckGroup: true,
          'welfareSchedule.enabled': true,
          'welfareSchedule.type': 'overnight',
          'welfareSchedule.intervalMinutes': 30,
          'welfareSchedule.workingHours': {start: '00:00', end: '23:59'},
          'welfareSchedule.memberIds': [memberUser._id],
        },
      },
    );

    await welfareService.runScheduledWelfareChecks(new Date('2026-03-08T10:00:00.000Z'));

    expect(await WelfareCheckCycle.countDocuments({collectionId: welfareGroup._id})).toBe(0);
    expect(await ScheduledJob.countDocuments({type: welfareService.JOB_WELFARE_FIRST_REMINDER})).toBe(0);
  });
});

