const mongoose = require('mongoose');
const Organization = require('./organization.model');
const { ORGANIZATION_STATUS } = require('./organization.model');
const User = require('../users/user.model');
const Collection = require('../collections/collection.model');
const Sos = require('../sos/sos.model');
const CheckIn = require('../checkins/checkIn.model');
const WelfareCheckCycle = require('../welfare/welfareCycle.model');
const YellowCode = require('../yellowcode/yellowCode.model');
const YellowCodeGeofenceEvent = require('../yellowcode/yellowCodeGeofenceEvent.model');
const Device = require('../devices/device.model');
const DeviceLoginEvent = require('../devices/deviceLoginEvent.model');
const Notification = require('../notifications/notification.model');
const PushToken = require('../notifications/pushToken.model');
const AuditLog = require('../audit/auditLog.model');
const LiveLocationUpdate = require('../sos/liveLocationUpdate.model');
const ApiError = require('../../utils/ApiError');
const auditService = require('../audit/audit.service');
const pushProvider = require('../../services/push/push.provider');
const wsHub = require('../../services/realtime/wsHub');
const logger = require('../../config/logger');
const { ROLES } = require('../../constants/roles');
const { USER_STATUS } = require('../../constants/sosConstants');
const escapeRegex = require('../../utils/escapeRegex');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');

async function listPublicOrganizations() {
  const items = await Organization.find({ status: ORGANIZATION_STATUS.ACTIVE })
    .select('_id name code status')
    .sort({ name: 1 })
    .lean();
  return items.map((item) => ({
    id: String(item._id),
    name: item.name,
    code: item.code,
    status: item.status,
  }));
}

async function listOrganizations(query = {}) {
  const { page, limit, skip } = parsePagination(query, { defaultLimit: 50, maxLimit: 100 });
  const filter = {};
  if (query.status && Object.values(ORGANIZATION_STATUS).includes(query.status)) {
    filter.status = query.status;
  }
  if (query.search && String(query.search).trim()) {
    const rx = new RegExp(escapeRegex(String(query.search).trim()), 'i');
    filter.$or = [{ name: rx }, { code: rx }];
  }

  const [items, total] = await Promise.all([
    Organization.find(filter).sort({ name: 1, createdAt: -1 }).skip(skip).limit(limit).lean(),
    Organization.countDocuments(filter),
  ]);

  const orgIds = items.map((item) => item._id);
  const [userCounts, groupCounts, activeSosCounts] = orgIds.length
    ? await Promise.all([
        User.aggregate([
          { $match: { organizationId: { $in: orgIds } } },
          { $group: { _id: '$organizationId', count: { $sum: 1 } } },
        ]),
        Collection.aggregate([
          { $match: { organizationId: { $in: orgIds } } },
          { $group: { _id: '$organizationId', count: { $sum: 1 } } },
        ]),
        Sos.aggregate([
          { $match: { organizationId: { $in: orgIds }, status: 'active' } },
          { $group: { _id: '$organizationId', count: { $sum: 1 } } },
        ]),
      ])
    : [[], [], []];

  const userCountMap = new Map(userCounts.map((r) => [String(r._id), r.count]));
  const groupCountMap = new Map(groupCounts.map((r) => [String(r._id), r.count]));
  const sosCountMap = new Map(activeSosCounts.map((r) => [String(r._id), r.count]));

  const organizations = items.map((item) => ({
    ...item,
    id: String(item._id),
    summary: {
      userCount: userCountMap.get(String(item._id)) || 0,
      groupCount: groupCountMap.get(String(item._id)) || 0,
      activeSosCount: sosCountMap.get(String(item._id)) || 0,
    },
  }));

  return { organizations, meta: buildPaginationMeta(total, page, limit) };
}

async function getOrganizationById(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw ApiError.badRequest('Invalid organization ID');
  }
  const org = await Organization.findById(id).lean();
  if (!org) {
    throw ApiError.notFound('Organization not found');
  }
  return { ...org, id: String(org._id) };
}

