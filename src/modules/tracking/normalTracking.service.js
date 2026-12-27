const NormalTrackingSession = require('./normalTrackingSession.model');
const { NORMAL_TRACKING_STATUS } = require('./normalTrackingSession.model');
const NormalTrackingLocation = require('./normalTrackingLocation.model');
const User = require('../users/user.model');
const consentService = require('../consents/consent.service');
const schedulerService = require('../scheduler/scheduler.service');
const auditService = require('../audit/audit.service');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { NORMAL_TRACKING_MAX_DURATION_MS } = require('../../constants/retention');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const { resolveTenantScope, buildOrganizationFilter, assertSameOrganization, assertOrganizationFeature } = require('../../utils/tenantScope');

const JOB_TYPE_NORMAL_TRACKING_EXPIRY = 'normal_tracking_expiry';

function getLeaderGroupIds(reqUser) {
  const ids = new Set();
  if (reqUser.collectionId) ids.add(String(reqUser.collectionId._id || reqUser.collectionId));
  for (const m of reqUser.groupMemberships || []) {
    const cid = m?.collectionId?._id || m?.collectionId;
    if (cid) ids.add(String(cid));
  }
  return Array.from(ids);
}

function getUserGroupIds(user) {
  const ids = new Set();
  if (user?.collectionId) ids.add(String(user.collectionId._id || user.collectionId));
  for (const m of user?.groupMemberships || []) {
    const cid = m?.collectionId?._id || m?.collectionId;
    if (cid) ids.add(String(cid));
  }
  return Array.from(ids);
}

async function stopSessionInternal(sessionId, targetStatus, actor = null, reason = '', source = '') {
  const now = new Date();
  const update = {
    status: targetStatus,
    stoppedAt: now,
    stopReason: String(reason || '').trim(),
    stopSource: String(source || '').trim(),
  };
  if (actor) {
    update.stoppedByUserId = actor._id || actor.id || null;
    update.stoppedByName = actor.fullName || actor.username || actor.email || '';
    update.stoppedByRole = actor.role || null;
  }

  await NormalTrackingSession.updateOne(
    { _id: sessionId, status: NORMAL_TRACKING_STATUS.ACTIVE },
    { $set: update }
  );
  await schedulerService.cancelJobsForSos(JOB_TYPE_NORMAL_TRACKING_EXPIRY, sessionId);
}

schedulerService.registerHandler(JOB_TYPE_NORMAL_TRACKING_EXPIRY, async ({ sessionId }) => {
  await stopSessionInternal(
    sessionId,
    NORMAL_TRACKING_STATUS.STOPPED_MAX_DURATION,
    null,
    'Reached 5-minute maximum duration',
    'scheduler'
  );
});

async function enforceSessionExpiry(session) {
  if (
    session &&
    session.status === NORMAL_TRACKING_STATUS.ACTIVE &&
    session.expiresAt &&
    new Date(session.expiresAt).getTime() <= Date.now()
  ) {
    await stopSessionInternal(
      session._id,
      NORMAL_TRACKING_STATUS.STOPPED_MAX_DURATION,
      null,
      'Reached 5-minute maximum duration',
      'server_expiry'
    );
    session.status = NORMAL_TRACKING_STATUS.STOPPED_MAX_DURATION;
    session.stoppedAt = new Date();
    session.stopReason = 'Reached 5-minute maximum duration';
  }
  return session;
}

function assertValidCoordinates(latitude, longitude) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw ApiError.badRequest('Valid latitude (-90..90) and longitude (-180..180) are required');
  }
  return { lat, lng };
}

async function startSession(reqUser) {
  const user = await User.findById(reqUser.id);
  if (!user) throw ApiError.notFound('User not found');

  await assertOrganizationFeature(user.organizationId, 'locationTracking');
  await consentService.assertLocationTrackingConsent(user._id, user.organizationId);

  // Expire any stale active sessions for this user first
  const existingActive = await NormalTrackingSession.find({
    userId: user._id,
    status: NORMAL_TRACKING_STATUS.ACTIVE,
  });
  for (const s of existingActive) {
    await enforceSessionExpiry(s);
    if (s.status === NORMAL_TRACKING_STATUS.ACTIVE) {
      throw ApiError.conflict('Normal location tracking is already active for this user');
    }
  }

  const startedAt = new Date();
  const expiresAt = new Date(startedAt.getTime() + NORMAL_TRACKING_MAX_DURATION_MS);

  const session = await NormalTrackingSession.create({
    userId: user._id,
    organizationId: user.organizationId || null,
    collectionId: user.collectionId || null,
    status: NORMAL_TRACKING_STATUS.ACTIVE,
    startedAt,
    expiresAt,
  });

  await schedulerService.scheduleJob(
    JOB_TYPE_NORMAL_TRACKING_EXPIRY,
    { sessionId: String(session._id), sosId: String(session._id) },
    expiresAt
  );

  return session;
}

