const WelfareCheckCycle = require('./welfareCycle.model');
const { WELFARE_RESPONSE_STATUS, REMINDER_STATUS } = require('./welfareCycle.model');
const Collection = require('../collections/collection.model');
const Organization = require('../organizations/organization.model');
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
const logger = require('../../config/logger');
const { findActiveScheduleWindow, isValidIanaTimeZone } = require('./schedule.util');

const JOB_WELFARE_FIRST_REMINDER = 'welfare_first_reminder';
const JOB_WELFARE_SECOND_REMINDER = 'welfare_second_reminder';
const JOB_WELFARE_ESCALATION = 'welfare_escalation';
const ONE_MINUTE_MS = 60_000;

async function sendUserNotification(userId, title, body, metadata = {}, {organizationId = null, sosId = null} = {}) {
  const deliveryKey = String(metadata.deliveryKey || '');
  const notification = {
    recipientUserId: userId,
    organizationId,
    sosId,
    category: 'welfare_check',
    title,
    body,
    deliveryStatus: 'pending',
    metadata,
  };
  let created = true;
  if (deliveryKey) {
    try {
      const result = await Notification.updateOne(
        {recipientUserId: userId, category: 'welfare_check', 'metadata.deliveryKey': deliveryKey},
        {$setOnInsert: notification},
        {upsert: true},
      );
      created = result.upsertedCount > 0;
    } catch (error) {
      if (error?.code !== 11000) throw error;
      created = false;
    }
  } else {
    await Notification.create(notification);
  }
  if (!created) return false;

  const user = await User.findById(userId).select('pushTokens');
  const tokens = (user?.pushTokens || []).map((t) => t.token).filter(Boolean);
  if (tokens.length && typeof pushProvider.sendToToken === 'function') {
    await Promise.allSettled(
      tokens.map((token) =>
        pushProvider.sendToToken({
          token,
          title,
          body,
          data: { category: 'welfare_check', ...metadata },
        })
      )
    );
  }
  return true;
}

