const logger = require('../../config/logger');
const Sos = require('./sos.model');
const LiveLocationUpdate = require('./liveLocationUpdate.model');
const Notification = require('../notifications/notification.model');
const User = require('../users/user.model');
const ApiError = require('../../utils/ApiError');
const env = require('../../config/env');
const { isAdmin, assertOwnerOrAdmin } = require('../../utils/authz');
const {
  resolveTenantScope,
  buildOrganizationFilter,
  assertSameOrganization,
  assertOrganizationFeature,
} = require('../../utils/tenantScope');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const { SOS_STATUS, SOS_TYPES, COMPONENT_STATUS, LOCATION_STATUS, LIVE_LOCATION_STATUS, USER_STATUS } = require('../../constants/sosConstants');
const { ROLES } = require('../../constants/roles');
const { generateEmergencyToken } = require('./emergencyLink.service');
const { setComponentStatus } = require('./component.util');
const storageProvider = require('../../services/storage/storage.provider');
const wsHub = require('../../services/realtime/wsHub');
const dispatchService = require('./dispatch.service');
const videoCallService = require('../videoCalls/videoCall.service');
const consentService = require('../consents/consent.service');
const schedulerService = require('../scheduler/scheduler.service');
const auditService = require('../audit/audit.service');
const { resolveReportDateRange } = require('./reportDate.util');

// ---------------------------------------------------------------------
// The remaining time-based transition:
//   liveLocation ACTIVE -> STOPPED_MAX_DURATION, after 3 hours.
// Driven by the durable scheduler (src/modules/scheduler) — jobs are
// persisted in MongoDB, so they survive a server restart. This module
// only ever talks to the scheduler through its generic interface
// (registerHandler/scheduleJob/cancelJobsForSos); it has no idea how or
// when jobs are actually run, which is what keeps the SOS state machine
// independent from the scheduler implementation and lets it be swapped
// for a different job system later without touching anything below.
//
// Live-location expiry is ALSO lazily re-checked on read/write
// (enforceLiveLocationExpiry). Legacy pending SOS records retain an atomic
// activation handler for safe compatibility after this lifecycle change.
// ---------------------------------------------------------------------
const JOB_TYPE_SOS_ACTIVATION = 'sos_activation';
const JOB_TYPE_LIVE_LOCATION_EXPIRY = 'live_location_expiry';

const DEFAULT_EMERGENCY_MESSAGE_TEMPLATE = 'I am [Username], I may be in danger.';

// SINGLE SOURCE OF TRUTH (server side): prefer the exact message the
// client already used for the first SMS at trigger time (this is the
// user's own authenticated request, so it is trusted the same way any
// other field on their own SOS trigger is). Falls back to the profile's
// stored emergencyMessage, and only then to the shared default template -
// mirroring frontend/src/features/sos/services/emergencyMessage.js so the
// same user with the same saved message always gets the same text
// whether it's resolved client-side or server-side.
function resolveEmergencyMessage(user, clientSuppliedMessage) {
  if (typeof clientSuppliedMessage === 'string' && clientSuppliedMessage.trim()) {
    return clientSuppliedMessage.trim();
  }
  if (user.emergencyMessage) return user.emergencyMessage;
  return DEFAULT_EMERGENCY_MESSAGE_TEMPLATE.replace('[Username]', user.username);
}

/**
 * Legacy SOS_ACTIVATION handler for records created before the direct-ACTIVE
 * lifecycle. New SOS creation never schedules this job.
 */
async function activateSosIfPending({ sosId, dispatch = true }) {
    const activated = await Sos.findOneAndUpdate(
    { _id: sosId, status: SOS_STATUS.PENDING },
    { $set: { status: SOS_STATUS.ACTIVE, activatedAt: new Date() } },
    { returnDocument: 'after' }
  );
    if (activated && dispatch) {
    await dispatchService.dispatchSos(activated);
  }
  return activated;
}

schedulerService.registerHandler(JOB_TYPE_SOS_ACTIVATION, activateSosIfPending);

/**
 * The LIVE_LOCATION_EXPIRY job handler. Delegates to the same atomic
 * conditional stop used by manual stop and the deactivation cascade, so
 * a late/duplicate run (e.g. after a manual stop already happened) is a
 * harmless no-op.
 */
async function expireLiveLocationIfActive({ sosId }) {
  await stopLiveLocationInternal(sosId, LIVE_LOCATION_STATUS.STOPPED_MAX_DURATION);
}

schedulerService.registerHandler(JOB_TYPE_LIVE_LOCATION_EXPIRY, expireLiveLocationIfActive);

/**
 * Atomic conditional stop, reused by manual stop (user/admin), automatic
 * 3-hour expiry, and the deactivation cascade. Only transitions if
 * liveLocation.status is currently ACTIVE, so a second/late caller
 * (e.g. the expiry job running after a manual stop already happened) is
 * a harmless no-op.
 */
async function stopLiveLocationInternal(sosId, targetStatus, actor = null, reason = '', source = '') {
  const setFields = {
    'liveLocation.status': targetStatus,
    'liveLocation.stoppedAt': new Date(),
    'liveLocation.stopReason': String(reason || '').trim(),
    'liveLocation.stopSource': String(source || '').trim(),
  };
  if (actor) {
    setFields['liveLocation.stoppedBy'] = actor._id || actor.id || null;
    setFields['liveLocation.stoppedByName'] = actor.fullName || actor.username || actor.email || '';
    setFields['liveLocation.stoppedByRole'] = actor.role || null;
  }
  await Sos.updateOne(
    { _id: sosId, 'liveLocation.status': LIVE_LOCATION_STATUS.ACTIVE },
    { $set: setFields }
  );
  await schedulerService.cancelJobsForSos(JOB_TYPE_LIVE_LOCATION_EXPIRY, sosId);
}

/**
 * Defense-in-depth: even if the scheduler hasn't run the expiry job yet
 * (poll interval lag, or a restart that delayed it), any read/write
 * touching this SOS re-checks the 3-hour cutoff and stops it if overdue,
 * before doing anything else.
 */
async function enforceLiveLocationExpiry(sos) {
  if (
    sos.liveLocation.status === LIVE_LOCATION_STATUS.ACTIVE &&
    sos.liveLocation.expiresAt &&
    sos.liveLocation.expiresAt.getTime() <= Date.now()
  ) {
    await stopLiveLocationInternal(sos._id, LIVE_LOCATION_STATUS.STOPPED_MAX_DURATION);
    sos.liveLocation.status = LIVE_LOCATION_STATUS.STOPPED_MAX_DURATION;
    sos.liveLocation.stoppedAt = new Date();
  }
  return sos;
}

