const WelfareCheckCycle = require('./welfareCycle.model');
const { WELFARE_RESPONSE_STATUS, REMINDER_STATUS } = require('./welfareCycle.model');
const Collection = require('../collections/collection.model');
const User = require('../users/user.model');
const Sos = require('../sos/sos.model');
const Notification = require('../notifications/notification.model');
const ScheduledJob = require('../scheduler/scheduledJob.model');
const schedulerService = require('../scheduler/scheduler.service');
const pushProvider = require('../../services/push/push.provider');
const { generateEmergencyToken } = require('../sos/emergencyLink.service');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { USER_STATUS, SOS_STATUS, SOS_TYPES, COMPONENT_STATUS } = require('../../constants/sosConstants');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const { resolveTenantScope, buildOrganizationFilter } = require('../../utils/tenantScope');

const JOB_WELFARE_SECOND_REMINDER = 'welfare_second_reminder';
const JOB_WELFARE_ESCALATION = 'welfare_escalation';
const ONE_MINUTE_MS = 60_000;

async function sendUserNotification(userId, title, body, metadata = {}) {
  await Notification.create({
    recipientUserId: userId,
    category: 'welfare_check',
    title,
    body,
    metadata,
  });

  const user = await User.findById(userId).select('pushTokens');
  const tokens = (user?.pushTokens || []).map((t) => t.token).filter(Boolean);
  if (tokens.length && typeof pushProvider.sendToToken === 'function') {
    await Promise.allSettled(
      tokens.map((token) =>
        pushProvider.sendToToken(token, {
          title,
          body,
          data: { category: 'welfare_check', ...metadata },
        })
      )
    );
  }
}

async function escalateToPeopleLeaders(cycle, reasonNote) {
  const user = await User.findById(cycle.userId).select('username email collectionId');
  const sos = await Sos.create({
    userId: cycle.userId,
    collectionId: cycle.collectionId,
    status: SOS_STATUS.ACTIVE,
    incidentType: SOS_TYPES.ASSISTANT,
    emergencyMessage: `${user?.username || 'Member'} ${reasonNote}`,
    emergencyToken: generateEmergencyToken(),
    activatedAt: new Date(),
    components: {
      backend: { status: COMPONENT_STATUS.SUCCESS, error: null },
    },
  });

  // Notify assigned People Leader(s) ONLY — never normal Users
  const leaders = await User.find({
    role: ROLES.PEOPLE_LEADER,
    status: USER_STATUS.ACTIVE,
    deletedAt: null,
    $or: [
      { collectionId: cycle.collectionId },
      { 'groupMemberships.collectionId': cycle.collectionId },
    ],
  }).select('_id pushTokens');

  if (leaders.length) {
    await Notification.insertMany(
      leaders.map((leader) => ({
        recipientUserId: leader._id,
        sosId: sos._id,
        category: 'welfare_check',
        title: 'Welfare Check Escalation SOS',
        body: `${user?.username || 'Member'} ${reasonNote}`,
        metadata: { cycleId: String(cycle._id), sosId: String(sos._id) },
      })),
      { ordered: false }
    );
    const tokens = leaders.flatMap((l) => (l.pushTokens || []).map((t) => t.token).filter(Boolean));
    if (tokens.length && typeof pushProvider.sendToToken === 'function') {
      await Promise.allSettled(
        tokens.map((token) =>
          pushProvider.sendToToken(token, {
            title: 'Welfare Check Escalation SOS',
            body: `${user?.username || 'Member'} ${reasonNote}`,
            data: { category: 'welfare_check', sosId: String(sos._id) },
          })
        )
      );
    }
  }

  return sos;
}