async function createOrganization(payload, reqUser) {
  const code = String(payload.code || '').trim().toUpperCase();
  const existing = await Organization.findOne({ code }).lean();
  if (existing) {
    throw ApiError.conflict(`Organization code "${code}" is already in use`);
  }

  const org = await Organization.create({
    name: String(payload.name || '').trim(),
    code,
    status: payload.status || ORGANIZATION_STATUS.ACTIVE,
    contactEmail: payload.contactEmail || '',
    contactPhone: payload.contactPhone || '',
    address: payload.address || '',
    timezone: payload.timezone !== undefined ? String(payload.timezone).trim() : 'Australia/Melbourne',
    features: {
      videoCalling: { enabled: Boolean(payload.features?.videoCalling?.enabled ?? false) },
      locationTracking: { enabled: Boolean(payload.features?.locationTracking?.enabled ?? true) },
    },
    createdBy: reqUser._id,
    updatedBy: reqUser._id,
  });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: org._id,
    action: 'organization.create',
    targetResource: 'Organization',
    targetId: org._id,
    outcome: 'success',
    metadata: { name: org.name, code: org.code, status: org.status },
  });

  return org;
}

async function updateOrganization(id, payload, reqUser) {
  const org = await Organization.findById(id);
  if (!org) {
    throw ApiError.notFound('Organization not found');
  }

  if (payload.code !== undefined) {
    const nextCode = String(payload.code).trim().toUpperCase();
    const conflict = await Organization.findOne({ code: nextCode, _id: { $ne: org._id } }).lean();
    if (conflict) {
      throw ApiError.conflict(`Organization code "${nextCode}" is already in use`);
    }
    org.code = nextCode;
  }
  if (payload.name !== undefined) org.name = String(payload.name).trim();
  if (payload.status !== undefined) org.status = payload.status;
  if (payload.contactEmail !== undefined) org.contactEmail = payload.contactEmail;
  if (payload.contactPhone !== undefined) org.contactPhone = payload.contactPhone;
  if (payload.address !== undefined) org.address = payload.address;
  if (payload.timezone !== undefined) org.timezone = String(payload.timezone).trim();
  org.updatedBy = reqUser._id;

  await org.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: org._id,
    action: 'organization.update',
    targetResource: 'Organization',
    targetId: org._id,
    outcome: 'success',
    metadata: { name: org.name, code: org.code, status: org.status },
  });

  return org;
}

async function setOrganizationStatus(id, status, reqUser) {
  const org = await Organization.findById(id);
  if (!org) {
    throw ApiError.notFound('Organization not found');
  }
  const previousStatus = org.status;
  org.status = status;
  org.updatedBy = reqUser._id;
  await org.save();

  if (status === ORGANIZATION_STATUS.INACTIVE) {
    const orgUsers = await User.find({ organizationId: org._id }).select('_id').lean();
    const orgUserIds = orgUsers.map((u) => u._id);
    if (orgUserIds.length > 0) {
      await PushToken.deleteMany({ userId: { $in: orgUserIds } });
    }
    wsHub.disconnectOrganizationClients(org._id, 'This organization has been deactivated.');
  }

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: org._id,
    action: status === ORGANIZATION_STATUS.ACTIVE ? 'organization.activate' : 'organization.deactivate',
    targetResource: 'Organization',
    targetId: org._id,
    outcome: 'success',
    metadata: { oldStatus: previousStatus, newStatus: status },
  });

  return org;
}

async function notifyLocationTrackingEnabled(org) {
  const title = 'Location Tracking Enabled';
  const body = 'Location Tracking has been enabled for your organization. Please review and accept the Location Tracking agreement before tracking can begin.';
  const orgIdStr = String(org._id);

  try {
    const recipients = await User.find({
      organizationId: org._id,
      role: { $in: [ROLES.USER, ROLES.PEOPLE_LEADER] },
      status: USER_STATUS.ACTIVE,
      deletedAt: null,
      pendingDeletion: { $ne: true },
    })
      .select('_id')
      .lean();

    if (!recipients.length) return { notifiedUsers: 0, pushAttempted: 0 };

    const recipientIds = recipients.map((r) => r._id);
    const recipientIdStrings = recipientIds.map((id) => String(id));

    await Notification.insertMany(
      recipientIds.map((recipientUserId) => ({
        sosId: null,
        category: 'general',
        recipientUserId,
        organizationId: org._id,
        title,
        body,
        deliveryStatus: 'sent',
        metadata: {
          type: 'location_tracking_enabled',
          route: 'consent-agreement',
          organizationId: orgIdStr,
          requiresConsent: true,
        },
      }))
    );

    const tokenDocs = await PushToken.find({ userId: { $in: recipientIds } }).select('token').lean();
    const tokens = tokenDocs.map((t) => t.token).filter(Boolean);
    if (tokens.length > 0 && typeof pushProvider.sendToToken === 'function') {
      await Promise.allSettled(
        tokens.map((token) =>
          pushProvider.sendToToken({
            token,
            title,
            body,
            data: {
              type: 'location_tracking_enabled',
              route: 'consent-agreement',
              organizationId: orgIdStr,
              channelId: 'directsos_general',
            },
          })
        )
      );
    }

    wsHub.broadcastEvent({
      eventType: 'location_tracking_enabled',
      eventId: `org-loc-enabled:${orgIdStr}:${Date.now()}`,
      organizationId: orgIdStr,
      targetUserIds: recipientIdStrings,
      payload: {
        organizationId: orgIdStr,
        route: 'consent-agreement',
        title,
        body,
      },
    });

    return { notifiedUsers: recipientIds.length, pushAttempted: tokens.length };
  } catch (err) {
    logger.warn('Failed to send Location Tracking activation notifications', {
      organizationId: orgIdStr,
      error: err?.message,
    });
    return { notifiedUsers: 0, pushAttempted: 0, error: err?.message };
  }
}