async function activateSosIfDue(sos) {
  if (!sos || sos.status !== SOS_STATUS.PENDING) {
    return sos;
  }

  const activated = await Sos.findOneAndUpdate(
    { _id: sos._id, status: SOS_STATUS.PENDING },
    { $set: { status: SOS_STATUS.ACTIVE, activatedAt: new Date() } },
    { returnDocument: 'after' }
  );

  if (!activated) {
    return sos;
  }

  await dispatchService.dispatchSos(activated);
  return activated;
}

async function getSosOrThrow(id) {
  const sos = await Sos.findById(id);
  if (!sos) {
    throw ApiError.notFound('SOS not found');
  }
  return activateSosIfDue(sos);
}

/** Owner/admin or an active member of the SOS's collection — read access. */
async function getSosById(id, reqUser) {
  const sos = await getSosOrThrow(id);
  assertSameOrganization(reqUser, sos.organizationId);
  if (reqUser.role === ROLES.USER && sos.status === SOS_STATUS.DEACTIVATED) {
    throw ApiError.notFound('SOS not found');
  }
  const isOwnerOrAdmin = isAdmin(reqUser) || String(sos.userId) === String(reqUser.id);
  if (!isOwnerOrAdmin) {
    const requester = await User.findById(reqUser.id).select('collectionId groupMemberships status role deletedAt');
    const isCollectionMember = requester
      && requester.status === USER_STATUS.ACTIVE
      && !requester.deletedAt
      && [ROLES.USER, ROLES.PEOPLE_LEADER].includes(requester.role)
      && (
        (requester.collectionId && String(requester.collectionId) === String(sos.collectionId)) ||
        (requester.groupMemberships || []).some(m => String(m.collectionId?._id || m.collectionId) === String(sos.collectionId))
      );
    if (!isCollectionMember) {
      throw ApiError.forbidden('You do not have permission to access this SOS');
    }

    // A collection member may only access an SOS while it is active. Once an
    // admin deactivates it, notification/detail/media/live-location access
    // must stop immediately. Owners and admins retain their existing access
    // to the historical SOS record.
    if (sos.status !== SOS_STATUS.ACTIVE) {
      throw ApiError.notFound('SOS not found');
    }
  }
  await enforceLiveLocationExpiry(sos);
  // Legacy records created before backend-component tracking was added are
  // still real backend records. Repair their display state on first read.
  if (sos.components?.backend?.status === COMPONENT_STATUS.PENDING) {
    await setComponentStatus(sos._id, 'backend', COMPONENT_STATUS.SUCCESS);
    sos.components.backend.status = COMPONENT_STATUS.SUCCESS;
    sos.components.backend.error = null;
  }
  await sos.populate([
    { path: 'userId', select: 'username mobileNumber email' },
    { path: 'collectionId', select: 'name type' },
  ]);
  return sos;
}

/** Owner ONLY — used for actions a user performs on their own emergency (report location/media, cancel, start/ping live location). Admins deliberately cannot trigger these on someone else's behalf. */
async function getOwnedSosOrThrow(id, reqUser, message) {
  const sos = await getSosOrThrow(id);
  if (String(sos.userId) !== String(reqUser.id)) {
    throw ApiError.forbidden(message || 'You do not have permission to modify this SOS');
  }
  return sos;
}

/**
 * Creates an SOS for the authenticated user.
 *
 * SECURITY: userId/collectionId are NEVER read from the request body —
 * the user is loaded fresh from the database by their authenticated id,
 * and their collection comes from that database record. There is no
 * parameter through which a caller could create an SOS "as" someone else
 * or attach it to a collection other than their own.
 *
 * IDEMPOTENCY: if `idempotencyKey` is supplied (offline-sync retries)
 * and an SOS with that (userId, idempotencyKey) pair already exists,
 * that existing record is returned instead of creating a duplicate —
 * including when two near-simultaneous retries race each other (the
 * unique index on (userId, idempotencyKey) is the final backstop; a
 * resulting duplicate-key error is treated as "the other retry won",
 * not as a real conflict).
 */
async function createSos({ userId, idempotencyKey, location, emergencyMessage, incidentType = SOS_TYPES.PRIMARY }) {
  const user = await User.findById(userId);
  if (!user) {
    throw ApiError.unauthorized('User no longer exists');
  }
  const primaryCollectionId = user.collectionId || (user.groupMemberships && user.groupMemberships.length > 0 ? (user.groupMemberships[0].collectionId?._id || user.groupMemberships[0].collectionId) : null);
  if (!primaryCollectionId) {
    throw ApiError.badRequest('You are not assigned to a collection and cannot trigger an SOS');
  }

  if (idempotencyKey) {
    const existing = await Sos.findOne({ userId, idempotencyKey });
    if (existing) return { sos: existing, alreadyExisted: true };
  }

  // Multiple SOS events are valid for the same user.
  // Only the client-generated idempotency key de-duplicates retries of the
  // same activation request; there is intentionally no user-wide open-SOS lock.

  const normalizedType = Object.values(SOS_TYPES).includes(incidentType)
    ? incidentType
    : SOS_TYPES.PRIMARY;

  let sos;
  try {
    sos = await Sos.create({
      userId: user._id,
      collectionId: primaryCollectionId,
      organizationId: user.organizationId || null,
      emergencyMessage: resolveEmergencyMessage(user, emergencyMessage),
      emergencyToken: generateEmergencyToken(),
      idempotencyKey: idempotencyKey || undefined,
      status: SOS_STATUS.ACTIVE,
      incidentType: normalizedType,
      activatedAt: new Date(),
      components: {
        backend: {status: COMPONENT_STATUS.SUCCESS, error: null},
      },
    });
      } catch (err) {
    if (err.code === 11000 && idempotencyKey) {
      const existing = await Sos.findOne({ userId, idempotencyKey });
      if (existing) return { sos: existing, alreadyExisted: true };
    }
    throw err;
  }

  if (location && location.latitude !== undefined && location.longitude !== undefined) {
    sos.location = {
      latitude: location.latitude,
      longitude: location.longitude,
      ...(location.accuracy !== undefined ? {accuracy: location.accuracy} : {}),
      capturedAt: location.capturedAt && !isNaN(new Date(location.capturedAt).getTime())
        ? new Date(location.capturedAt) : new Date(),
      ...(location.source ? {source: String(location.source).trim().toLowerCase()} : {}),
      ...(location.providerTimestamp && !isNaN(new Date(location.providerTimestamp).getTime())
        ? {providerTimestamp: new Date(location.providerTimestamp)} : {}),
      status: location.source === 'last_known' ? LOCATION_STATUS.LAST_KNOWN : COMPONENT_STATUS.SUCCESS,
      error: null,
    };
    await sos.save();
  }

  // The emergency record is durable at this point. Dispatch is deliberately
  // started after the response path so a slow provider cannot delay SOS
  // creation; dispatchSos isolates and records each channel failure.
  void dispatchService.dispatchSos(sos).catch((err) => {
    logger.error('SOS dispatch failed unexpectedly', {
      sosId: String(sos._id),
      error: err?.message || 'SOS dispatch failed unexpectedly',
    });
  });

  if (sos.incidentType !== SOS_TYPES.ASSISTANT) {
    void videoCallService.initiateSosVideoCallRouting(sos).catch((err) => {
      logger.warn('SOS video-call routing failed or skipped', {
        sosId: String(sos._id),
        error: err?.message || 'Video-call routing error',
      });
    });
  }

  wsHub.broadcastEvent({
    eventType: sos.incidentType === SOS_TYPES.ASSISTANT ? 'assistant_sos_created' : 'primary_sos_created',
    eventId: `sos:${sos._id}`,
    collectionId: String(sos.collectionId),
    payload: {
      sosId: String(sos._id),
      incidentType: sos.incidentType,
      userId: String(sos.userId),
      status: sos.status,
    },
  });

  return { sos, alreadyExisted: false };
}