async function handleSecondReminderJob({ cycleId }) {
  const now = new Date();
  const cycle = await WelfareCheckCycle.findOneAndUpdate(
    {
      _id: cycleId,
      responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
      secondReminderStatus: REMINDER_STATUS.PENDING,
    },
    {
      $set: {
        secondReminderStatus: REMINDER_STATUS.SENT,
        secondReminderSentAt: now,
      },
      $push: {
        escalationHistory: {
          stage: 'second_reminder',
          status: 'sent',
          timestamp: now,
          note: 'Second Welfare Check reminder sent after 1 minute with no response',
        },
      },
    },
    { new: true }
  );

  if (!cycle) return null;

  await sendUserNotification(
    cycle.userId,
    'Second Welfare Check Reminder',
    'Please confirm you are safe (YES) or request assistance (NO). Emergency SOS will trigger in 1 minute if unanswered.',
    { cycleId: String(cycle._id), stage: 'second_reminder' }
  );

  await schedulerService.scheduleJob(
    JOB_WELFARE_ESCALATION,
    { cycleId: String(cycle._id) },
    new Date(now.getTime() + ONE_MINUTE_MS)
  );
  return cycle;
}

async function handleEscalationJob({ cycleId }) {
  const now = new Date();
  const cycle = await WelfareCheckCycle.findOneAndUpdate(
    {
      _id: cycleId,
      responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
      escalatedSosId: null,
    },
    {
      $set: {
        responseStatus: WELFARE_RESPONSE_STATUS.ESCALATED,
        escalatedAt: now,
      },
      $push: {
        escalationHistory: {
          stage: 'emergency_sos_escalation',
          status: 'triggered',
          timestamp: now,
          note: 'Escalated to People Leaders after two unanswered Welfare Check reminders',
        },
      },
    },
    { new: true }
  );

  if (!cycle) return null;

  const sos = await escalateToPeopleLeaders(cycle, 'missed two Welfare Check reminders — Emergency SOS triggered.');
  cycle.escalatedSosId = sos._id;
  await cycle.save();
  return cycle;
}

schedulerService.registerHandler(JOB_WELFARE_SECOND_REMINDER, handleSecondReminderJob);
schedulerService.registerHandler(JOB_WELFARE_ESCALATION, handleEscalationJob);

async function triggerWelfareCheckCycle({ collectionId, scheduledFor = new Date() }) {
  const collection = await Collection.findById(collectionId);
  if (!collection) throw ApiError.notFound('Group not found');
  if (!collection.isWelfareCheckGroup) {
    throw ApiError.badRequest('Normal groups cannot receive Welfare Check reminders');
  }

  const members = await User.find({
    role: ROLES.USER,
    status: USER_STATUS.ACTIVE,
    deletedAt: null,
    $or: [{ collectionId }, { 'groupMemberships.collectionId': collectionId }],
  }).select('_id');

  const now = new Date();
  const minuteBucket = new Date(scheduledFor).toISOString().slice(0, 16);
  const createdCycles = [];

  for (const member of members) {
    const cycleKey = `${collectionId}:${member._id}:${minuteBucket}`;
    const existing = await WelfareCheckCycle.findOne({ cycleKey });
    if (existing) {
      createdCycles.push(existing);
      continue;
    }

    const cycle = await WelfareCheckCycle.create({
      userId: member._id,
      collectionId,
      cycleKey,
      scheduledFor: new Date(scheduledFor),
      responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
      firstReminderStatus: REMINDER_STATUS.SENT,
      firstReminderSentAt: now,
      secondReminderStatus: REMINDER_STATUS.PENDING,
      escalationHistory: [
        {
          stage: 'first_reminder',
          status: 'sent',
          timestamp: now,
          note: 'First Welfare Check reminder sent',
        },
      ],
    });

    await sendUserNotification(
      member._id,
      'Welfare Check Reminder',
      `Welfare check for ${collection.name}: Are you safe? Reply YES or NO.`,
      { cycleId: String(cycle._id), stage: 'first_reminder' }
    );

    await schedulerService.scheduleJob(
      JOB_WELFARE_SECOND_REMINDER,
      { cycleId: String(cycle._id) },
      new Date(now.getTime() + ONE_MINUTE_MS)
    );

    createdCycles.push(cycle);
  }

  return createdCycles;
}

