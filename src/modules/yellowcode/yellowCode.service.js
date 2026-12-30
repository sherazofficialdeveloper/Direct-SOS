const YellowCode = require('./yellowCode.model');
const { YELLOW_RISK_LEVELS, YELLOW_STATUS } = require('./yellowCode.model');
const YellowCodeGeofenceEvent = require('./yellowCodeGeofenceEvent.model');
const { GEOFENCE_EVENT_TYPES, GEOFENCE_NOTIFICATION_STATUS } = require('./yellowCodeGeofenceEvent.model');
const User = require('../users/user.model');
const Notification = require('../notifications/notification.model');
const pushProvider = require('../../services/push/push.provider');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const { resolveTenantScope, buildOrganizationFilter, assertSameOrganization } = require('../../utils/tenantScope');

const GEOFENCE_RADIUS_METERS = 50;

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getUserCollectionIds(user) {
  const ids = new Set();
  if (user.collectionId) ids.add(String(user.collectionId._id || user.collectionId));
  for (const m of user.groupMemberships || []) {
    const cid = m?.collectionId?._id || m?.collectionId;
    if (cid) ids.add(String(cid));
  }
  return Array.from(ids);
}

async function createYellowCode(reqUser, body = {}) {
  const lat = Number(body.latitude);
  const lng = Number(body.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
    throw ApiError.badRequest('Valid latitude and longitude are required for Yellow Code');
  }
  if (!Object.values(YELLOW_RISK_LEVELS).includes(body.riskLevel)) {
    throw ApiError.badRequest(`riskLevel must be one of: ${Object.values(YELLOW_RISK_LEVELS).join(', ')}`);
  }

  const user = await User.findById(reqUser.id).select('collectionId organizationId groupMemberships');
  const primaryCollectionId =
    user?.collectionId ||
    (user?.groupMemberships?.length ? (user.groupMemberships[0].collectionId?._id || user.groupMemberships[0].collectionId) : null);

  const created = await YellowCode.create({
    createdBy: reqUser.id,
    collectionId: primaryCollectionId,
    organizationId: user?.organizationId || null,
    riskLevel: body.riskLevel, // authoritative user-selected risk level
    riskCategory: String(body.riskCategory || '').trim(),
    notes: String(body.notes || '').trim(),
    address: String(body.address || '').trim(),
    latitude: lat,
    longitude: lng,
    status: YELLOW_STATUS.ACTIVE,
  });

  // Notify authorized People Leaders in the organization/group (non-blocking)
  if (user?.organizationId) {
    const leaderQuery = {
      organizationId: user.organizationId,
      deletedAt: null,
      status: 'active',
      _id: { $ne: reqUser.id },
      ...(primaryCollectionId ? {
        $or: [
          { collectionId: primaryCollectionId },
          { groupMemberships: { $elemMatch: { collectionId: primaryCollectionId, role: { $in: ['boss', 'people leader'] } } } },
        ],
      } : {}),
      role: ROLES.PEOPLE_LEADER,
    };
    const leaders = await User.find(leaderQuery).select('_id pushTokens').lean().catch(() => []);
    if (leaders.length > 0) {
      const title = `Yellow Code (${created.riskLevel} Risk)`;
      const bodyText = `${created.riskCategory || 'Hazard'} reported at ${created.address || 'marked location'}`;
      await Notification.insertMany(
        leaders.map((l) => ({
          recipientUserId: l._id,
          organizationId: user.organizationId,
          category: 'yellow_code',
          title,
          body: bodyText,
          deliveryStatus: 'pending',
          metadata: { yellowCodeId: String(created._id), riskLevel: created.riskLevel },
        })),
        { ordered: false }
      ).catch(() => {});
    }
  }

  return created;
}