/**
 * The owner explicitly starts server dispatch only after the client has
 * persisted available location/media/local telephony results. The conditional
 * activation makes this one-shot: retries after success cannot resend email
 * or push notifications.
 */
async function dispatchSosAfterPersistence(id, reqUser) {
  await getOwnedSosOrThrow(id, reqUser, 'You do not have permission to dispatch this SOS');
  const activated = await activateSosIfPending({ sosId: id });
  if (!activated) {
    throw ApiError.conflict('SOS dispatch has already started or is no longer pending');
  }
  return getSosById(id, reqUser);
}

async function listSos(query, reqUser) {
  const { page, limit, skip } = parsePagination(query);
  const orgScope = resolveTenantScope(reqUser, query.organizationId);
  const filter = {
    ...buildOrganizationFilter(orgScope),
    pendingDeletion: { $ne: true },
  };

  if (isAdmin(reqUser)) {
    if (query.status && query.status !== 'all') filter.status = query.status;
    if (query.collectionId) filter.collectionId = query.collectionId;
    if (query.userId) filter.userId = query.userId;
  } else if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const leaderGroupIds = [];
    if (reqUser.collectionId) leaderGroupIds.push(String(reqUser.collectionId));
    if (Array.isArray(reqUser.groupMemberships)) {
      for (const m of reqUser.groupMemberships) {
        const cid = m?.collectionId?._id || m?.collectionId;
        if (cid) leaderGroupIds.push(String(cid));
      }
    }
    const allowedIds = [...new Set(leaderGroupIds)];
    if (query.collectionId) {
      if (!allowedIds.includes(String(query.collectionId))) {
        throw ApiError.forbidden('You do not have permission to access SOS records for this group');
      }
      filter.collectionId = query.collectionId;
      if (query.scope === 'feed') {
        filter.userId = { $ne: reqUser.id };
      }
    } else if (query.scope === 'feed') {
      filter.collectionId = { $in: allowedIds };
      filter.userId = { $ne: reqUser.id };
    } else {
      filter.$or = [{ collectionId: { $in: allowedIds } }, { userId: reqUser.id }];
    }
    if (query.status && query.status !== 'all') filter.status = query.status;
  } else if (query.scope === 'feed') {
    const userGroupIds = [];
    if (reqUser.collectionId) userGroupIds.push(String(reqUser.collectionId));
    if (Array.isArray(reqUser.groupMemberships)) {
      for (const m of reqUser.groupMemberships) {
        const cid = m?.collectionId?._id || m?.collectionId;
        if (cid) userGroupIds.push(String(cid));
      }
    }
    const allowedGroupIds = [...new Set(userGroupIds)];
    filter.collectionId = allowedGroupIds.length > 0 ? { $in: allowedGroupIds } : '__none__';
    filter.userId = { $ne: reqUser.id };
    filter.incidentType = { $ne: SOS_TYPES.ASSISTANT };
    filter.status = SOS_STATUS.ACTIVE;
    if (query.status && query.status !== 'all') {
      filter.status = query.status === SOS_STATUS.DEACTIVATED ? '__none__' : query.status;
    } else {
      filter.status = { $ne: SOS_STATUS.DEACTIVATED };
    }
  } else {
    // Default for ROLES.USER: own non-deactivated SOS records (Safety History)
    filter.userId = reqUser.id;
    if (query.status && query.status !== 'all') {
      filter.status = query.status === SOS_STATUS.DEACTIVATED ? '__none__' : query.status;
    } else {
      filter.status = { $ne: SOS_STATUS.DEACTIVATED };
    }
  }

  if (query.incidentType && query.incidentType !== 'all') {
    if (reqUser.role === ROLES.USER && query.scope === 'feed' && query.incidentType === SOS_TYPES.ASSISTANT) {
      filter.incidentType = '__none__';
    } else {
      filter.incidentType = query.incidentType;
    }
  }

  if (query.startDate || query.endDate) {
    filter.createdAt = {};
    if (query.startDate) {
      filter.createdAt.$gte = new Date(query.startDate);
    }
    if (query.endDate) {
      filter.createdAt.$lte = new Date(query.endDate);
    }
  }

  const [items, total] = await Promise.all([
    Sos.find(filter)
      .populate('userId', 'username mobileNumber email')
      .populate('collectionId', 'name type')
      .sort({ createdAt: -1 }).skip(skip).limit(limit),
    Sos.countDocuments(filter),
  ]);

  return { items, meta: buildPaginationMeta({ page, limit, total }) };
}

