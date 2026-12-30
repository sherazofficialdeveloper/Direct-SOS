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
const { isValidIanaTimeZone } = require('../welfare/schedule.util');

const ENFORIX_EXCLUDE_FILTER = {
  name: { $not: /^enforix$/i },
  code: { $not: /^enforix$/i },
  isReservedAdmin: { $ne: true },
};

async function ensureEnforixOrganization() {
  let enforix = null;
  try {
    enforix = await Organization.findOneAndUpdate(
      { code: 'ENFORIX' },
      {
        $setOnInsert: {
          name: 'Enforix',
          code: 'ENFORIX',
          status: ORGANIZATION_STATUS.ACTIVE,
          isReservedAdmin: true,
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );
  } catch (err) {
    if (err?.code === 11000) {
      enforix = await Organization.findOne({ code: 'ENFORIX' });
    } else {
      throw err;
    }
  }

  if (enforix && (enforix.status !== ORGANIZATION_STATUS.ACTIVE || !enforix.isReservedAdmin || enforix.name !== 'Enforix')) {
    enforix.status = ORGANIZATION_STATUS.ACTIVE;
    enforix.isReservedAdmin = true;
    enforix.name = 'Enforix';
    await enforix.save();
  }

  if (enforix) {
    await User.updateMany(
      {
        role: ROLES.ADMIN,
        deletedAt: null,
        organizationId: { $ne: enforix._id },
      },
      { $set: { organizationId: enforix._id } }
    );
  }

  return enforix;
}

async function listPublicOrganizations() {
  const items = await Organization.find({ status: ORGANIZATION_STATUS.ACTIVE, ...ENFORIX_EXCLUDE_FILTER })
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

async function lookupPublicOrganization(rawName) {
  const trimmed = String(rawName || '').trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    throw ApiError.badRequest('Enter your organization name.');
  }
  if (/^enforix$/i.test(trimmed)) {
    const enforix = await ensureEnforixOrganization();
    return {
      id: String(enforix._id),
      name: enforix.name,
      code: enforix.code,
      status: enforix.status,
      isReservedAdmin: true,
    };
  }
  const exactRegex = new RegExp(`^${escapeRegex(trimmed)}$`, 'i');
  const matches = await Organization.find({ $and: [{ name: exactRegex }, ENFORIX_EXCLUDE_FILTER] })
    .select('_id name code status')
    .lean();

  if (!matches.length) {
    throw ApiError.notFound('Organization not found');
  }

  const activeMatches = matches.filter((item) => item.status === ORGANIZATION_STATUS.ACTIVE);
  if (activeMatches.length > 1) {
    throw ApiError.conflict('Multiple organizations match that name. Contact your administrator.');
  }
  if (activeMatches.length === 0) {
    throw ApiError.forbidden('This organization is currently inactive. Contact your administrator.');
  }

  const org = activeMatches[0];
  return {
    id: String(org._id),
    name: org.name,
    code: org.code,
    status: org.status,
  };
}

async function listOrganizations(query = {}) {
  const { page, limit, skip } = parsePagination(query, { defaultLimit: 50, maxLimit: 100 });
  const filter = { ...ENFORIX_EXCLUDE_FILTER };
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
  const [userCounts, leaderCounts, groupCounts, activeSosCounts] = orgIds.length
    ? await Promise.all([
        User.aggregate([
          {
            $match: {
              organizationId: { $in: orgIds },
              role: ROLES.USER,
              'groupMemberships.role': { $nin: ['boss', 'people leader'] },
              deletedAt: null,
              pendingDeletion: { $ne: true },
            },
          },
          { $group: { _id: '$organizationId', count: { $sum: 1 } } },
        ]),
        User.aggregate([
          {
            $match: {
              organizationId: { $in: orgIds },
              deletedAt: null,
              pendingDeletion: { $ne: true },
              $or: [
                { role: ROLES.PEOPLE_LEADER },
                { 'groupMemberships.role': { $in: ['boss', 'people leader'] } },
              ],
            },
          },
          { $group: { _id: '$organizationId', count: { $sum: 1 } } },
        ]),
        Collection.aggregate([
          { $match: { organizationId: { $in: orgIds }, pendingDeletion: { $ne: true } } },
          { $group: { _id: '$organizationId', count: { $sum: 1 } } },
        ]),
        Sos.aggregate([
          { $match: { organizationId: { $in: orgIds }, status: 'active', pendingDeletion: { $ne: true } } },
          { $group: { _id: '$organizationId', count: { $sum: 1 } } },
        ]),
      ])
    : [[], [], [], []];

  const userCountMap = new Map(userCounts.map((r) => [String(r._id), r.count]));
  const leaderCountMap = new Map(leaderCounts.map((r) => [String(r._id), r.count]));
  const groupCountMap = new Map(groupCounts.map((r) => [String(r._id), r.count]));
  const sosCountMap = new Map(activeSosCounts.map((r) => [String(r._id), r.count]));

  const organizations = items.map((item) => ({
    ...item,
    id: String(item._id),
    summary: {
      peopleLeaderCount: leaderCountMap.get(String(item._id)) || 0,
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
  const timezone = String(payload.timezone || '').trim();
  if (!isValidIanaTimeZone(timezone)) {
    throw ApiError.badRequest('A valid organization IANA timezone is required');
  }
  const code = String(payload.code || '').trim().toUpperCase();
  if (/^enforix$/i.test(String(payload.name || '').trim()) || code === 'ENFORIX') {
    throw ApiError.conflict('Enforix is a reserved platform organization name');
  }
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
    timezone,
    features: {
      videoCalling: { enabled: Boolean(payload.features?.videoCalling?.enabled ?? false) },
      locationTracking: { enabled: Boolean(payload.features?.locationTracking?.enabled ?? true) },
      consentManagement: { enabled: Boolean(payload.features?.consentManagement?.enabled ?? false) },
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
  if (org.isReservedAdmin || /^enforix$/i.test(String(org.name || '')) || String(org.code || '').toUpperCase() === 'ENFORIX') {
    throw ApiError.forbidden('The reserved Enforix Admin organization cannot be modified');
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
  if (payload.timezone !== undefined) {
    const timezone = String(payload.timezone).trim();
    if (!isValidIanaTimeZone(timezone)) {
      throw ApiError.badRequest('A valid organization IANA timezone is required');
    }
    org.timezone = timezone;
  }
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
  if (org.isReservedAdmin || /^enforix$/i.test(String(org.name || '')) || String(org.code || '').toUpperCase() === 'ENFORIX') {
    throw ApiError.forbidden('The reserved Enforix Admin organization cannot be deactivated');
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

  const nextConsent =
    payload.consentManagement !== undefined
      ? Boolean(payload.consentManagement)
      : payload.features?.consentManagement?.enabled !== undefined
        ? Boolean(payload.features.consentManagement.enabled)
        : undefined;

  const nextSosLiveLocation =
    payload.sosLiveLocation !== undefined
      ? Boolean(payload.sosLiveLocation)
      : payload.features?.sosLiveLocation?.enabled !== undefined
        ? Boolean(payload.features.sosLiveLocation.enabled)
        : undefined;

  if (
    nextVideo === undefined &&
    nextLocation === undefined &&
    nextConsent === undefined &&
    nextSosLiveLocation === undefined
  ) {
    throw ApiError.badRequest('Specify at least one organization feature toggle (videoCalling, locationTracking, sosLiveLocation, or consentManagement)');
  }

  const oldValues = {
    videoCalling: Boolean(org.features?.videoCalling?.enabled),
    locationTracking: org.features?.locationTracking?.enabled !== false,
    sosLiveLocation: org.features?.sosLiveLocation?.enabled !== false,
    consentManagement: Boolean(org.features?.consentManagement?.enabled),
  };

  if (nextVideo !== undefined) {
    org.features.videoCalling = { enabled: nextVideo };
  }
  if (nextLocation !== undefined) {
    org.features.locationTracking = { enabled: nextLocation };
  }
  if (nextSosLiveLocation !== undefined) {
    org.features.sosLiveLocation = { enabled: nextSosLiveLocation };
  }
  if (nextConsent !== undefined) {
    org.features.consentManagement = { enabled: nextConsent };
  }
  org.updatedBy = reqUser._id;
  await org.save();

  const newValues = {
    videoCalling: Boolean(org.features?.videoCalling?.enabled),
    locationTracking: org.features?.locationTracking?.enabled !== false,
    sosLiveLocation: org.features?.sosLiveLocation?.enabled !== false,
    consentManagement: Boolean(org.features?.consentManagement?.enabled),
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

async function getOrganizationFeatureStatus(query = {}, reqUser) {
  let targetFilter = { ...ENFORIX_EXCLUDE_FILTER };
  if (reqUser.role !== ROLES.ADMIN) {
    if (!reqUser.organizationId) {
      throw ApiError.forbidden('Organization assignment is required');
    }
    targetFilter = { _id: new mongoose.Types.ObjectId(reqUser.organizationId) };
  } else if (query.organizationId) {
    if (!mongoose.Types.ObjectId.isValid(query.organizationId)) {
      throw ApiError.badRequest('Invalid organizationId');
    }
    targetFilter = { _id: new mongoose.Types.ObjectId(query.organizationId) };
  }

  const orgs = await Organization.find(targetFilter).select('_id name code status features').lean();
  if (query.organizationId && orgs.length === 0) {
    throw ApiError.notFound('Organization not found');
  }

  const totalOrgs = orgs.length;
  const locationEnabledCount = orgs.filter((o) => o.features?.locationTracking?.enabled !== false).length;
  const locationDisabledCount = totalOrgs - locationEnabledCount;
  const videoEnabledCount = orgs.filter((o) => Boolean(o.features?.videoCalling?.enabled)).length;
  const videoDisabledCount = totalOrgs - videoEnabledCount;

  return {
    totalOrgs,
    allOrganizations: reqUser.role === ROLES.ADMIN && !query.organizationId,
    locationTracking: {
      totalOrgs,
      enabledCount: locationEnabledCount,
      disabledCount: locationDisabledCount,
      mixed: locationEnabledCount > 0 && locationDisabledCount > 0,
      enabled: totalOrgs > 0 && locationEnabledCount === totalOrgs,
    },
    videoCalling: {
      totalOrgs,
      enabledCount: videoEnabledCount,
      disabledCount: videoDisabledCount,
      mixed: videoEnabledCount > 0 && videoDisabledCount > 0,
      enabled: totalOrgs > 0 && videoEnabledCount === totalOrgs,
    },
  };
}

async function bulkUpdateOrganizationFeatures(payload = {}, reqUser) {
  if (reqUser.role !== ROLES.ADMIN) {
    throw ApiError.forbidden('Only Super Admin can update organization features');
  }

  const nextVideo = payload.videoCalling !== undefined ? Boolean(payload.videoCalling) : undefined;
  const nextLocation = payload.locationTracking !== undefined ? Boolean(payload.locationTracking) : undefined;
  const nextSosLiveLocation = payload.sosLiveLocation !== undefined ? Boolean(payload.sosLiveLocation) : undefined;
  const nextConsent = payload.consentManagement !== undefined ? Boolean(payload.consentManagement) : undefined;
  if (
    nextVideo === undefined &&
    nextLocation === undefined &&
    nextSosLiveLocation === undefined &&
    nextConsent === undefined
  ) {
    throw ApiError.badRequest('Specify at least one organization feature toggle (videoCalling, locationTracking, sosLiveLocation, or consentManagement)');
  }

  const allOrganizations = Boolean(payload.allOrganizations);
  let targetFilter = { ...ENFORIX_EXCLUDE_FILTER };
  if (!allOrganizations) {
    if (!payload.organizationId || !mongoose.Types.ObjectId.isValid(payload.organizationId)) {
      throw ApiError.badRequest('Valid organizationId is required when allOrganizations is false');
    }
    targetFilter._id = new mongoose.Types.ObjectId(payload.organizationId);
  }

  const orgs = await Organization.find(targetFilter).select('_id name code status features').lean();
  if (!allOrganizations && orgs.length === 0) {
    throw ApiError.notFound('Organization not found');
  }

  const updateFields = { updatedBy: reqUser._id };
  if (nextVideo !== undefined) updateFields['features.videoCalling.enabled'] = nextVideo;
  if (nextLocation !== undefined) updateFields['features.locationTracking.enabled'] = nextLocation;
  if (nextSosLiveLocation !== undefined) updateFields['features.sosLiveLocation.enabled'] = nextSosLiveLocation;
  if (nextConsent !== undefined) updateFields['features.consentManagement.enabled'] = nextConsent;

  await Organization.updateMany(targetFilter, { $set: updateFields });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: allOrganizations ? null : payload.organizationId,
    action: 'organization.features.bulk_update',
    targetResource: 'Organization',
    targetId: allOrganizations ? null : payload.organizationId,
    outcome: 'success',
    metadata: {
      allOrganizations,
      affectedCount: orgs.length,
      videoCalling: nextVideo,
      locationTracking: nextLocation,
      consentManagement: nextConsent,
    },
  });

  if (nextLocation === true) {
    const newlyEnabledOrgs = orgs.filter((o) => o.features?.locationTracking?.enabled === false);
    for (const org of newlyEnabledOrgs) {
      await notifyLocationTrackingEnabled(org);
    }
  }

  const statusSummary = await getOrganizationFeatureStatus(
    allOrganizations ? {} : { organizationId: payload.organizationId },
    reqUser
  );

  return {
    updatedCount: orgs.length,
    allOrganizations,
    ...statusSummary,
  };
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
  lookupPublicOrganization,
  listOrganizations,
  getOrganizationById,
  createOrganization,
  updateOrganization,
  setOrganizationStatus,
  updateOrganizationFeatures,
  getOrganizationFeatureStatus,
  bulkUpdateOrganizationFeatures,
  getUnassignedRecordsSummary,
  ensureEnforixOrganization,
};