async function escalateToPeopleLeaders(cycle, reasonNote) {
  const [user, collection] = await Promise.all([
    User.findById(cycle.userId).select('username collectionId organizationId'),
    Collection.findById(cycle.collectionId).select('welfareSchedule organizationId'),
  ]);
  if (!user || !collection || String(user.organizationId || '') !== String(cycle.organizationId || '')) {
    throw ApiError.conflict('Welfare escalation scope could not be verified');
  }
  let sos;
  try {
    sos = await Sos.findOneAndUpdate(
      {welfareCycleId: cycle._id},
      {$setOnInsert: {
        userId: cycle.userId,
        collectionId: cycle.collectionId,
        organizationId: cycle.organizationId,
        welfareCycleId: cycle._id,
        status: SOS_STATUS.ACTIVE,
        incidentType: SOS_TYPES.ASSISTANT,
        emergencyMessage: `${user.username || 'Member'} ${reasonNote}`,
        emergencyToken: generateEmergencyToken(),
        activatedAt: new Date(),
        components: {backend: {status: COMPONENT_STATUS.SUCCESS, error: null}},
      }},
      {upsert: true, returnDocument: 'after', runValidators: true},
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
    sos = await Sos.findOne({welfareCycleId: cycle._id});
  }
  if (!sos) throw ApiError.internal('Welfare escalation SOS could not be persisted');

  const leaderIds = collection.welfareSchedule?.leaderIds || [];
  const leaders = leaderIds.length
    ? await User.find({
        _id: {$in: leaderIds},
        organizationId: cycle.organizationId,
        role: {$in: [ROLES.USER, ROLES.PEOPLE_LEADER]},
        $or: [
          {role: ROLES.PEOPLE_LEADER},
          {
            groupMemberships: {
              $elemMatch: {
                collectionId: cycle.collectionId,
                role: {$in: ['boss', 'people leader']},
              },
            },
          },
        ],
        status: USER_STATUS.ACTIVE,
        deletedAt: null,
        pendingDeletion: {$ne: true},
      }).select('_id').lean()
    : [];
  if (!leaders.length) {
    return {sos, recipientStatus: 'no_eligible_leader'};
  }

  const title = 'Welfare Check Escalation SOS';
  const body = `${user.username || 'Member'} ${reasonNote}`;
  await Promise.all(leaders.map(leader => sendUserNotification(
    leader._id,
    title,
    body,
    {
      cycleId: String(cycle._id),
      stage: 'escalation',
      deliveryKey: `welfare:${cycle._id}:escalation:${leader._id}`,
      sosId: String(sos._id),
    },
    {organizationId: cycle.organizationId, sosId: sos._id},
  )));
  return {sos, recipientStatus: 'sent'};
}

async function handleFirstReminderJob({cycleId}) {
  const now = new Date();
  const cycle = await WelfareCheckCycle.findOne({
    _id: cycleId,
    responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
    firstReminderStatus: REMINDER_STATUS.PENDING,
  });
  if (!cycle) return null;
  const collection = await Collection.findById(cycle.collectionId).select('name').lean();
  if (!collection) throw ApiError.conflict('Welfare Check group no longer exists');

  await sendUserNotification(
    cycle.userId,
    'Welfare Check Reminder',
    `Welfare check for ${collection.name}: Are you safe? Reply YES or NO.`,
    {
      cycleId: String(cycle._id),
      stage: 'first_reminder',
      deliveryKey: `welfare:${cycle._id}:first`,
    },
    {organizationId: cycle.organizationId},
  );
  const updated = await WelfareCheckCycle.findOneAndUpdate(
    {
      _id: cycleId,
      responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
      firstReminderStatus: REMINDER_STATUS.PENDING,
    },
    {
      $set: {
        firstReminderStatus: REMINDER_STATUS.SENT,
        firstReminderSentAt: now,
      },
      $push: {
        escalationHistory: {
          stage: 'first_reminder',
          status: 'sent',
          timestamp: now,
          note: 'First Welfare Check reminder sent',
        },
      },
    },
    {returnDocument: 'after'}
  );
  if (updated) {
    await schedulerService.scheduleJob(
      JOB_WELFARE_SECOND_REMINDER,
      {cycleId: String(updated._id)},
      new Date(now.getTime() + ONE_MINUTE_MS),
      `welfare-second:${updated._id}`,
    );
  }
  return updated;
}

async function handleSecondReminderJob({cycleId}) {
  const now = new Date();
  const cycle = await WelfareCheckCycle.findOne({
    _id: cycleId,
    responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
    secondReminderStatus: REMINDER_STATUS.PENDING,
  });
  if (!cycle) return null;

  await sendUserNotification(
    cycle.userId,
    'Second Welfare Check Reminder',
    'Please confirm you are safe (YES) or request assistance (NO). Emergency SOS will trigger in 1 minute if unanswered.',
    {
      cycleId: String(cycle._id),
      stage: 'second_reminder',
      deliveryKey: `welfare:${cycle._id}:second`,
    },
    {organizationId: cycle.organizationId},
  );
  const updated = await WelfareCheckCycle.findOneAndUpdate(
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
    {returnDocument: 'after'}
  );
  if (updated) {
    await schedulerService.scheduleJob(
      JOB_WELFARE_ESCALATION,
      {cycleId: String(updated._id)},
      new Date(now.getTime() + ONE_MINUTE_MS),
      `welfare-escalation:${updated._id}`,
    );
  }
  return updated;
}

async function handleEscalationJob({cycleId}) {
  const now = new Date();
  let cycle = await WelfareCheckCycle.findOneAndUpdate(
    {
      _id: cycleId,
      responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
      escalatedSosId: null,
      escalationRecipientStatus: 'not_attempted',
    },
    {
      $set: {responseStatus: WELFARE_RESPONSE_STATUS.ESCALATED, escalatedAt: now},
      $push: {
        escalationHistory: {
          stage: 'emergency_sos_escalation',
          status: 'processing',
          timestamp: now,
          note: 'Escalation processing started after two unanswered Welfare Check reminders',
        },
      },
    },
    {returnDocument: 'after'},
  );
  if (!cycle) {
    cycle = await WelfareCheckCycle.findOne({
      _id: cycleId,
      responseStatus: WELFARE_RESPONSE_STATUS.ESCALATED,
      escalatedSosId: null,
    });
    if (!cycle) return null;
  }

  const {sos, recipientStatus} = await escalateToPeopleLeaders(
    cycle,
    'missed two Welfare Check reminders — Emergency SOS triggered.',
  );
  const reviewRequired = recipientStatus === 'no_eligible_leader';
  return WelfareCheckCycle.findOneAndUpdate(
    {_id: cycle._id, responseStatus: WELFARE_RESPONSE_STATUS.ESCALATED, escalatedSosId: null},
    {
      $set: {
        escalatedSosId: sos._id,
        escalationRecipientStatus: recipientStatus,
        reviewRequired,
      },
      $push: reviewRequired
        ? {
            escalationHistory: {
              stage: 'no_assigned_people_leaders',
              status: 'review_required',
              timestamp: now,
              note: 'No eligible assigned People Leader was available; authorized Admin review is required',
            },
          }
        : {
            escalationHistory: {
              stage: 'emergency_sos_escalation',
              status: 'sent',
              timestamp: now,
              note: 'Escalation SOS was sent to assigned People Leaders',
            },
          },
    },
    {returnDocument: 'after'},
  );
}

schedulerService.registerHandler(JOB_WELFARE_FIRST_REMINDER, handleFirstReminderJob);
schedulerService.registerHandler(JOB_WELFARE_SECOND_REMINDER, handleSecondReminderJob);
schedulerService.registerHandler(JOB_WELFARE_ESCALATION, handleEscalationJob);

async function createWelfareCycle(collection, memberId, {scheduledFor, cycleKey, scheduleWindowKey = null, scheduleIntervalIndex = null}) {
  let cycle;
  try {
    cycle = await WelfareCheckCycle.create({
      userId: memberId,
      collectionId: collection._id,
      organizationId: collection.organizationId || null,
      cycleKey,
      scheduleWindowKey,
      scheduleIntervalIndex,
      scheduledFor,
      responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
      firstReminderStatus: REMINDER_STATUS.PENDING,
      secondReminderStatus: REMINDER_STATUS.PENDING,
      escalationHistory: [],
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    cycle = await WelfareCheckCycle.findOne({cycleKey});
    if (!cycle) throw error;
  }
  if (cycle.responseStatus === WELFARE_RESPONSE_STATUS.PENDING && cycle.firstReminderStatus === REMINDER_STATUS.PENDING) {
    await schedulerService.scheduleJob(
      JOB_WELFARE_FIRST_REMINDER,
      {cycleId: String(cycle._id)},
      cycle.scheduledFor,
      `welfare-first:${cycle._id}`,
    );
  }
  return {cycle};
}

function getLeaderCollectionIds(reqUser) {
  const ids = new Set();
  if (reqUser.collectionId) ids.add(String(reqUser.collectionId?._id || reqUser.collectionId));
  for (const membership of reqUser.groupMemberships || []) {
    const collectionId = membership?.collectionId?._id || membership?.collectionId;
    if (collectionId) ids.add(String(collectionId));
  }
  return ids;
}

async function triggerWelfareCheckCycle({collectionId, scheduledFor = new Date(), reqUser = null}) {
  const collection = await Collection.findById(collectionId);
  if (!collection) throw ApiError.notFound('Group not found');
  if (!collection.isWelfareCheckGroup) {
    throw ApiError.badRequest('Normal groups cannot receive Welfare Check reminders');
  }
  if (reqUser) {
    if (reqUser.organizationId && String(reqUser.organizationId) !== String(collection.organizationId || '')) {
      throw ApiError.forbidden('You do not have access to this Welfare Timer group');
    }
    if (reqUser.role === ROLES.PEOPLE_LEADER && !getLeaderCollectionIds(reqUser).has(String(collection._id))) {
      throw ApiError.forbidden('You do not have access to this Welfare Timer group');
    }
  }
  const effectiveScheduledFor = new Date(scheduledFor);
  if (Number.isNaN(effectiveScheduledFor.getTime())) {
    throw ApiError.badRequest('scheduledFor must be a valid timestamp');
  }

  const memberFilter = {
    role: ROLES.USER,
    status: USER_STATUS.ACTIVE,
    deletedAt: null,
    pendingDeletion: {$ne: true},
  };
  if (collection.welfareSchedule?.enabled) {
    memberFilter._id = {$in: collection.welfareSchedule.memberIds || []};
    memberFilter.organizationId = collection.organizationId;
  } else {
    memberFilter.$or = [{collectionId}, {'groupMemberships.collectionId': collectionId}];
  }
  const members = await User.find(memberFilter).select('_id').lean();
  const minuteBucket = effectiveScheduledFor.toISOString().slice(0, 16);
  const createdCycles = [];

  for (const member of members) {
    const cycleKey = `${collectionId}:${member._id}:${minuteBucket}`;
    const {cycle} = await createWelfareCycle(collection, member._id, {
      scheduledFor: effectiveScheduledFor,
      cycleKey,
    });
    createdCycles.push(cycle);
  }

  return createdCycles;
}

async function reconcilePendingWelfareJobs(now = new Date()) {
  const cycles = await WelfareCheckCycle.find({
    $or: [
      {responseStatus: WELFARE_RESPONSE_STATUS.PENDING, firstReminderStatus: REMINDER_STATUS.PENDING},
      {
        responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
        firstReminderStatus: REMINDER_STATUS.SENT,
        secondReminderStatus: REMINDER_STATUS.PENDING,
      },
      {
        responseStatus: WELFARE_RESPONSE_STATUS.PENDING,
        secondReminderStatus: REMINDER_STATUS.SENT,
      },
      {responseStatus: WELFARE_RESPONSE_STATUS.ESCALATED, escalatedSosId: null},
    ],
  }).select('_id responseStatus firstReminderStatus firstReminderSentAt secondReminderStatus secondReminderSentAt scheduledFor').limit(1000).lean();

  for (const cycle of cycles) {
    if (cycle.responseStatus === WELFARE_RESPONSE_STATUS.ESCALATED) {
      await schedulerService.scheduleJob(
        JOB_WELFARE_ESCALATION,
        {cycleId: String(cycle._id)},
        now,
        `welfare-escalation:${cycle._id}`,
      );
    } else if (cycle.firstReminderStatus === REMINDER_STATUS.PENDING) {
      await schedulerService.scheduleJob(
        JOB_WELFARE_FIRST_REMINDER,
        {cycleId: String(cycle._id)},
        cycle.scheduledFor || now,
        `welfare-first:${cycle._id}`,
      );
    } else if (cycle.secondReminderStatus === REMINDER_STATUS.PENDING) {
      const runAt = new Date(new Date(cycle.firstReminderSentAt || cycle.scheduledFor).getTime() + ONE_MINUTE_MS);
      await schedulerService.scheduleJob(
        JOB_WELFARE_SECOND_REMINDER,
        {cycleId: String(cycle._id)},
        runAt,
        `welfare-second:${cycle._id}`,
      );
    } else if (cycle.secondReminderStatus === REMINDER_STATUS.SENT) {
      const runAt = new Date(new Date(cycle.secondReminderSentAt || now).getTime() + ONE_MINUTE_MS);
      await schedulerService.scheduleJob(
        JOB_WELFARE_ESCALATION,
        {cycleId: String(cycle._id)},
        runAt,
        `welfare-escalation:${cycle._id}`,
      );
    }
  }
}

async function runScheduledWelfareChecks(now = new Date()) {
  await reconcilePendingWelfareJobs(now);
  const collections = await Collection.find({
    isWelfareCheckGroup: true,
    'welfareSchedule.enabled': true,
  }).lean();
  for (const collection of collections) {
    const organization = collection.organizationId
      ? await Organization.findById(collection.organizationId).select('timezone status').lean()
      : null;
    if (!organization || organization.status !== 'active' || !isValidIanaTimeZone(organization.timezone)) {
      logger.error('Welfare schedule skipped because the organization timezone is missing or invalid', {
        organizationId: collection.organizationId ? String(collection.organizationId) : null,
        collectionId: String(collection._id),
      });
      continue;
    }
    const config = collection.welfareSchedule || {};
    if (!config.enabled || !config.type || !Number.isSafeInteger(config.intervalMinutes) || config.intervalMinutes < 1) {
      logger.error('Welfare schedule skipped because the group configuration is incomplete', {
        organizationId: String(collection.organizationId),
        collectionId: String(collection._id),
      });
      continue;
    }
    const members = await User.find({
      _id: {$in: config.memberIds || []},
      organizationId: collection.organizationId,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      deletedAt: null,
      pendingDeletion: {$ne: true},
    }).select('_id').lean();
    const memberSchedules = new Map(
      (config.memberSchedules || []).map(item => [String(item.userId), item]),
    );
    const intervalMs = config.intervalMinutes * 60_000;

    for (const member of members) {
      const memberSchedule = memberSchedules.get(String(member._id)) || {};
      const memberWorkingHours = {
        start: memberSchedule.start || config.workingHours?.start,
        end: memberSchedule.end || config.workingHours?.end,
      };
      const window = findActiveScheduleWindow({
        now,
        timeZone: organization.timezone,
        type: config.type,
        scheduleTime: config.reminderTime,
        groupWorkingHours: config.workingHours,
        memberWorkingHours,
      });
      if (!window) continue;

      const lastCycle = await WelfareCheckCycle.findOne({
        collectionId: collection._id,
        userId: member._id,
        scheduleWindowKey: window.key,
      }).sort({scheduleIntervalIndex: -1}).lean();
      let intervalIndex = 0;
      if (lastCycle) {
        const elapsedIntervals = Math.floor((now.getTime() - new Date(lastCycle.scheduledFor).getTime()) / intervalMs);
        if (elapsedIntervals < 1) continue;
        intervalIndex = Number(lastCycle.scheduleIntervalIndex || 0) + elapsedIntervals;
        const skippedSlots = elapsedIntervals - 1;
        if (skippedSlots > 0) {
          logger.info('Skipped missed Welfare Timer intervals during backend downtime', {
            organizationId: String(collection.organizationId),
            collectionId: String(collection._id),
            userId: String(member._id),
            skippedSlots,
            timezone: organization.timezone,
          });
        }
      }

      const cycleKey = `scheduled:${collection._id}:${member._id}:${window.key}:${intervalIndex}`;
      await createWelfareCycle(collection, member._id, {
        scheduledFor: now,
        cycleKey,
        scheduleWindowKey: window.key,
        scheduleIntervalIndex: intervalIndex,
      });
    }
  }
}

schedulerService.registerPeriodicHook('welfare-schedule', runScheduledWelfareChecks, 60_000);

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
      type: { $in: [JOB_WELFARE_FIRST_REMINDER, JOB_WELFARE_SECOND_REMINDER, JOB_WELFARE_ESCALATION] },
      'payload.cycleId': String(cycle._id),
      status: ScheduledJob.JOB_STATUS.PENDING,
    },
    { $set: { status: ScheduledJob.JOB_STATUS.CANCELLED } }
  );

  if (normalized === 'yes') {
    cycle.responseStatus = WELFARE_RESPONSE_STATUS.YES;
    cycle.respondedAt = now;
    if (cycle.firstReminderStatus === REMINDER_STATUS.PENDING) {
      cycle.firstReminderStatus = REMINDER_STATUS.SKIPPED;
    }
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
  if (cycle.firstReminderStatus === REMINDER_STATUS.PENDING) {
    cycle.firstReminderStatus = REMINDER_STATUS.SKIPPED;
  }
  if (cycle.secondReminderStatus === REMINDER_STATUS.PENDING) {
    cycle.secondReminderStatus = REMINDER_STATUS.SKIPPED;
  }
  cycle.escalationHistory.push({
    stage: 'user_response_no',
    status: 'assistance_required',
    timestamp: now,
    note: 'User requested assistance (NO) — escalating to People Leaders',
  });
  const {sos, recipientStatus} = await escalateToPeopleLeaders(cycle, 'responded NO to Welfare Check and requires assistance.');
  cycle.escalatedSosId = sos._id;
  cycle.escalatedAt = now;
  cycle.escalationRecipientStatus = recipientStatus;
  cycle.reviewRequired = recipientStatus === 'no_eligible_leader';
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
  JOB_WELFARE_FIRST_REMINDER,
  JOB_WELFARE_SECOND_REMINDER,
  JOB_WELFARE_ESCALATION,
  handleFirstReminderJob,
  handleSecondReminderJob,
  handleEscalationJob,
  runScheduledWelfareChecks,
  reconcilePendingWelfareJobs,
  triggerWelfareCheckCycle,
  respondToWelfareCheck,
  listWelfareCycles,
};