async function getSosReports(query, reqUser) {
  const dateRange = resolveReportDateRange(query);
  const orgScope = resolveTenantScope(reqUser, query.organizationId);
  const filter = {
    ...buildOrganizationFilter(orgScope),
    createdAt: {
      $gte: dateRange.startDate,
      $lte: dateRange.endDate,
    },
  };

  // Role-based authorization & data isolation
  if (isAdmin(reqUser)) {
    if (query.userId) {
      filter.userId = query.userId;
    }
    if (query.collectionId) {
      filter.collectionId = query.collectionId;
    }
  } else {
    // Regular users can strictly only see their own records
    filter.userId = reqUser.id;
  }

  if (query.status && query.status !== 'all') {
    filter.status = query.status;
  }
  if (query.incidentType && query.incidentType !== 'all') {
    filter.incidentType = query.incidentType;
  }

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(1000, Math.max(1, parseInt(query.limit, 10) || 200));
  const skip = (page - 1) * limit;

  const [records, totalCount, activeCount, deactivatedCount] = await Promise.all([
    Sos.find(filter)
      .populate('userId', 'username mobileNumber email')
      .populate('collectionId', 'name type')
      .populate('cancelledBy', 'username')
      .populate('deactivatedBy', 'username')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Sos.countDocuments(filter),
    Sos.countDocuments({ ...filter, status: SOS_STATUS.ACTIVE }),
    Sos.countDocuments({ ...filter, status: SOS_STATUS.DEACTIVATED }),
  ]);

  const formattedRecords = records.map((sos) => {
    const user = sos.userId || {};
    const collection = sos.collectionId || {};
    const loc = sos.location || {};
    const hasCoordinates = loc.latitude != null && loc.longitude != null;

    let durationFormatted = 'Not Available';
    let durationSeconds = null;
    const createdAtTime = sos.createdAt ? new Date(sos.createdAt).getTime() : null;

    if (createdAtTime) {
      let endTime = null;
      if (sos.deactivatedAt) {
        endTime = new Date(sos.deactivatedAt).getTime();
      } else if (sos.cancelledAt) {
        endTime = new Date(sos.cancelledAt).getTime();
      } else if (sos.status === SOS_STATUS.ACTIVE) {
        endTime = Date.now();
      }

      if (endTime && endTime >= createdAtTime) {
        durationSeconds = Math.round((endTime - createdAtTime) / 1000);
        const hours = Math.floor(durationSeconds / 3600);
        const minutes = Math.floor((durationSeconds % 3600) / 60);
        const seconds = durationSeconds % 60;
        if (hours > 0) {
          durationFormatted = `${hours}h ${minutes}m ${seconds}s`;
        } else if (minutes > 0) {
          durationFormatted = `${minutes}m ${seconds}s`;
        } else {
          durationFormatted = `${seconds}s`;
        }
      }
    }

    const comps = sos.components || {};

    return {
      id: String(sos._id),
      eventId: String(sos._id),
      incidentType: sos.incidentType || SOS_TYPES.PRIMARY,
      status: sos.status,
      statusLabel: sos.status ? (sos.status === 'deactivated' ? 'Deactivated' : sos.status.charAt(0).toUpperCase() + sos.status.slice(1)) : 'Unknown',
      createdAt: sos.createdAt,
      dateFormatted: sos.createdAt ? new Date(sos.createdAt).toLocaleDateString() : 'Not Available',
      timeFormatted: sos.createdAt ? new Date(sos.createdAt).toLocaleTimeString() : 'Not Available',
      emergencyMessage: sos.emergencyMessage || 'Not Available',
      duration: durationFormatted,
      durationSeconds,
      activatedAt: sos.activatedAt || sos.createdAt,
      deactivatedAt: sos.deactivatedAt || null,
      cancelledAt: sos.cancelledAt || null,
      deactivatedBy: sos.deactivatedBy ? (sos.deactivatedBy.username || String(sos.deactivatedBy)) : null,
      cancelledBy: sos.cancelledBy ? (sos.cancelledBy.username || String(sos.cancelledBy)) : null,

      user: {
        id: user._id ? String(user._id) : (user.id || 'Not Available'),
        name: user.username || 'Not Available',
        mobileNumber: user.mobileNumber || 'Not Available',
        email: user.email || 'Not Available',
        groupName: collection.name || 'Not Available',
        groupType: collection.type || 'Not Available',
      },

      location: {
        latitude: hasCoordinates ? loc.latitude : null,
        longitude: hasCoordinates ? loc.longitude : null,
        accuracy: loc.accuracy != null ? `${loc.accuracy.toFixed(1)}m` : 'Not Available',
        capturedAt: loc.capturedAt || 'Not Available',
        source: loc.source || 'GPS',
        status: loc.status || 'Not Available',
        coordinatesText: hasCoordinates ? `${loc.latitude.toFixed(6)}, ${loc.longitude.toFixed(6)}` : 'Location Not Available',
        mapsUrl: hasCoordinates ? `https://maps.google.com/?q=${loc.latitude},${loc.longitude}` : null,
      },

      media: {
        frontImage: {
          available: comps.frontImage?.status === COMPONENT_STATUS.SUCCESS,
          status: comps.frontImage?.status || 'Not Available',
          mimeType: comps.frontImage?.mimeType || null,
          hasStorageRef: Boolean(comps.frontImage?.storageRef),
        },
        backImage: {
          available: comps.backImage?.status === COMPONENT_STATUS.SUCCESS,
          status: comps.backImage?.status || 'Not Available',
          mimeType: comps.backImage?.mimeType || null,
          hasStorageRef: Boolean(comps.backImage?.storageRef),
        },
        audio: {
          available: comps.audio?.status === COMPONENT_STATUS.SUCCESS,
          status: comps.audio?.status || 'Not Available',
          mimeType: comps.audio?.mimeType || null,
          hasStorageRef: Boolean(comps.audio?.storageRef),
        },
      },

      channels: {
        sms: comps.sms?.status || 'Not Available',
        email: comps.email?.status || 'Not Available',
        push: comps.push?.status || 'Not Available',
        call: comps.call?.status || 'Not Available',
      },
    };
  });

  return {
    reportMeta: {
      period: dateRange.period,
      formattedPeriodLabel: dateRange.formattedLabel,
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      startDateFormatted: dateRange.startDateFormatted,
      endDateFormatted: dateRange.endDateFormatted,
      filenameSuffix: dateRange.filenameSuffix,
      generatedAt: new Date().toISOString(),
      generatedBy: {
        id: String(reqUser.id || reqUser._id),
        username: reqUser.username || 'dot SOS User',
        role: reqUser.role,
        mobileNumber: reqUser.mobileNumber || null,
        email: reqUser.email || null,
      },
      summary: {
        totalRecords: totalCount,
        activeRecords: activeCount,
        deactivatedRecords: deactivatedCount,
        cancelledRecords: totalCount - activeCount - deactivatedCount,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalCount / limit) || 1,
      },
    },
    records: formattedRecords,
  };
}

