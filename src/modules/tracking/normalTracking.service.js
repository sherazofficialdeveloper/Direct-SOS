const NormalTrackingSession = require('./normalTrackingSession.model');
const { NORMAL_TRACKING_STATUS } = require('./normalTrackingSession.model');
const NormalTrackingLocation = require('./normalTrackingLocation.model');
const User = require('../users/user.model');
const consentService = require('../consents/consent.service');
const schedulerService = require('../scheduler/scheduler.service');
const auditService = require('../audit/audit.service');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { NORMAL_TRACKING_MAX_DURATION_MS, NORMAL_TRACKING_TTL_SECONDS } = require('../../constants/retention');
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

async function startSession(reqUser, { targetUserId = null, deleteAfter30Days = true } = {}) {
  let targetId = reqUser.id;
  if (targetUserId && String(targetUserId) !== String(reqUser.id)) {
    if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
      throw ApiError.forbidden('Only Admin or People Leader can request tracking for another user');
    }
    targetId = targetUserId;
  }

  const user = await User.findById(targetId);
  if (!user || user.deletedAt) throw ApiError.notFound('User not found');
  if (String(targetId) !== String(reqUser.id)) {
    assertSameOrganization(reqUser, user.organizationId);
  }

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
  const autoDelete = deleteAfter30Days !== false;
  const retentionExpiresAt = autoDelete
    ? new Date(startedAt.getTime() + NORMAL_TRACKING_TTL_SECONDS * 1000)
    : null;

  const session = await NormalTrackingSession.create({
    userId: user._id,
    organizationId: user.organizationId || null,
    collectionId: user.collectionId || null,
    status: NORMAL_TRACKING_STATUS.ACTIVE,
    startedAt,
    expiresAt,
    deleteAfter30Days: autoDelete,
    retentionExpiresAt,
    initiatedByUserId: reqUser._id || reqUser.id,
    initiatedByRole: reqUser.role,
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
    retentionExpiresAt: session.deleteAfter30Days === false
      ? null
      : (session.retentionExpiresAt || new Date(Date.now() + NORMAL_TRACKING_TTL_SECONDS * 1000)),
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
    // People Leaders can manage tracking sessions across their authorised organisation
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

async function getEligibleUsers(query = {}, reqUser) {
  const scopeOrgId = resolveTenantScope(reqUser, query.organizationId);
  const orgFilter = buildOrganizationFilter(scopeOrgId);
  const users = await User.find({
    ...orgFilter,
    deletedAt: null,
    pendingDeletion: { $ne: true },
    status: 'active',
    role: { $in: [ROLES.USER, ROLES.PEOPLE_LEADER] },
  })
    .select('_id fullName username email role organizationId collectionId')
    .populate('collectionId', 'name')
    .sort({ fullName: 1, username: 1 })
    .lean();

  const results = [];
  for (const u of users) {
    let hasValidConsent = false;
    try {
      await consentService.assertLocationTrackingConsent(u._id, u.organizationId);
      hasValidConsent = true;
    } catch {
      hasValidConsent = false;
    }
    results.push({
      id: String(u._id),
      fullName: u.fullName || u.username,
      username: u.username,
      email: u.email || '',
      role: u.role,
      groupName: u.collectionId?.name || '',
      hasValidConsent,
    });
  }
  return results;
}

async function updateRetention(sessionId, deleteAfter30Days, reqUser) {
  const session = await NormalTrackingSession.findById(sessionId);
  if (!session) throw ApiError.notFound('Tracking session not found');
  await assertCanManageSession(session, reqUser);

  const autoDelete = Boolean(deleteAfter30Days);
  const baseDate = session.startedAt ? new Date(session.startedAt).getTime() : Date.now();
  const nextRetentionExpiresAt = autoDelete
    ? new Date(baseDate + NORMAL_TRACKING_TTL_SECONDS * 1000)
    : null;

  session.deleteAfter30Days = autoDelete;
  session.retentionExpiresAt = nextRetentionExpiresAt;
  await session.save();

  await NormalTrackingLocation.updateMany(
    { sessionId: session._id },
    { $set: { retentionExpiresAt: nextRetentionExpiresAt } }
  );

  await auditService.recordAuditEvent({
    actorId: reqUser._id || reqUser.id,
    actorRole: reqUser.role,
    organizationId: session.organizationId || null,
    action: 'tracking.retention.update',
    targetResource: 'NormalTrackingSession',
    targetId: session._id,
    outcome: 'success',
    metadata: { deleteAfter30Days: autoDelete, retentionExpiresAt: nextRetentionExpiresAt },
  }).catch(() => {});

  return session;
}

async function deleteSession(sessionId, reqUser) {
  const session = await NormalTrackingSession.findById(sessionId);
  if (!session) throw ApiError.notFound('Tracking session not found');
  await assertCanManageSession(session, reqUser);

  const deletedLocations = await NormalTrackingLocation.deleteMany({ sessionId: session._id });
  await NormalTrackingSession.deleteOne({ _id: session._id });

  await auditService.recordAuditEvent({
    actorId: reqUser._id || reqUser.id,
    actorRole: reqUser.role,
    organizationId: session.organizationId || null,
    action: 'tracking.session.delete',
    targetResource: 'NormalTrackingSession',
    targetId: session._id,
    outcome: 'success',
    metadata: {
      targetUserId: String(session.userId),
      deletedLocationCount: deletedLocations.deletedCount || 0,
    },
  }).catch(() => {});

  return { deletedSessionId: String(session._id), deletedLocations: deletedLocations.deletedCount || 0 };
}

module.exports = {
  startSession,
  getEligibleUsers,
  updateRetention,
  deleteSession,
  uploadLocation,
  stopSession,
  listSessions,
  getSessionLocations,
};