async function checkProximity(reqUser, { latitude, longitude }) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
    throw ApiError.badRequest('Valid latitude and longitude are required');
  }

  const user = await User.findById(reqUser.id).select('collectionId groupMemberships pushTokens organizationId');
  const groupIds = getUserCollectionIds(user || reqUser);
  const filter = { status: YELLOW_STATUS.ACTIVE };
  if (reqUser.role !== ROLES.ADMIN) {
    filter.collectionId = { $in: groupIds };
    if (user?.organizationId) filter.organizationId = user.organizationId;
  }

  const activeCodes = await YellowCode.find(filter).populate('createdBy', 'username email');
  const triggeredAlerts = [];

  for (const code of activeCodes) {
    const distance = haversineMeters(lat, lng, code.latitude, code.longitude);
    const trackIdx = code.geofenceTracks.findIndex((t) => String(t.userId) === String(reqUser.id));
    const existingTrack = trackIdx >= 0 ? code.geofenceTracks[trackIdx] : null;

    if (distance <= GEOFENCE_RADIUS_METERS) {
      if (!existingTrack || !existingTrack.insideGeofence) {
        const now = new Date();
        if (existingTrack) {
          existingTrack.insideGeofence = true;
          existingTrack.lastNotifiedAt = now;
          existingTrack.lastDistanceMeters = Math.round(distance);
        } else {
          code.geofenceTracks.push({
            userId: reqUser.id,
            insideGeofence: true,
            lastNotifiedAt: now,
            lastDistanceMeters: Math.round(distance),
          });
        }
        await code.save();

        await YellowCodeGeofenceEvent.create({
          yellowCodeId: code._id,
          collectionId: code.collectionId || null,
          organizationId: code.organizationId || null,
          userId: reqUser.id,
          eventType: GEOFENCE_EVENT_TYPES.ENTER,
          occurredAt: now,
          eventAt: now,
          notificationStatus: GEOFENCE_NOTIFICATION_STATUS.SENT,
          source: 'foreground_gps',
        });

        const title = `Yellow Code (${code.riskLevel} Risk) Nearby`;
        const body = `${code.address || 'Marked location'} · ${Math.round(distance)}m away${code.notes ? ` — ${code.notes}` : ''}`;

        await Notification.create({
          recipientUserId: reqUser.id,
          category: 'yellow_code',
          title,
          body,
          metadata: {
            yellowCodeId: String(code._id),
            riskLevel: code.riskLevel,
            distanceMeters: Math.round(distance),
            address: code.address,
            notes: code.notes,
          },
        });

        const tokens = (user?.pushTokens || []).map((t) => t.token).filter(Boolean);
        if (tokens.length && typeof pushProvider.sendToToken === 'function') {
          await Promise.allSettled(
            tokens.map((token) =>
              pushProvider.sendToToken({
                token,
                title,
                body,
                data: { category: 'yellow_code', yellowCodeId: String(code._id) },
              })
            )
          );
        }

        triggeredAlerts.push({
          yellowCodeId: String(code._id),
          riskLevel: code.riskLevel,
          notes: code.notes,
          address: code.address,
          latitude: code.latitude,
          longitude: code.longitude,
          distanceMeters: Math.round(distance),
        });
      }
    } else if (existingTrack && existingTrack.insideGeofence) {
      // User exited 50m radius — reset so re-entry notifies again
      existingTrack.insideGeofence = false;
      existingTrack.lastDistanceMeters = Math.round(distance);
      await code.save();

      const exitAt = new Date();
      await YellowCodeGeofenceEvent.create({
        yellowCodeId: code._id,
        collectionId: code.collectionId || null,
        organizationId: code.organizationId || null,
        userId: reqUser.id,
        eventType: GEOFENCE_EVENT_TYPES.EXIT,
        occurredAt: exitAt,
        eventAt: exitAt,
        notificationStatus: GEOFENCE_NOTIFICATION_STATUS.SENT,
        source: 'foreground_gps',
      });
    }
  }

  return {
    radiusMeters: GEOFENCE_RADIUS_METERS,
    triggeredAlerts,
  };
}

async function listYellowCodes(query = {}, reqUser) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {
    ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)),
    pendingDeletion: { $ne: true },
  };
  if (reqUser.role === ROLES.USER) {
    const groupIds = getUserCollectionIds(reqUser);
    filter.$or = [{ createdBy: reqUser.id }, { collectionId: { $in: groupIds } }];
  } else if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const groupIds = getUserCollectionIds(reqUser);
    filter.collectionId = query.groupId && groupIds.includes(String(query.groupId))
      ? query.groupId
      : { $in: groupIds };
  } else {
    if (query.groupId) filter.collectionId = query.groupId;
  }

  if (query.riskLevel && query.riskLevel !== 'all') filter.riskLevel = query.riskLevel;
  if (query.status && query.status !== 'all') filter.status = query.status;

  const [items, total] = await Promise.all([
    YellowCode.find(filter)
      .populate('createdBy', 'username email')
      .populate('collectionId', 'name')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    YellowCode.countDocuments(filter),
  ]);

  return { items, meta: buildPaginationMeta({ page, limit, total }) };
}

async function getYellowCodeById(id, reqUser) {
  const record = await YellowCode.findById(id)
    .populate('createdBy', 'username email')
    .populate('collectionId', 'name');
  if (!record) throw ApiError.notFound('Yellow Code not found');
  assertSameOrganization(reqUser, record.organizationId);
  if (reqUser.role !== ROLES.ADMIN) {
    const groupIds = getUserCollectionIds(reqUser);
    const cid = String(record.collectionId?._id || record.collectionId || '');
    if (String(record.createdBy?._id || record.createdBy) !== String(reqUser.id) && !groupIds.includes(cid)) {
      throw ApiError.forbidden('You do not have permission to access this Yellow Code');
    }
  }
  return record;
}

async function getActiveGeofencesForUser(reqUser) {
  const user = await User.findById(reqUser.id).select('collectionId groupMemberships organizationId');
  const groupIds = getUserCollectionIds(user || reqUser);
  const filter = { status: YELLOW_STATUS.ACTIVE };
  if (reqUser.role !== ROLES.ADMIN) {
    filter.collectionId = { $in: groupIds };
    if (user?.organizationId) filter.organizationId = user.organizationId;
  }

  // Android supports up to 100 active geofences per app.
  const codes = await YellowCode.find(filter)
    .sort({ updatedAt: -1 })
    .limit(100)
    .select('_id collectionId riskLevel riskCategory notes address latitude longitude status updatedAt')
    .lean();

  return codes.map((c) => ({
    id: String(c._id),
    collectionId: c.collectionId ? String(c.collectionId) : null,
    riskLevel: c.riskLevel,
    riskCategory: c.riskCategory || '',
    notes: c.notes || '',
    address: c.address || '',
    latitude: c.latitude,
    longitude: c.longitude,
    radiusMeters: GEOFENCE_RADIUS_METERS,
    status: c.status,
    updatedAt: c.updatedAt,
  }));
}