/**
 * User-only cancellation, valid only while PENDING. Uses the same
 * atomic-conditional-update pattern as activation so a cancel racing
 * against activation is resolved safely: whichever update runs first
 * (in the database, not in wall-clock arrival order) wins.
 */
async function cancelSos(id, reqUser) {
  const sos = await getOwnedSosOrThrow(id, reqUser, 'You do not have permission to cancel this SOS');

  if (sos.status !== SOS_STATUS.PENDING) {
    throw ApiError.conflict('This SOS can no longer be cancelled');
  }

  const updated = await Sos.findOneAndUpdate(
    { _id: id, status: SOS_STATUS.PENDING },
    { $set: { status: SOS_STATUS.CANCELLED, cancelledAt: new Date(), cancelledBy: reqUser.id } },
    { returnDocument: 'after' }
  );

  if (!updated) {
    // Lost the race against activation.
    throw ApiError.conflict('This SOS can no longer be cancelled');
  }

  await schedulerService.cancelJobsForSos(JOB_TYPE_SOS_ACTIVATION, id);

  return updated;
}

/**
 * Admin-only deactivation (enforced by route-level authorize(ROLES.ADMIN)),
 * valid only while ACTIVE. Also stops live location sharing if it was
 * running — deactivating the SOS and "stop sharing" are different
 * operations, but an emergency that's been deactivated can't keep
 * broadcasting live location either.
 */
function assertLeaderOrAdminSosAccess(sos, reqUser) {
  assertSameOrganization(reqUser, sos.organizationId);
  if (isAdmin(reqUser)) return;
  if (reqUser.role !== ROLES.PEOPLE_LEADER) {
    throw ApiError.forbidden('Only Super Admin or authorized People Leaders can perform this action');
  }
  const allowedIds = new Set();
  if (reqUser.collectionId) allowedIds.add(String(reqUser.collectionId));
  if (Array.isArray(reqUser.groupMemberships)) {
    for (const m of reqUser.groupMemberships) {
      const cid = m?.collectionId?._id || m?.collectionId;
      if (cid) allowedIds.add(String(cid));
    }
  }
  if (!allowedIds.has(String(sos.collectionId))) {
    throw ApiError.forbidden('You do not have permission to manage SOS records for this group');
  }
}

async function deactivateSos(id, reqUser) {
  const sos = await getSosOrThrow(id);
  assertLeaderOrAdminSosAccess(sos, reqUser);

  if (sos.status !== SOS_STATUS.ACTIVE) {
    throw ApiError.conflict('Only an active SOS can be deactivated');
  }

  const updated = await Sos.findOneAndUpdate(
    { _id: id, status: SOS_STATUS.ACTIVE },
    { $set: { status: SOS_STATUS.DEACTIVATED, deactivatedAt: new Date(), deactivatedBy: reqUser.id } },
    { returnDocument: 'after' }
  );

  if (!updated) {
    throw ApiError.conflict('This SOS can no longer be deactivated');
  }

  if (updated.liveLocation.status === LIVE_LOCATION_STATUS.ACTIVE) {
    await stopLiveLocationInternal(id, LIVE_LOCATION_STATUS.STOPPED_SOS_DEACTIVATED);
    updated.liveLocation.status = LIVE_LOCATION_STATUS.STOPPED_SOS_DEACTIVATED;
  }

  await auditService.recordAuditEvent({
    actorId: reqUser.id,
    actorRole: reqUser.role,
    organizationId: updated.organizationId || null,
    action: 'sos.deactivate',
    targetResource: 'Sos',
    targetId: updated._id,
    outcome: 'success',
  });

  return updated;
}

async function resolveSos(id, reqUser) {
  const sos = await getSosOrThrow(id);
  assertLeaderOrAdminSosAccess(sos, reqUser);

  if (sos.status !== SOS_STATUS.ACTIVE) {
    throw ApiError.conflict('Only an active SOS can be resolved');
  }

  const updated = await Sos.findOneAndUpdate(
    { _id: id, status: SOS_STATUS.ACTIVE },
    { $set: { status: SOS_STATUS.RESOLVED, resolvedAt: new Date(), resolvedBy: reqUser.id } },
    { returnDocument: 'after' }
  );

  if (!updated) {
    throw ApiError.conflict('This SOS can no longer be resolved');
  }

  if (updated.liveLocation.status === LIVE_LOCATION_STATUS.ACTIVE) {
    await stopLiveLocationInternal(id, LIVE_LOCATION_STATUS.STOPPED_SOS_DEACTIVATED);
    updated.liveLocation.status = LIVE_LOCATION_STATUS.STOPPED_SOS_DEACTIVATED;
  }

  await auditService.recordAuditEvent({
    actorId: reqUser.id,
    actorRole: reqUser.role,
    organizationId: updated.organizationId || null,
    action: 'sos.resolve',
    targetResource: 'Sos',
    targetId: updated._id,
    outcome: 'success',
  });

  return updated;
}

async function deleteSos(id, reqUser, reason = '') {
  if (!isAdmin(reqUser) && reqUser.role !== ROLES.PEOPLE_LEADER) {
    throw ApiError.forbidden('Only an admin or people leader can delete an SOS');
  }
  const sos = await getSosOrThrow(id);
  assertSameOrganization(reqUser, sos.organizationId);
  if (sos.legalHold) {
    throw ApiError.forbidden('This SOS incident is under legal hold and cannot be deleted');
  }
  if (sos.liveLocation?.status === LIVE_LOCATION_STATUS.ACTIVE) {
    await stopLiveLocationInternal(id, LIVE_LOCATION_STATUS.STOPPED_SOS_DEACTIVATED);
  }
  const crypto = require('crypto');
  const deletionBatchId = crypto.randomUUID();
  const now = new Date();
  const trimmedReason = String(reason || 'SOS soft deleted').trim();
  const { upsertTrashEntry } = require('../deletions/softDelete.service');
  const { DELETION_RECORD_TYPES } = require('../deletions/deletionRequest.model');

  await Promise.all([
    Sos.updateOne(
      { _id: sos._id },
      {
        $set: {
          isDeleted: true,
          pendingDeletion: true,
          deletedAt: now,
          deletedBy: reqUser.id,
          deletedByRole: reqUser.role,
          deletionReason: trimmedReason,
          deletionBatchId,
          deletionType: 'sos_soft_delete',
        },
      }
    ),
    schedulerService.cancelJobsForSos(JOB_TYPE_LIVE_LOCATION_EXPIRY, id),
    upsertTrashEntry({
      organizationId: sos.organizationId || null,
      reqUser,
      recordType: DELETION_RECORD_TYPES.SOS,
      recordId: sos._id,
      recordLabel: `${sos.incidentType === 'assistant' ? 'Assistant SOS' : 'Primary SOS'} (${String(sos._id).slice(-6)})`,
      reason: trimmedReason,
      deletionBatchId,
      deletionType: 'sos_soft_delete',
      recordSnapshot: { incidentType: sos.incidentType, status: sos.status },
    }),
    auditService.recordAuditEvent({
      actorId: reqUser.id,
      actorRole: reqUser.role,
      organizationId: sos.organizationId || null,
      action: 'sos.delete',
      targetResource: 'Sos',
      targetId: sos._id,
      outcome: 'success',
      metadata: { softDeleted: true, deletionBatchId, reason: trimmedReason },
    }),
  ]);
  return sos;
}

