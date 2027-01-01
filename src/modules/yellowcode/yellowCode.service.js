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
const wsHub = require('../../services/realtime/wsHub');

const GEOFENCE_RADIUS_METERS = 200;
const MAX_GEOFENCE_ACCURACY_METERS = 100;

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

  const creatorLatitude = Number(body.creatorLatitude);
  const creatorLongitude = Number(body.creatorLongitude);
  const creatorAccuracy = Number(body.creatorAccuracy);
  const creatorLocationCapturedAt = new Date(body.creatorLocationCapturedAt);
  const hasFreshCreatorLocation =
    Number.isFinite(creatorLatitude) &&
    creatorLatitude >= -90 &&
    creatorLatitude <= 90 &&
    Number.isFinite(creatorLongitude) &&
    creatorLongitude >= -180 &&
    creatorLongitude <= 180 &&
    !(creatorLatitude === 0 && creatorLongitude === 0) &&
    Number.isFinite(creatorAccuracy) &&
    creatorAccuracy >= 0 &&
    creatorAccuracy <= MAX_GEOFENCE_ACCURACY_METERS &&
    !Number.isNaN(creatorLocationCapturedAt.getTime()) &&
    Date.now() - creatorLocationCapturedAt.getTime() <= 30_000 &&
    creatorLocationCapturedAt.getTime() <= Date.now() + 5_000;
  const creatorInitialInside = hasFreshCreatorLocation &&
    haversineMeters(lat, lng, creatorLatitude, creatorLongitude) <= GEOFENCE_RADIUS_METERS;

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
    creatorInitialInside,
    status: YELLOW_STATUS.ACTIVE,
  });

  if (user?.organizationId) {
    const orgMembers = await User.find({
      organizationId: user.organizationId,
      deletedAt: null,
      pendingDeletion: { $ne: true },
      status: 'active',
      role: { $in: [ROLES.USER, ROLES.PEOPLE_LEADER] },
      _id: { $ne: reqUser.id },
    }).select('_id').lean();
    if (orgMembers.length > 0) {
      wsHub.broadcastEvent({
        eventType: 'yellow_code.created',
        eventId: `yellow_code.created:${created._id}`,
        targetUserIds: orgMembers.map((member) => member._id),
        payload: { yellowCodeId: String(created._id), organizationId: String(user.organizationId) },
      });

      const title = `Yellow Code (${created.riskLevel} Risk)`;
      const bodyText = `${created.riskCategory || 'Hazard'} reported at ${created.address || 'marked location'}`;
      await Notification.bulkWrite(
        orgMembers.map((m) => ({
          updateOne: {
            filter: {
              recipientUserId: m._id,
              category: 'yellow_code',
              'metadata.yellowCodeId': String(created._id),
            },
            update: {
              $setOnInsert: {
                recipientUserId: m._id,
                organizationId: user.organizationId,
                category: 'yellow_code',
                title,
                body: bodyText,
                deliveryStatus: 'pending',
                metadata: { yellowCodeId: String(created._id), riskLevel: created.riskLevel },
              },
            },
            upsert: true,
          },
        })),
        { ordered: false }
      ).catch(() => {});
    }
  } else if (primaryCollectionId) {
    const members = await User.find({
      deletedAt: null,
      pendingDeletion: { $ne: true },
      status: 'active',
      _id: { $ne: reqUser.id },
      $or: [
        { collectionId: primaryCollectionId },
        { groupMemberships: { $elemMatch: { collectionId: primaryCollectionId } } },
      ],
    }).select('_id').lean();
    wsHub.broadcastEvent({
      eventType: 'yellow_code.created',
      eventId: `yellow_code.created:${created._id}`,
      targetUserIds: members.map((member) => member._id),
      payload: { yellowCodeId: String(created._id) },
    });
  }

  return created;
}