async function uploadLocation(sessionId, reqUser, { latitude, longitude, accuracy, capturedAt, source }) {
  const session = await NormalTrackingSession.findById(sessionId);
  if (!session) throw ApiError.notFound('Tracking session not found');

  if (String(session.userId) !== String(reqUser.id)) {
    throw ApiError.forbidden('You can only upload location points for your own tracking session');
  }

  await assertOrganizationFeature(session.organizationId, 'locationTracking');
  await consentService.assertLocationTrackingConsent(session.userId, session.organizationId);
  await enforceSessionExpiry(session);

  if (session.status !== NORMAL_TRACKING_STATUS.ACTIVE) {
    throw ApiError.conflict('Normal tracking session is stopped or expired');
  }

  const { lat, lng } = assertValidCoordinates(latitude, longitude);
  const pingTime = capturedAt && !Number.isNaN(new Date(capturedAt).getTime())
    ? new Date(capturedAt)
    : new Date();

  const point = await NormalTrackingLocation.create({
    sessionId: session._id,
    userId: session.userId,
    organizationId: session.organizationId || null,
    latitude: lat,
    longitude: lng,
    accuracy: accuracy ?? null,
    capturedAt: pingTime,
    source: source ? String(source).trim().toLowerCase() : null,
  });

  const currentCapturedAt = session.lastLocation?.capturedAt
    ? new Date(session.lastLocation.capturedAt).getTime()
    : 0;

  if (pingTime.getTime() >= currentCapturedAt) {
    await NormalTrackingSession.updateOne(
      { _id: session._id },
      {
        $set: {
          lastLocation: {
            latitude: lat,
            longitude: lng,
            accuracy: accuracy ?? null,
            capturedAt: pingTime,
            source: source ? String(source).trim().toLowerCase() : null,
          },
        },
      }
    );
  }

  return point;
}

async function assertCanManageSession(session, reqUser) {
  const isOwner = String(session.userId) === String(reqUser.id);
  if (isOwner) return { isOwner: true };

  if (reqUser.role === ROLES.USER) {
    throw ApiError.forbidden('You can only manage your own tracking session');
  }

  assertSameOrganization(reqUser, session.organizationId);

  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const leaderGroups = getLeaderGroupIds(reqUser);
    const targetUser = await User.findById(session.userId).select('collectionId groupMemberships').lean();
    const targetGroups = getUserGroupIds(targetUser);
    if (!targetGroups.some((g) => leaderGroups.includes(g))) {
      throw ApiError.forbidden('You can only manage tracking sessions for users in your assigned groups');
    }
  }

  return { isOwner: false };
}

async function stopSession(sessionId, reqUser, { reason = '', source = '' } = {}) {
  const session = await NormalTrackingSession.findById(sessionId);
  if (!session) throw ApiError.notFound('Tracking session not found');

  const { isOwner } = await assertCanManageSession(session, reqUser);
  await enforceSessionExpiry(session);

  if (session.status !== NORMAL_TRACKING_STATUS.ACTIVE) {
    throw ApiError.conflict('Normal tracking session is not currently active');
  }

  const targetStatus = isOwner
    ? NORMAL_TRACKING_STATUS.STOPPED_BY_USER
    : NORMAL_TRACKING_STATUS.STOPPED_BY_ADMIN;

  await stopSessionInternal(
    session._id,
    targetStatus,
    reqUser,
    reason || (isOwner ? 'Stopped by user' : 'Stopped by administrator'),
    source || (isOwner ? 'user_app' : 'admin_portal')
  );

  if (!isOwner) {
    await auditService.recordAuditEvent({
      actorId: reqUser._id || reqUser.id,
      actorRole: reqUser.role,
      organizationId: session.organizationId || null,
      action: 'tracking.normal.stop',
      targetResource: 'NormalTrackingSession',
      targetId: session._id,
      outcome: 'success',
      metadata: {
        targetUserId: String(session.userId),
        reason: reason || 'Stopped by administrator',
      },
    });
  }

  return NormalTrackingSession.findById(session._id)
    .populate('userId', 'fullName username email role')
    .populate('stoppedByUserId', 'fullName username role');
}

async function listSessions(query = {}, reqUser) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {
    ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)),
  };

  if (reqUser.role === ROLES.USER) {
    filter.userId = reqUser.id;
  } else if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const leaderGroups = getLeaderGroupIds(reqUser);
    const groupUsers = await User.find({
      $or: [
        { collectionId: { $in: leaderGroups } },
        { 'groupMemberships.collectionId': { $in: leaderGroups } },
      ],
    }).select('_id').lean();
    filter.userId = { $in: groupUsers.map((u) => u._id) };
  }

  if (query.status) {
    filter.status = String(query.status).trim().toLowerCase();
  }

  // Enforce expiry on any active sessions matching this filter before returning
  const activeMatches = await NormalTrackingSession.find({ ...filter, status: NORMAL_TRACKING_STATUS.ACTIVE });
  for (const s of activeMatches) {
    await enforceSessionExpiry(s);
  }

  const [sessions, total] = await Promise.all([
    NormalTrackingSession.find(filter)
      .populate('userId', 'fullName username email role')
      .populate('stoppedByUserId', 'fullName username role')
      .sort({ startedAt: -1 })
      .skip(skip)
      .limit(limit),
    NormalTrackingSession.countDocuments(filter),
  ]);

  return {
    sessions,
    meta: buildPaginationMeta({ page, limit, total }),
  };
}

async function getSessionLocations(sessionId, reqUser, query = {}) {
  const session = await NormalTrackingSession.findById(sessionId)
    .populate('userId', 'fullName username email role')
    .populate('stoppedByUserId', 'fullName username role');
  if (!session) throw ApiError.notFound('Tracking session not found');

  await assertCanManageSession(session, reqUser);
  await enforceSessionExpiry(session);

  const { page, limit, skip } = parsePagination(query);
  const [locations, total] = await Promise.all([
    NormalTrackingLocation.find({ sessionId: session._id })
      .sort({ capturedAt: -1 })
      .skip(skip)
      .limit(limit),
    NormalTrackingLocation.countDocuments({ sessionId: session._id }),
  ]);

  return {
    session,
    locations,
    meta: buildPaginationMeta({ page, limit, total }),
  };
}

module.exports = {
  startSession,
  uploadLocation,
  stopSession,
  listSessions,
  getSessionLocations,
};