/** Owner reports (or corrects) their SOS's initial location capture. */
async function reportLocation(id, reqUser, payload) {
  const sos = await getOwnedSosOrThrow(id, reqUser, 'You do not have permission to update this SOS location');

  if (![SOS_STATUS.PENDING, SOS_STATUS.ACTIVE].includes(sos.status)) {
    throw ApiError.conflict('Location can only be reported while the SOS is pending or active');
  }

  const isFailure = payload.status === COMPONENT_STATUS.FAILED;
  const update = isFailure
    ? {
        'location.status': COMPONENT_STATUS.FAILED,
        'location.error': payload.error,
        'location.capturedAt': new Date(),
      }
    : {
        'location.status': payload.source === 'last_known' ? LOCATION_STATUS.LAST_KNOWN : COMPONENT_STATUS.SUCCESS,
        'location.error': null,
        'location.latitude': payload.latitude,
        'location.longitude': payload.longitude,
        'location.accuracy': payload.accuracy ?? null,
        'location.capturedAt': payload.capturedAt && !isNaN(new Date(payload.capturedAt).getTime())
          ? new Date(payload.capturedAt) : new Date(),
        'location.source': payload.source ? String(payload.source).trim().toLowerCase() : null,
        'location.providerTimestamp': payload.providerTimestamp && !isNaN(new Date(payload.providerTimestamp).getTime())
          ? new Date(payload.providerTimestamp) : null,
      };

  await Sos.updateOne({ _id: id }, { $set: update });
  return getSosById(id, reqUser);
}

/** Owner reports a media component's result (never the binary itself). */
async function reportMedia(id, reqUser, componentName, payload) {
  const sos = await getOwnedSosOrThrow(id, reqUser, 'You do not have permission to update this SOS media');

  if (![SOS_STATUS.PENDING, SOS_STATUS.ACTIVE].includes(sos.status)) {
    throw ApiError.conflict('Media can only be reported while the SOS is pending or active');
  }
  if (sos.incidentType === SOS_TYPES.ASSISTANT && ['frontImage', 'backImage', 'audio'].includes(componentName)) {
    throw ApiError.badRequest('Assistant SOS does not capture or upload camera images or audio');
  }

  const status = [COMPONENT_STATUS.FAILED, COMPONENT_STATUS.UNSUPPORTED, COMPONENT_STATUS.SKIPPED].includes(payload.status)
    ? payload.status
    : COMPONENT_STATUS.SUCCESS;
  if (status === COMPONENT_STATUS.SUCCESS) {
    const storageRef = String(payload.storageRef || '').trim();
    const orgSegment = sos.organizationId ? String(sos.organizationId) : 'unassigned';
    const dateSegment = new Date(sos.createdAt || Date.now()).toISOString().slice(0, 10);
    const ownedPrefixes = [
      `organizations/${orgSegment}/incidents/${dateSegment}/${id}/`,
      `sos/${id}/`,
    ];
    if (!storageRef || storageRef.includes('..') || storageRef.startsWith('/') || !ownedPrefixes.some(prefix => storageRef.startsWith(prefix))) {
      throw ApiError.badRequest('Storage reference is not associated with this SOS');
    }
    try {
      await storageProvider.readStream(storageRef);
    } catch (err) {
      if (err?.statusCode === 404 || err?.code === 'NoSuchKey') {
        throw ApiError.badRequest('Storage reference does not identify an uploaded media object');
      }
      throw err;
    }
  }
  await setComponentStatus(id, componentName, status, {
    error: status === COMPONENT_STATUS.FAILED ? payload.error : null,
    storageRef: status === COMPONENT_STATUS.SUCCESS ? payload.storageRef : null,
    mimeType: status === COMPONENT_STATUS.SUCCESS ? payload.mimeType || null : null,
  });

  return getSosById(id, reqUser);
}

async function reportServiceResult(id, reqUser, componentName, payload) {
  const sos = await getOwnedSosOrThrow(id, reqUser, 'You do not have permission to update this SOS service');
  if (![SOS_STATUS.PENDING, SOS_STATUS.ACTIVE].includes(sos.status)) {
    throw ApiError.conflict('Service results can only be reported while the SOS is pending or active');
  }
  const status = payload.status;
  await setComponentStatus(id, componentName, status, {
    error: [COMPONENT_STATUS.FAILED, COMPONENT_STATUS.UNSUPPORTED, COMPONENT_STATUS.SKIPPED].includes(status)
      ? payload.error || null
      : null,
    ...(payload.message !== undefined ? { message: payload.message } : {}),
    ...(Array.isArray(payload.recipients) ? { recipients: payload.recipients } : {}),
    ...(payload.recipientCount !== undefined ? { recipientCount: payload.recipientCount } : {}),
    ...(payload.sentAt ? { sentAt: new Date(payload.sentAt) } : {}),
  });
  return getSosById(id, reqUser);
}

/**
 * Owner uploads an actual media file (front/back image, 5-second audio).
 * Stores the bytes via the storage provider abstraction, then records
 * the result through the exact same reportMedia() path a client-side
 * "report only" call would use — so success/failure recording behaves
 * identically either way, and this function adds no new component-status
 * logic of its own.
 *
 * A storage failure is recorded as a FAILED component, never as an SOS
 * failure and never by pretending the upload succeeded — consistent
 * with every other component in this module.
 */