/**
 * Records a privacy-minimized geofence entry/exit event from on-device geofencing.
 * Raw user GPS coordinates are NEVER stored.
 */
async function recordGeofenceEvent(reqUser, body = {}) {
  const { yellowCodeId, eventType, occurredAt, notificationStatus, source } = body;
  if (!yellowCodeId) {
    throw ApiError.badRequest('yellowCodeId is required');
  }
  if (!Object.values(GEOFENCE_EVENT_TYPES).includes(eventType)) {
    throw ApiError.badRequest(`eventType must be one of: ${Object.values(GEOFENCE_EVENT_TYPES).join(', ')}`);
  }

  const code = await YellowCode.findById(yellowCodeId);
  if (!code || code.status !== YELLOW_STATUS.ACTIVE) {
    throw ApiError.notFound('Active Yellow Code not found');
  }

  if (reqUser.role !== ROLES.ADMIN) {
    const user = await User.findById(reqUser.id).select('collectionId groupMemberships organizationId');
    const groupIds = getUserCollectionIds(user || reqUser);
    const cid = String(code.collectionId || '');
    if (!groupIds.includes(cid) || String(code.organizationId || '') !== String(user?.organizationId || reqUser.organizationId || '')) {
      throw ApiError.forbidden('You do not have permission to access this Yellow Code');
    }
  }

  const eventTime = occurredAt ? new Date(occurredAt) : new Date();
  const trackIdx = code.geofenceTracks.findIndex((t) => String(t.userId) === String(reqUser.id));
  const existingTrack = trackIdx >= 0 ? code.geofenceTracks[trackIdx] : null;

  if (eventType === GEOFENCE_EVENT_TYPES.ENTER) {
    if (existingTrack && existingTrack.insideGeofence) {
      return {
        recorded: false,
        duplicate: true,
        notificationStatus: GEOFENCE_NOTIFICATION_STATUS.SUPPRESSED_DUPLICATE,
      };
    }
    if (existingTrack) {
      existingTrack.insideGeofence = true;
      existingTrack.lastNotifiedAt = eventTime;
    } else {
      code.geofenceTracks.push({
        userId: reqUser.id,
        insideGeofence: true,
        lastNotifiedAt: eventTime,
        lastDistanceMeters: null,
      });
    }
    await code.save();
  } else if (existingTrack && existingTrack.insideGeofence) {
    existingTrack.insideGeofence = false;
    await code.save();
  } else {
    return {
      recorded: false,
      duplicate: true,
      notificationStatus: GEOFENCE_NOTIFICATION_STATUS.SUPPRESSED_DUPLICATE,
    };
  }

  const safeStatus = Object.values(GEOFENCE_NOTIFICATION_STATUS).includes(notificationStatus)
    ? notificationStatus
    : GEOFENCE_NOTIFICATION_STATUS.DISPLAYED;

  const event = await YellowCodeGeofenceEvent.create({
    yellowCodeId: code._id,
    collectionId: code.collectionId || null,
    organizationId: code.organizationId || null,
    userId: reqUser.id,
    eventType,
    occurredAt: eventTime,
    eventAt: eventTime,
    notificationStatus: safeStatus,
    source: source === 'foreground_gps' ? 'foreground_gps' : 'android_geofence',
  });

  return {
    recorded: true,
    duplicate: false,
    event,
  };
}

async function listGeofenceEvents(query = {}, reqUser) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {
    ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)),
  };

  if (reqUser.role === ROLES.USER) {
    filter.userId = reqUser.id;
  } else if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const groupIds = getUserCollectionIds(reqUser);
    filter.collectionId = query.groupId && groupIds.includes(String(query.groupId))
      ? query.groupId
      : { $in: groupIds };
  } else if (query.groupId) {
    filter.collectionId = query.groupId;
  }

  if (query.yellowCodeId) {
    filter.yellowCodeId = query.yellowCodeId;
  }

  const [events, total] = await Promise.all([
    YellowCodeGeofenceEvent.find(filter)
      .populate('yellowCodeId', 'riskLevel address notes')
      .populate('userId', 'fullName username role')
      .sort({ occurredAt: -1 })
      .skip(skip)
      .limit(limit),
    YellowCodeGeofenceEvent.countDocuments(filter),
  ]);

  return {
    events,
    meta: buildPaginationMeta({ page, limit, total }),
  };
}

module.exports = {
  GEOFENCE_RADIUS_METERS,
  haversineMeters,
  createYellowCode,
  checkProximity,
  getActiveGeofencesForUser,
  recordGeofenceEvent,
  listGeofenceEvents,
  listYellowCodes,
  getYellowCodeById,
};