async function respondToWelfareCheck(cycleId, reqUser, response) {
  const normalized = String(response || '').trim().toLowerCase();
  if (!['yes', 'no'].includes(normalized)) {
    throw ApiError.badRequest('Response must be "yes" or "no"');
  }

  const cycle = await WelfareCheckCycle.findById(cycleId);
  if (!cycle) throw ApiError.notFound('Welfare Check cycle not found');
  if (String(cycle.userId) !== String(reqUser.id)) {
    throw ApiError.forbidden('You can only respond to your own Welfare Check');
  }
  if (cycle.responseStatus !== WELFARE_RESPONSE_STATUS.PENDING) {
    return cycle;
  }

  const now = new Date();
  await ScheduledJob.updateMany(
    {
      type: { $in: [JOB_WELFARE_SECOND_REMINDER, JOB_WELFARE_ESCALATION] },
      'payload.cycleId': String(cycle._id),
      status: ScheduledJob.JOB_STATUS.PENDING,
    },
    { $set: { status: ScheduledJob.JOB_STATUS.CANCELLED } }
  );

  if (normalized === 'yes') {
    cycle.responseStatus = WELFARE_RESPONSE_STATUS.YES;
    cycle.respondedAt = now;
    if (cycle.secondReminderStatus === REMINDER_STATUS.PENDING) {
      cycle.secondReminderStatus = REMINDER_STATUS.SKIPPED;
    }
    cycle.escalationHistory.push({
      stage: 'user_response_yes',
      status: 'safe',
      timestamp: now,
      note: 'User confirmed safe (YES)',
    });
    await cycle.save();
    return cycle;
  }

  cycle.responseStatus = WELFARE_RESPONSE_STATUS.NO;
  cycle.respondedAt = now;
  if (cycle.secondReminderStatus === REMINDER_STATUS.PENDING) {
    cycle.secondReminderStatus = REMINDER_STATUS.SKIPPED;
  }
  cycle.escalationHistory.push({
    stage: 'user_response_no',
    status: 'assistance_required',
    timestamp: now,
    note: 'User requested assistance (NO) — escalating to People Leaders',
  });
  const sos = await escalateToPeopleLeaders(cycle, 'responded NO to Welfare Check and requires assistance.');
  cycle.escalatedSosId = sos._id;
  cycle.escalatedAt = now;
  await cycle.save();
  return cycle;
}

async function listWelfareCycles(query = {}, reqUser) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {
    ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)),
    pendingDeletion: { $ne: true },
  };
  if (reqUser.role === ROLES.USER) {
    filter.userId = reqUser.id;
  } else if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const permitted = [];
    if (reqUser.collectionId) permitted.push(String(reqUser.collectionId._id || reqUser.collectionId));
    for (const m of reqUser.groupMemberships || []) {
      const cid = m?.collectionId?._id || m?.collectionId;
      if (cid) permitted.push(String(cid));
    }
    filter.collectionId = query.groupId && permitted.includes(String(query.groupId))
      ? query.groupId
      : { $in: permitted };
  } else {
    if (query.groupId) filter.collectionId = query.groupId;
    if (query.userId) filter.userId = query.userId;
  }

  if (query.responseStatus && query.responseStatus !== 'all') {
    filter.responseStatus = query.responseStatus;
  }

  const [items, total] = await Promise.all([
    WelfareCheckCycle.find(filter)
      .populate('userId', 'username email')
      .populate('collectionId', 'name')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    WelfareCheckCycle.countDocuments(filter),
  ]);

  return { items, meta: buildPaginationMeta({ page, limit, total }) };
}

module.exports = {
  JOB_WELFARE_SECOND_REMINDER,
  JOB_WELFARE_ESCALATION,
  handleSecondReminderJob,
  handleEscalationJob,
  triggerWelfareCheckCycle,
  respondToWelfareCheck,
  listWelfareCycles,
};