async function uploadMedia(id, reqUser, componentName, file) {
  const sos = await getOwnedSosOrThrow(id, reqUser, 'You do not have permission to upload media for this SOS');
  if (![SOS_STATUS.PENDING, SOS_STATUS.ACTIVE].includes(sos.status)) {
    throw ApiError.conflict('Media can only be uploaded while the SOS is pending or active');
  }
  if (sos.incidentType === SOS_TYPES.ASSISTANT && ['frontImage', 'backImage', 'audio'].includes(componentName)) {
    throw ApiError.badRequest('Assistant SOS does not capture or upload camera images or audio');
  }

  try {
    const orgSegment = sos.organizationId ? String(sos.organizationId) : 'unassigned';
    const dateSegment = new Date(sos.createdAt || Date.now()).toISOString().slice(0, 10);
    const incidentFolder = `organizations/${orgSegment}/incidents/${dateSegment}/${id}`;
    const storageRef = await storageProvider.store({
      buffer: file.buffer,
      folder: incidentFolder,
      originalFilename: file.originalname,
      contentType: file.mimetype,
    });
    if (env.storage.provider === 'r2') {
      const metadataPayload = Buffer.from(
        JSON.stringify({
          sosId: String(id),
          organizationId: sos.organizationId ? String(sos.organizationId) : null,
          collectionId: sos.collectionId ? String(sos.collectionId) : null,
          component: componentName,
          storageRef,
          uploadedAt: new Date().toISOString(),
        }),
        'utf8'
      );
      void storageProvider.store({
        buffer: metadataPayload,
        folder: incidentFolder,
        originalFilename: 'metadata.json',
        contentType: 'application/json',
      }).catch(() => {});
    }
    return reportMedia(id, reqUser, componentName, {
      status: COMPONENT_STATUS.SUCCESS,
      storageRef,
      mimeType: file.mimetype,
    });
  } catch (err) {
    return reportMedia(id, reqUser, componentName, {
      status: COMPONENT_STATUS.FAILED,
      error: err.message || 'Media upload failed',
    });
  }
}
async function startLiveLocation(id, reqUser) {
  const sos = await getOwnedSosOrThrow(id, reqUser, 'You do not have permission to start live location for this SOS');
  await assertOrganizationFeature(sos.organizationId, 'locationTracking');
  await consentService.assertLocationTrackingConsent(sos.userId, sos.organizationId);

  if (sos.status !== SOS_STATUS.ACTIVE) {
    throw ApiError.conflict('Live location can only be started for an active SOS');
  }
  if (sos.liveLocation.status === LIVE_LOCATION_STATUS.ACTIVE) {
    throw ApiError.conflict('Live location is already active for this SOS');
  }

  const now = new Date();
  const maxHours = Math.max(1, Number(env.sos.liveLocationMaxDurationHours) || 3);
  const expiresAt = new Date(now.getTime() + maxHours * 60 * 60 * 1000);

  const updated = await Sos.findOneAndUpdate(
    { _id: id, status: SOS_STATUS.ACTIVE, 'liveLocation.status': { $ne: LIVE_LOCATION_STATUS.ACTIVE } },
    {
      $set: {
        'liveLocation.status': LIVE_LOCATION_STATUS.ACTIVE,
        'liveLocation.startedAt': now,
        'liveLocation.stoppedAt': null,
        'liveLocation.expiresAt': expiresAt,
      },
    },
    { returnDocument: 'after' }
  );

  if (!updated) {
    throw ApiError.conflict('Live location could not be started');
  }

  await schedulerService.scheduleJob(JOB_TYPE_LIVE_LOCATION_EXPIRY, { sosId: String(id) }, expiresAt);
  return updated;
}

/** Owner only. */
async function pingLiveLocation(id, reqUser, { latitude, longitude, accuracy, capturedAt, source }) {
  const sos = await getOwnedSosOrThrow(id, reqUser, 'You do not have permission to update this SOS live location');
  await assertOrganizationFeature(sos.organizationId, 'locationTracking');
  await consentService.assertLocationTrackingConsent(sos.userId, sos.organizationId);
  await enforceLiveLocationExpiry(sos);

  if (sos.status !== SOS_STATUS.ACTIVE || sos.liveLocation.status !== LIVE_LOCATION_STATUS.ACTIVE) {
    throw ApiError.conflict('Live location is not currently active for this SOS');
  }

  const pingTime = (capturedAt && !isNaN(new Date(capturedAt).getTime())) ? new Date(capturedAt) : new Date();
  await LiveLocationUpdate.create({
    sosId: sos._id, organizationId: sos.organizationId || null, latitude, longitude, accuracy: accuracy ?? null, capturedAt: pingTime,
    source: source ? String(source).trim().toLowerCase() : null,
  });

  const currentCapturedAt = sos.liveLocation?.lastLocation?.capturedAt
    ? new Date(sos.liveLocation.lastLocation.capturedAt).getTime()
    : 0;

  if (pingTime.getTime() >= currentCapturedAt) {
    await Sos.updateOne(
      { _id: id },
      { $set: { 'liveLocation.lastLocation': {
        latitude, longitude, accuracy: accuracy ?? null, capturedAt: pingTime,
        source: source ? String(source).trim().toLowerCase() : null,
      } } }
    );
  }

  return { latitude, longitude, accuracy: accuracy ?? null, capturedAt: pingTime, source: source || null };
}

/**
 * Owner OR admin. Distinguishes who stopped it: if the actor IS the
 * SOS's own owner, it's recorded as user-stopped even if that user also
 * happens to hold the admin role; otherwise it's admin-stopped.
 */