async function updateOrganizationFeatures(id, payload, reqUser) {
  const org = await Organization.findById(id);
  if (!org) {
    throw ApiError.notFound('Organization not found');
  }

  const nextVideo =
    payload.videoCalling !== undefined
      ? Boolean(payload.videoCalling)
      : payload.features?.videoCalling?.enabled !== undefined
        ? Boolean(payload.features.videoCalling.enabled)
        : undefined;

  const nextLocation =
    payload.locationTracking !== undefined
      ? Boolean(payload.locationTracking)
      : payload.features?.locationTracking?.enabled !== undefined
        ? Boolean(payload.features.locationTracking.enabled)
        : undefined;

  if (nextVideo === undefined && nextLocation === undefined) {
    throw ApiError.badRequest('Specify at least one organization feature toggle (videoCalling or locationTracking)');
  }

  const oldValues = {
    videoCalling: Boolean(org.features?.videoCalling?.enabled),
    locationTracking: org.features?.locationTracking?.enabled !== false,
  };

  if (nextVideo !== undefined) {
    org.features.videoCalling = { enabled: nextVideo };
  }
  if (nextLocation !== undefined) {
    org.features.locationTracking = { enabled: nextLocation };
  }
  org.updatedBy = reqUser._id;
  await org.save();

  const newValues = {
    videoCalling: Boolean(org.features?.videoCalling?.enabled),
    locationTracking: org.features?.locationTracking?.enabled !== false,
  };

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: org._id,
    action: 'organization.features.update',
    targetResource: 'Organization',
    targetId: org._id,
    outcome: 'success',
    metadata: { oldValues, newValues },
  });

  if (!oldValues.locationTracking && newValues.locationTracking) {
    await notifyLocationTrackingEnabled(org);
  }

  return org;
}

async function getUnassignedRecordsSummary() {
  const unassignedFilter = { $or: [{ organizationId: null }, { organizationId: { $exists: false } }] };
  const [
    users,
    groups,
    sos,
    checkIns,
    welfareCycles,
    yellowCodes,
    yellowGeofenceEvents,
    devices,
    deviceLoginEvents,
    notifications,
    auditLogs,
    liveLocationUpdates,
  ] = await Promise.all([
    User.countDocuments(unassignedFilter),
    Collection.countDocuments(unassignedFilter),
    Sos.countDocuments(unassignedFilter),
    CheckIn.countDocuments(unassignedFilter),
    WelfareCheckCycle.countDocuments(unassignedFilter),
    YellowCode.countDocuments(unassignedFilter),
    YellowCodeGeofenceEvent.countDocuments(unassignedFilter),
    Device.countDocuments(unassignedFilter),
    DeviceLoginEvent.countDocuments(unassignedFilter),
    Notification.countDocuments(unassignedFilter),
    AuditLog.countDocuments(unassignedFilter),
    LiveLocationUpdate.countDocuments(unassignedFilter),
  ]);

  return {
    users,
    groups,
    sos,
    checkIns,
    welfareCycles,
    yellowCodes,
    yellowGeofenceEvents,
    devices,
    deviceLoginEvents,
    notifications,
    auditLogs,
    liveLocationUpdates,
  };
}

module.exports = {
  listPublicOrganizations,
  listOrganizations,
  getOrganizationById,
  createOrganization,
  updateOrganization,
  setOrganizationStatus,
  updateOrganizationFeatures,
  getUnassignedRecordsSummary,
};