async function checkProximity(reqUser, { latitude, longitude, accuracy, capturedAt, foreground = false }) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
    throw ApiError.badRequest('Valid latitude and longitude are required');
  }
  const normalizedAccuracy = Number(accuracy);
  const locationTime = new Date(capturedAt);
  if (!Number.isFinite(normalizedAccuracy) || normalizedAccuracy < 0) {
    throw ApiError.badRequest('A valid location accuracy is required');
  }
  if (Number.isNaN(locationTime.getTime())) {
    throw ApiError.badRequest('A valid capturedAt timestamp is required');
  }
  if (
    normalizedAccuracy > MAX_GEOFENCE_ACCURACY_METERS ||
    Date.now() - locationTime.getTime() > 30_000 ||
    locationTime.getTime() > Date.now() + 5_000
  ) {
    return {
      radiusMeters: GEOFENCE_RADIUS_METERS,
      triggeredAlerts: [],
      skippedReason: normalizedAccuracy > MAX_GEOFENCE_ACCURACY_METERS ? 'low_accuracy' : 'stale_location',
    };
  }

  const user = await User.findById(reqUser.id).select('collectionId groupMemberships pushTokens organizationId');
  const groupIds = getUserCollectionIds(user || reqUser);
  const filter = { status: YELLOW_STATUS.ACTIVE, pendingDeletion: { $ne: true } };
  if (reqUser.role !== ROLES.ADMIN) {
    if (user?.organizationId) {
      filter.organizationId = user.organizationId;
    } else {
      filter.collectionId = { $in: groupIds };
    }
  }

  const activeCodes = await YellowCode.find(filter).populate('createdBy', 'username email');
  const triggeredAlerts = [];
  const suppressedInitialEntries = [];

  for (const code of activeCodes) {
    const distance = haversineMeters(lat, lng, code.latitude, code.longitude);
    const trackIdx = code.geofenceTracks.findIndex((t) => String(t.userId) === String(reqUser.id));
    const existingTrack = trackIdx >= 0 ? code.geofenceTracks[trackIdx] : null;

    if (distance <= GEOFENCE_RADIUS_METERS) {
      if (!existingTrack || !existingTrack.insideGeofence) {
        const now = new Date();
        const creatorInitialEntry = !existingTrack &&
          code.creatorInitialInside &&
          String(code.createdBy?._id || code.createdBy) === String(reqUser.id);
        const transition = existingTrack
          ? await YellowCode.updateOne({
              _id: code._id,
              geofenceTracks: { $elemMatch: { userId: reqUser.id, insideGeofence: false } },
            }, {
              $set: {
                'geofenceTracks.$.insideGeofence': true,
                'geofenceTracks.$.lastNotifiedAt': now,
                'geofenceTracks.$.lastTransitionAt': now,
                'geofenceTracks.$.lastDistanceMeters': Math.round(distance),
              },
            })
          : await YellowCode.updateOne({
              _id: code._id,
              geofenceTracks: { $not: { $elemMatch: { userId: reqUser.id } } },
            }, {
              $push: {
                geofenceTracks: {
                  userId: reqUser.id,
                  insideGeofence: true,
                  lastNotifiedAt: creatorInitialEntry ? null : now,
                  lastTransitionAt: now,
                  lastDistanceMeters: Math.round(distance),
                },
              },
              ...(creatorInitialEntry ? { $set: { creatorInitialInside: false } } : {}),
            });
        if (transition.modifiedCount === 0) continue;

        const eventId = require('crypto').randomUUID();
        await YellowCodeGeofenceEvent.create({
          eventId,
          yellowCodeId: code._id,
          collectionId: code.collectionId || null,
          organizationId: code.organizationId || null,
          userId: reqUser.id,
          eventType: GEOFENCE_EVENT_TYPES.ENTER,
          occurredAt: now,
          eventAt: now,
          notificationStatus: creatorInitialEntry
            ? GEOFENCE_NOTIFICATION_STATUS.SUPPRESSED_CREATOR_INITIAL
            : foreground
              ? GEOFENCE_NOTIFICATION_STATUS.DISPLAYED
              : GEOFENCE_NOTIFICATION_STATUS.PENDING,
          source: 'foreground_gps',
        });

        if (creatorInitialEntry) {
          suppressedInitialEntries.push(String(code._id));
          continue;
        }

        const title = `Yellow Code (${code.riskLevel} Risk) Nearby`;
        const body = `${code.address || 'Marked location'} · ${Math.round(distance)}m away${code.notes ? ` — ${code.notes}` : ''}`;

        const deliveryKey = `yellow-code-geofence:${eventId}`;
        const inserted = await Notification.updateOne(
          { recipientUserId: reqUser.id, category: 'yellow_code', 'metadata.deliveryKey': deliveryKey },
          {
            $setOnInsert: {
              recipientUserId: reqUser.id,
              organizationId: code.organizationId || null,
              category: 'yellow_code',
              title,
              body,
              deliveryStatus: foreground ? 'delivered' : 'pending',
              ...(foreground ? { deliveredAt: now } : {}),
              metadata: {
                deliveryKey,
                eventId,
                yellowCodeId: String(code._id),
                riskLevel: code.riskLevel,
                distanceMeters: Math.round(distance),
                address: code.address,
                notes: code.notes,
              },
            },
          },
          { upsert: true }
        );

        const tokens = (user?.pushTokens || []).map((t) => t.token).filter(Boolean);
        if (
          inserted.upsertedCount > 0 &&
          !foreground &&
          tokens.length &&
          typeof pushProvider.sendToToken === 'function'
        ) {
          const deliveries = await Promise.allSettled(
            tokens.map((token) =>
              pushProvider.sendToToken({
                token,
                title,
                body,
                data: { category: 'yellow_code', yellowCodeId: String(code._id), eventId },
              })
            )
          );
          const accepted = deliveries.some((delivery) =>
            delivery.status === 'fulfilled' && delivery.value?.status === 'sent'
          );
          if (accepted) {
            await Notification.updateOne(
              { recipientUserId: reqUser.id, category: 'yellow_code', 'metadata.deliveryKey': deliveryKey },
              { $set: { deliveryStatus: 'sent' } }
            );
            await YellowCodeGeofenceEvent.updateOne(
              { eventId },
              { $set: { notificationStatus: GEOFENCE_NOTIFICATION_STATUS.SENT } }
            );
          } else if (deliveries.every((delivery) => delivery.status === 'rejected')) {
            await Notification.updateOne(
              { recipientUserId: reqUser.id, category: 'yellow_code', 'metadata.deliveryKey': deliveryKey },
              { $set: { deliveryStatus: 'failed' } }
            );
            await YellowCodeGeofenceEvent.updateOne(
              { eventId },
              { $set: { notificationStatus: GEOFENCE_NOTIFICATION_STATUS.FAILED } }
            );
          }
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
      const exitAt = new Date();
      const transition = await YellowCode.updateOne({
        _id: code._id,
        geofenceTracks: { $elemMatch: { userId: reqUser.id, insideGeofence: true } },
      }, {
        $set: {
          'geofenceTracks.$.insideGeofence': false,
          'geofenceTracks.$.lastTransitionAt': exitAt,
          'geofenceTracks.$.lastDistanceMeters': Math.round(distance),
        },
      });
      if (transition.modifiedCount === 0) continue;
      await YellowCodeGeofenceEvent.create({
        eventId: require('crypto').randomUUID(),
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
    suppressedInitialEntries,
  };
}

async function listYellowCodes(query = {}, reqUser) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {
    ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)),
    pendingDeletion: { $ne: true },
  };
  if (reqUser.role === ROLES.USER) {
    if (reqUser.organizationId) {
      filter.organizationId = reqUser.organizationId;
    } else {
      const groupIds = getUserCollectionIds(reqUser);
      filter.$or = [{ createdBy: reqUser.id }, { collectionId: { $in: groupIds } }];
    }
  } else {
    if (query.groupId) filter.collectionId = query.groupId;
  }

  if (query.riskLevel && query.riskLevel !== 'all') filter.riskLevel = query.riskLevel;
  if (query.riskCategory && query.riskCategory !== 'all') filter.riskCategory = query.riskCategory;
  if (query.status && query.status !== 'all') filter.status = query.status;
  if (query.fromDate || query.toDate || query.startDate || query.endDate) {
    const startRaw = query.fromDate || query.startDate;
    const endRaw = query.toDate || query.endDate;
    filter.createdAt = {};
    if (startRaw) filter.createdAt.$gte = new Date(startRaw);
    if (endRaw) {
      const end = new Date(endRaw);
      if (String(endRaw).length <= 10) end.setUTCHours(23, 59, 59, 999);
      filter.createdAt.$lte = end;
    }
  }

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
  if (reqUser.role === ROLES.USER && !reqUser.organizationId) {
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
  const filter = { status: YELLOW_STATUS.ACTIVE, pendingDeletion: { $ne: true } };
  if (reqUser.role !== ROLES.ADMIN) {
    if (user?.organizationId) {
      filter.organizationId = user.organizationId;
    } else {
      filter.collectionId = { $in: groupIds };
    }
  }

  // Android supports up to 100 active geofences per app.
  const codes = await YellowCode.find(filter)
    .sort({ updatedAt: -1 })
    .limit(100)
    .select('_id createdBy creatorInitialInside collectionId riskLevel riskCategory notes address latitude longitude status updatedAt')
    .lean();

  return codes.map((c) => ({
    id: String(c._id),
    createdBy: String(c.createdBy),
    creatorInitialInside:
      String(c.createdBy) === String(reqUser.id) && Boolean(c.creatorInitialInside),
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
  const { yellowCodeId, eventType, occurredAt, eventId, source, notificationStatus } = body;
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
    const userOrgId = String(user?.organizationId || reqUser.organizationId || '');
    const codeOrgId = String(code.organizationId || '');
    if (userOrgId && codeOrgId) {
      if (userOrgId !== codeOrgId) {
        throw ApiError.forbidden('You do not have permission to access this Yellow Code');
      }
    } else {
      const groupIds = getUserCollectionIds(user || reqUser);
      const cid = String(code.collectionId || '');
      if (!groupIds.includes(cid) || codeOrgId !== userOrgId) {
        throw ApiError.forbidden('You do not have permission to access this Yellow Code');
      }
    }
  }

  const eventTime = occurredAt ? new Date(occurredAt) : new Date();
  if (Number.isNaN(eventTime.getTime()) || eventTime.getTime() > Date.now() + 5 * 60 * 1000) {
    throw ApiError.badRequest('occurredAt must be a valid timestamp no more than five minutes in the future');
  }

  const normalizedEventId = typeof eventId === 'string' && eventId.trim()
    ? eventId.trim()
    : require('crypto').randomUUID();
  if (normalizedEventId.length > 128) {
    throw ApiError.badRequest('eventId must not exceed 128 characters');
  }

  const priorEvent = await YellowCodeGeofenceEvent.findOne({ eventId: normalizedEventId }).lean();
  if (priorEvent) {
    if (
      String(priorEvent.yellowCodeId) !== String(code._id) ||
      String(priorEvent.userId) !== String(reqUser.id) ||
      priorEvent.eventType !== eventType
    ) {
      throw ApiError.conflict('eventId has already been used for another geofence transition');
    }
    return {
      recorded: false,
      duplicate: true,
      notificationStatus: GEOFENCE_NOTIFICATION_STATUS.SUPPRESSED_DUPLICATE,
    };
  }

  const userId = reqUser.id;
  let transitioned = false;
  let firstEntry = false;

  if (eventType === GEOFENCE_EVENT_TYPES.ENTER) {
    const updateExisting = await YellowCode.updateOne({
      _id: code._id,
      geofenceTracks: {
        $elemMatch: {
          userId,
          insideGeofence: false,
          $or: [
            { lastTransitionAt: null },
            { lastTransitionAt: { $exists: false } },
            { lastTransitionAt: { $lt: eventTime } },
          ],
        },
      },
    }, {
      $set: {
        'geofenceTracks.$.insideGeofence': true,
        'geofenceTracks.$.lastNotifiedAt': eventTime,
        'geofenceTracks.$.lastTransitionAt': eventTime,
      },
    });
    transitioned = updateExisting.modifiedCount > 0;

    if (!transitioned) {
      const insertTrack = await YellowCode.updateOne({
        _id: code._id,
        geofenceTracks: { $not: { $elemMatch: { userId } } },
      }, {
        $push: {
          geofenceTracks: {
            userId,
            insideGeofence: true,
            lastNotifiedAt: eventTime,
            lastTransitionAt: eventTime,
            lastDistanceMeters: null,
          },
        },
      });
      transitioned = insertTrack.modifiedCount > 0;
      firstEntry = transitioned;
    }
  } else {
    const exitUpdate = await YellowCode.updateOne({
      _id: code._id,
      geofenceTracks: {
        $elemMatch: {
          userId,
          insideGeofence: true,
          $or: [
            { lastTransitionAt: null },
            { lastTransitionAt: { $exists: false } },
            { lastTransitionAt: { $lt: eventTime } },
          ],
        },
      },
    }, {
      $set: {
        'geofenceTracks.$.insideGeofence': false,
        'geofenceTracks.$.lastTransitionAt': eventTime,
      },
    });
    transitioned = exitUpdate.modifiedCount > 0;
  }

  if (!transitioned) {
    return {
      recorded: false,
      duplicate: true,
      notificationStatus: GEOFENCE_NOTIFICATION_STATUS.SUPPRESSED_DUPLICATE,
    };
  }

  const suppressCreatorInitial = eventType === GEOFENCE_EVENT_TYPES.ENTER &&
    firstEntry &&
    code.creatorInitialInside &&
    String(code.createdBy) === String(reqUser.id);
  const requestedNotificationStatus = [
    GEOFENCE_NOTIFICATION_STATUS.DISPLAYED,
    GEOFENCE_NOTIFICATION_STATUS.SENT,
  ].includes(notificationStatus)
    ? notificationStatus
    : GEOFENCE_NOTIFICATION_STATUS.PENDING;
  const safeNotificationStatus = suppressCreatorInitial
    ? GEOFENCE_NOTIFICATION_STATUS.SUPPRESSED_CREATOR_INITIAL
    : eventType === GEOFENCE_EVENT_TYPES.ENTER
      ? requestedNotificationStatus
      : GEOFENCE_NOTIFICATION_STATUS.SENT;

  const event = await YellowCodeGeofenceEvent.create({
    eventId: normalizedEventId,
    yellowCodeId: code._id,
    collectionId: code.collectionId || null,
    organizationId: code.organizationId || null,
    userId: reqUser.id,
    eventType,
    occurredAt: eventTime,
    eventAt: eventTime,
    notificationStatus: safeNotificationStatus,
    source: source === 'foreground_gps' ? 'foreground_gps' : 'android_geofence',
  });
  if (suppressCreatorInitial) {
    await YellowCode.updateOne(
      { _id: code._id, creatorInitialInside: true },
      { $set: { creatorInitialInside: false } }
    );
  }

  let notification = null;
  if (eventType === GEOFENCE_EVENT_TYPES.ENTER && !suppressCreatorInitial) {
    const deliveryKey = `yellow-code-geofence:${normalizedEventId}`;
    const insertResult = await Notification.updateOne(
      { recipientUserId: userId, category: 'yellow_code', 'metadata.deliveryKey': deliveryKey },
      {
        $setOnInsert: {
          recipientUserId: userId,
          organizationId: code.organizationId || null,
          category: 'yellow_code',
          title: `Yellow Code (${code.riskLevel} Risk) Nearby`,
          body: `${code.address || 'Marked location'}${code.notes ? ` — ${code.notes}` : ''}`,
          deliveryStatus: 'pending',
          ...(eventType === GEOFENCE_EVENT_TYPES.ENTER && notificationStatus === 'displayed'
            ? { deliveryStatus: 'delivered', deliveredAt: new Date() }
            : notificationStatus === 'sent'
              ? { deliveryStatus: 'sent' }
              : {}),
          metadata: {
            deliveryKey,
            eventId: normalizedEventId,
            yellowCodeId: String(code._id),
            riskLevel: code.riskLevel,
            address: code.address,
            notes: code.notes,
          },
        },
      },
      { upsert: true }
    );
    notification = await Notification.findOne({
      recipientUserId: userId,
      category: 'yellow_code',
      'metadata.deliveryKey': deliveryKey,
    });
  }

  return {
    recorded: true,
    duplicate: false,
    event,
    notificationId: notification ? String(notification._id) : null,
  };
}

async function listGeofenceEvents(query = {}, reqUser) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {
    ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)),
  };

  if (reqUser.role === ROLES.USER) {
    filter.userId = reqUser.id;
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