async function stopLiveLocation(id, reqUser, { reason = '', source = '' } = {}) {
  const sos = await getSosOrThrow(id);
  const stoppedByOwner = String(sos.userId) === String(reqUser.id);
  if (!stoppedByOwner) {
    assertSameOrganization(reqUser, sos.organizationId);
    if (reqUser.role === ROLES.ADMIN) {
      // Authorized within organization scope
    } else if (reqUser.role === ROLES.PEOPLE_LEADER) {
      const leaderGroups = [];
      if (reqUser.collectionId) leaderGroups.push(String(reqUser.collectionId._id || reqUser.collectionId));
      if (Array.isArray(reqUser.groupMemberships)) {
        for (const m of reqUser.groupMemberships) {
          const cid = m?.collectionId?._id || m?.collectionId;
          if (cid) leaderGroups.push(String(cid));
        }
      }
      if (!sos.collectionId || !leaderGroups.includes(String(sos.collectionId))) {
        throw ApiError.forbidden('You do not have permission to stop sharing for an SOS outside your assigned groups');
      }
    } else {
      throw ApiError.forbidden('You do not have permission to stop this SOS live location');
    }
  }

  if (sos.liveLocation.status !== LIVE_LOCATION_STATUS.ACTIVE) {
    throw ApiError.conflict('Live location is not currently active for this SOS');
  }

  const targetStatus = stoppedByOwner ? LIVE_LOCATION_STATUS.STOPPED_BY_USER : LIVE_LOCATION_STATUS.STOPPED_BY_ADMIN;
  const defaultReason = stoppedByOwner
    ? 'Stopped by SOS owner'
    : reqUser.role === ROLES.PEOPLE_LEADER
      ? 'Stopped by People Leader'
      : 'Stopped by administrator';
  const defaultSource = stoppedByOwner
    ? 'user_app'
    : reqUser.role === ROLES.PEOPLE_LEADER
      ? 'people_leader_app'
      : 'admin_portal';

  await stopLiveLocationInternal(
    id,
    targetStatus,
    reqUser,
    reason || defaultReason,
    source || defaultSource
  );

  await auditService.recordAuditEvent({
    actorId: reqUser._id || reqUser.id,
    actorRole: reqUser.role,
    organizationId: sos.organizationId || null,
    action: 'sos.live_location.stop',
    targetResource: 'Sos',
    targetId: sos._id,
    outcome: 'success',
    metadata: {
      targetUserId: String(sos.userId),
      stoppedByRole: reqUser.role,
      reason: reason || defaultReason,
    },
  });

  return getSosById(id, reqUser);
}

async function deleteLiveLocationHistory(id, reqUser) {
  if (reqUser.role !== ROLES.ADMIN) {
    throw ApiError.forbidden('Only authorized Admins can delete SOS GPS history');
  }
  const sos = await getSosOrThrow(id);
  assertSameOrganization(reqUser, sos.organizationId);

  const result = await LiveLocationUpdate.deleteMany({ sosId: sos._id });
  await Sos.updateOne(
    { _id: sos._id },
    { $unset: { 'liveLocation.lastLocation': '' } }
  );

  await auditService.recordAuditEvent({
    actorId: reqUser._id || reqUser.id,
    actorRole: reqUser.role,
    organizationId: sos.organizationId || null,
    action: 'sos.live_location.delete',
    targetResource: 'Sos',
    targetId: sos._id,
    outcome: 'success',
    metadata: {
      targetUserId: String(sos.userId),
      deletedPoints: result.deletedCount || 0,
    },
  });

  return { deletedPoints: result.deletedCount || 0 };
}

async function listActiveSosLiveTracking(query = {}, reqUser) {
  const filter = {
    ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)),
    pendingDeletion: { $ne: true },
    'liveLocation.status': LIVE_LOCATION_STATUS.ACTIVE,
  };
  if (reqUser.role === ROLES.USER) {
    filter.userId = reqUser.id;
  } else if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const leaderGroups = [];
    if (reqUser.collectionId) leaderGroups.push(String(reqUser.collectionId));
    if (Array.isArray(reqUser.groupMemberships)) {
      for (const m of reqUser.groupMemberships) {
        const cid = m?.collectionId?._id || m?.collectionId;
        if (cid) leaderGroups.push(String(cid));
      }
    }
    filter.collectionId = { $in: leaderGroups };
  }

  const activeList = await Sos.find(filter)
    .populate('userId', 'fullName username email role')
    .populate('collectionId', 'name')
    .sort({ 'liveLocation.startedAt': -1 })
    .limit(100);

  const stillActive = [];
  for (const s of activeList) {
    await enforceLiveLocationExpiry(s);
    if (s.liveLocation.status === LIVE_LOCATION_STATUS.ACTIVE) {
      stillActive.push(s);
    }
  }
  return stillActive;
}

/**
 * Owner or admin — streams a stored media file back, after checking the
 * exact same authorization used for the rest of the SOS (see
 * assertOwnerOrAdmin) and that the component actually succeeded. This
 * is what makes media access "securely associated with the correct
 * SOS" per spec: there is no way to reach a file without first passing
 * this SOS's own authorization check.
 */
async function getMediaFileStream(id, reqUser, componentName) {
  const sos = await getSosById(id, reqUser); // owner-or-admin-or-collection-member
  const component = sos.components[componentName];

  if (!component || component.status !== COMPONENT_STATUS.SUCCESS || !component.storageRef) {
    throw ApiError.notFound('Media is not available for this component');
  }
  const orgSegment = sos.organizationId ? String(sos.organizationId) : 'unassigned';
  const dateSegment = new Date(sos.createdAt || Date.now()).toISOString().slice(0, 10);
  const ownedPrefixes = [
    `organizations/${orgSegment}/incidents/${dateSegment}/${id}/`,
    `sos/${id}/`,
  ];
  if (!ownedPrefixes.some(prefix => String(component.storageRef).startsWith(prefix))) {
    throw ApiError.forbidden('Media reference is not associated with this SOS');
  }

  return {
    stream: await storageProvider.readStream(component.storageRef),
    mimeType: component.mimeType || (componentName === 'audio' ? 'audio/mp4' : 'image/jpeg'),
  };
}

async function getLiveLocation(id, reqUser, query = {}) {
  const sos = await getSosById(id, reqUser); // owner-or-admin + expiry enforcement
  const { page, limit, skip } = parsePagination(query);

  const [pings, total] = await Promise.all([
    LiveLocationUpdate.find({ sosId: id }).sort({ capturedAt: -1 }).skip(skip).limit(limit),
    LiveLocationUpdate.countDocuments({ sosId: id }),
  ]);

  return {
    sosStatus: sos.status,
    location: sos.location || null,
    liveLocation: sos.liveLocation,
    pings,
    meta: buildPaginationMeta({ page, limit, total }),
  };
}

module.exports = {
  resolveEmergencyMessage,
  createSos,
  listSos,
  getSosById,
  dispatchSosAfterPersistence,
  cancelSos,
  deactivateSos,
  resolveSos,
  deleteSos,
  reportLocation,
  reportMedia,
  reportServiceResult,
  uploadMedia,
  startLiveLocation,
  pingLiveLocation,
  stopLiveLocation,
  getLiveLocation,
  deleteLiveLocationHistory,
  listActiveSosLiveTracking,
  getMediaFileStream,
  getSosReports,
};
