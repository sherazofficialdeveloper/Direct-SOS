const Device = require('./device.model');
const { DEVICE_STATUS } = require('./device.model');
const DeviceLoginEvent = require('./deviceLoginEvent.model');
const { DEVICE_EVENT_TYPES } = require('./deviceLoginEvent.model');
const User = require('../users/user.model');
const Notification = require('../notifications/notification.model');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { USER_STATUS } = require('../../constants/sosConstants');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const { resolveReportDateRange } = require('../sos/reportDate.util');
const pushProvider = require('../../services/push/push.provider');
const wsHub = require('../../services/realtime/wsHub');
const auditService = require('../audit/audit.service');
const logger = require('../../config/logger');

function normalizeDevicePayload(raw) {
  const safe = raw && typeof raw === 'object' ? raw : {};
  const deviceId = typeof safe.deviceId === 'string' ? safe.deviceId.trim() : '';
  return {
    deviceId,
    model: typeof safe.model === 'string' ? safe.model.trim() : '',
    manufacturer: typeof safe.manufacturer === 'string' ? safe.manufacturer.trim() : '',
    deviceName: typeof safe.deviceName === 'string' ? safe.deviceName.trim() : '',
    osVersion: typeof safe.osVersion === 'string' ? safe.osVersion.trim() : '',
    appVersion: typeof safe.appVersion === 'string' ? safe.appVersion.trim() : '',
  };
}

async function notifySuperAdminsOfDeviceEvent({ eventType, device, user, actor, occurredAt }) {
  try {
    const admins = await User.find({
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
      deletedAt: null,
    }).select('_id pushTokens username');

    if (!admins.length) return;

    const whenText = (occurredAt || new Date()).toISOString();
    const deviceLabel = [device.manufacturer, device.model || device.deviceName].filter(Boolean).join(' ') || device.deviceId;
    const accountLabel = user ? `${user.username} (${user.email})` : (device.lastUserEmail || 'Unknown account');

    let title = 'Device activity';
    let body = `Device ${deviceLabel} activity at ${whenText}.`;
    if (eventType === DEVICE_EVENT_TYPES.LOGIN) {
      title = 'New device login';
      body = `${accountLabel} signed in on a new device (${deviceLabel}) at ${whenText}.`;
    } else if (eventType === DEVICE_EVENT_TYPES.CROSS_ACCOUNT_LOGIN) {
      title = 'Device used by another account';
      body = `${accountLabel} signed in on existing device ${deviceLabel} at ${whenText}.`;
    } else if (eventType === DEVICE_EVENT_TYPES.BLOCKED_LOGIN_ATTEMPT) {
      title = 'Blocked device login attempt';
      body = `Blocked device ${deviceLabel} attempted login as ${accountLabel} at ${whenText}.`;
    } else if (eventType === DEVICE_EVENT_TYPES.DEVICE_BLOCKED) {
      title = 'Device blocked';
      body = `Device ${deviceLabel} was blocked by ${actor?.username || 'Super Admin'} at ${whenText}.`;
    }

    const notifications = admins.map((admin) => ({
      recipientUserId: admin._id,
      category: 'device',
      title,
      body,
      metadata: {
        eventType,
        deviceId: device.deviceId,
        deviceRef: String(device._id),
        deviceLabel,
        userId: user?._id ? String(user._id) : null,
        userName: user?.username || null,
        userEmail: user?.email || null,
        organizationId: device.organizationId ? String(device.organizationId) : null,
        occurredAt: whenText,
      },
    }));

    await Notification.insertMany(notifications, { ordered: false });

    const tokens = admins.flatMap((a) => (Array.isArray(a.pushTokens) ? a.pushTokens.map((t) => t.token).filter(Boolean) : []));
    if (tokens.length && typeof pushProvider.sendToToken === 'function') {
      await Promise.allSettled(
        tokens.map((token) =>
            pushProvider.sendToToken({
              token,
            title,
            body,
            data: { category: 'device', eventType, deviceId: device.deviceId },
          })
        )
      );
    }
  } catch (err) {
    logger.warn('Failed to dispatch Super Admin device notification', { error: err?.message });
  }
}

/**
 * Registers/updates a device on login and enforces blocked-device rejection.
 * Never throws on missing deviceId unless caller requires it — if deviceInfo
 * has no deviceId, login proceeds without device tracking (backwards compatibility
 * for API/unit-test callers that do not send device metadata).
 */
async function handleLoginDevice({ user, deviceInfo }) {
  const normalized = normalizeDevicePayload(deviceInfo);
  if (!normalized.deviceId) {
    return null;
  }

  const now = new Date();
  const orgId = user.organizationId?._id || user.organizationId || null;
  let device = await Device.findOne({ deviceId: normalized.deviceId });

  if (!device) {
    device = await Device.create({
      deviceId: normalized.deviceId,
      organizationId: orgId,
      model: normalized.model,
      manufacturer: normalized.manufacturer,
      deviceName: normalized.deviceName,
      osVersion: normalized.osVersion,
      appVersion: normalized.appVersion,
      status: DEVICE_STATUS.ACTIVE,
      lastLoginAt: now,
      lastActivityAt: now,
      lastUserId: user._id,
      lastUserName: user.username,
      lastUserEmail: user.email,
      associatedUsers: [
        {
          userId: user._id,
          userName: user.username,
          userEmail: user.email,
          organizationId: orgId,
          firstLoginAt: now,
          lastLoginAt: now,
          loginCount: 1,
        },
      ],
    });

    await DeviceLoginEvent.create({
      deviceRef: device._id,
      deviceId: device.deviceId,
      eventType: DEVICE_EVENT_TYPES.LOGIN,
      userId: user._id,
      userName: user.username,
      userEmail: user.email,
      organizationId: orgId,
      metadata: normalized,
      occurredAt: now,
    });

    await notifySuperAdminsOfDeviceEvent({
      eventType: DEVICE_EVENT_TYPES.LOGIN,
      device,
      user,
      occurredAt: now,
    });

    wsHub.broadcastEvent({
      eventType: 'device_login',
      eventId: `device_login:${device._id}:${now.getTime()}`,
      payload: {
        deviceRecordId: String(device._id),
        deviceId: device.deviceId,
        deviceName: device.deviceName || device.model || device.deviceId,
        userId: String(user._id),
        userName: user.username || '',
        userEmail: user.email || '',
        osVersion: device.osVersion || '',
        appVersion: device.appVersion || '',
        occurredAt: now.toISOString(),
        status: device.status,
      },
    });

    return device;
  }

  const existingAssoc = Array.isArray(device.associatedUsers)
    ? device.associatedUsers.find((assoc) => String(assoc.userId) === String(user._id))
    : null;
  const isBlockedForUser = existingAssoc
    ? existingAssoc.status === DEVICE_STATUS.BLOCKED
    : device.status === DEVICE_STATUS.BLOCKED;

  if (isBlockedForUser) {
    await DeviceLoginEvent.create({
      deviceRef: device._id,
      deviceId: device.deviceId,
      eventType: DEVICE_EVENT_TYPES.BLOCKED_LOGIN_ATTEMPT,
      userId: user._id,
      userName: user.username,
      userEmail: user.email,
      organizationId: orgId,
      metadata: normalized,
      occurredAt: now,
    });

    await notifySuperAdminsOfDeviceEvent({
      eventType: DEVICE_EVENT_TYPES.BLOCKED_LOGIN_ATTEMPT,
      device,
      user,
      occurredAt: now,
    });

    throw ApiError.forbidden('This account has been deactivated on this device.');
  }

  if (existingAssoc && !Object.values(DEVICE_STATUS).includes(existingAssoc.status)) {
    existingAssoc.status = DEVICE_STATUS.ACTIVE;
  }

  if (
    !Object.values(DEVICE_STATUS).includes(device.status) ||
    (device.status !== DEVICE_STATUS.ACTIVE && !existingAssoc)
  ) {
    device.status = DEVICE_STATUS.ACTIVE;
  }

  const hadOtherUsers = device.associatedUsers.some((assoc) => String(assoc.userId) !== String(user._id));
  const isCrossAccount = hadOtherUsers && String(device.lastUserId || '') !== String(user._id);

  device.organizationId = orgId || device.organizationId;
  if (normalized.model) device.model = normalized.model;
  if (normalized.manufacturer) device.manufacturer = normalized.manufacturer;
  if (normalized.deviceName) device.deviceName = normalized.deviceName;
  if (normalized.osVersion) device.osVersion = normalized.osVersion;
  if (normalized.appVersion) device.appVersion = normalized.appVersion;
  device.lastLoginAt = now;
  device.lastActivityAt = now;
  device.lastUserId = user._id;
  device.lastUserName = user.username;
  device.lastUserEmail = user.email;

  const wasStayConfirmed = Boolean(existingAssoc?.stayConfirmed);
  if (existingAssoc) {
    existingAssoc.userName = user.username;
    existingAssoc.userEmail = user.email;
    existingAssoc.organizationId = orgId;
    existingAssoc.lastLoginAt = now;
    existingAssoc.loginCount = (existingAssoc.loginCount || 0) + 1;
    if (!existingAssoc.status) existingAssoc.status = DEVICE_STATUS.ACTIVE;
  } else {
    device.associatedUsers.push({
      userId: user._id,
      userName: user.username,
      userEmail: user.email,
      organizationId: orgId,
      firstLoginAt: now,
      lastLoginAt: now,
      loginCount: 1,
      stayConfirmed: false,
      status: DEVICE_STATUS.ACTIVE,
    });
  }

  await device.save();

  const eventType = isCrossAccount ? DEVICE_EVENT_TYPES.CROSS_ACCOUNT_LOGIN : DEVICE_EVENT_TYPES.LOGIN;
  await DeviceLoginEvent.create({
    deviceRef: device._id,
    deviceId: device.deviceId,
    eventType,
    userId: user._id,
    userName: user.username,
    userEmail: user.email,
    organizationId: orgId,
    metadata: normalized,
    occurredAt: now,
  });

  // Stay-enabled exact Device + User combinations generate NO login notifications
  if (!wasStayConfirmed) {
    await notifySuperAdminsOfDeviceEvent({
      eventType,
      device,
      user,
      occurredAt: now,
    });
    wsHub.broadcastEvent({
      eventType: 'device_login',
      eventId: `device_login:${device._id}:${now.getTime()}`,
      payload: {
        deviceRecordId: String(device._id),
        deviceId: device.deviceId,
        deviceName: device.deviceName || device.model || device.deviceId,
        userId: String(user._id),
        userName: user.username || '',
        userEmail: user.email || '',
        osVersion: device.osVersion || '',
        appVersion: device.appVersion || '',
        occurredAt: now.toISOString(),
        status: device.status,
        isCrossAccount,
      },
    });
  }

  return device;
}

async function recordLogoutDevice({ deviceId, user }) {
  if (!deviceId) return null;
  const device = await Device.findOne({ deviceId: String(deviceId).trim() });
  if (!device) return null;
  const now = new Date();
  device.lastLogoutAt = now;
  device.lastActivityAt = now;
  if (user) {
    const assoc = device.associatedUsers.find((a) => String(a.userId) === String(user.id || user._id));
    if (assoc) assoc.lastLogoutAt = now;
  }
  await device.save();

  await DeviceLoginEvent.create({
    deviceRef: device._id,
    deviceId: device.deviceId,
    eventType: DEVICE_EVENT_TYPES.LOGOUT,
    userId: user ? (user.id || user._id) : null,
    userName: user?.username || '',
    userEmail: user?.email || '',
    organizationId: device.organizationId || null,
    occurredAt: now,
  });

  return device;
}

async function listDevices(query = {}) {
  const { page, limit, skip } = parsePagination(query);
  const filter = { pendingDeletion: { $ne: true } };
  if (query.status && query.status !== 'all') {
    filter.status = query.status;
  }
  if (query.organizationId) {
    filter.organizationId = query.organizationId;
  }
  if (query.search && String(query.search).trim()) {
    const regex = new RegExp(String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      { deviceId: regex },
      { model: regex },
      { manufacturer: regex },
      { deviceName: regex },
      { lastUserName: regex },
      { lastUserEmail: regex },
    ];
  }

  const [items, total] = await Promise.all([
    Device.find(filter)
      .populate('organizationId', 'name type')
      .populate('blockedBy', 'username email')
      .populate('reactivatedBy', 'username email')
      .sort({ lastLoginAt: -1 })
      .skip(skip)
      .limit(limit),
    Device.countDocuments(filter),
  ]);

  return { items, meta: buildPaginationMeta({ page, limit, total }) };
}

async function getDeviceById(id) {
  const device = await Device.findById(id)
    .populate('organizationId', 'name type')
    .populate('blockedBy', 'username email')
    .populate('reactivatedBy', 'username email');
  if (!device) {
    throw ApiError.notFound('Device not found');
  }
  const events = await DeviceLoginEvent.find({ deviceRef: device._id })
    .sort({ occurredAt: -1 })
    .limit(100)
    .lean();
  return { device, events };
}

async function updateDeviceStatus(id, status, actor, reason = '', targetUserId = null) {
  if (!Object.values(DEVICE_STATUS).includes(status)) {
    throw ApiError.badRequest(`status must be one of: ${Object.values(DEVICE_STATUS).join(', ')}`);
  }
  const device = await Device.findById(id);
  if (!device) {
    throw ApiError.notFound('Device not found');
  }

  const now = new Date();
  const actorId = actor._id || actor.id;
  const trimmedReason = String(reason || '').trim();
  const assoc = targetUserId && Array.isArray(device.associatedUsers)
    ? device.associatedUsers.find((a) => String(a.userId) === String(targetUserId))
    : null;

  if (targetUserId && !assoc) {
    throw ApiError.notFound('Account association not found on this device');
  }

  if (assoc) {
    assoc.status = status;
    if (status === DEVICE_STATUS.BLOCKED) {
      assoc.blockedAt = now;
      assoc.blockedBy = actorId;
      assoc.blockReason = trimmedReason;
      assoc.sessionRevokedBefore = now;
      assoc.stayConfirmed = false;
    } else {
      assoc.reactivatedAt = now;
      assoc.reactivatedBy = actorId;
    }
    const anyActive = device.associatedUsers.some((a) => (a.status || DEVICE_STATUS.ACTIVE) === DEVICE_STATUS.ACTIVE);
    device.status = anyActive ? DEVICE_STATUS.ACTIVE : DEVICE_STATUS.BLOCKED;
    if (!anyActive) {
      device.blockedAt = now;
      device.blockedBy = actorId;
      device.blockReason = trimmedReason;
    } else {
      device.reactivatedAt = now;
      device.reactivatedBy = actorId;
    }
  } else {
    device.status = status;
    if (status === DEVICE_STATUS.BLOCKED) {
      device.blockedAt = now;
      device.blockedBy = actorId;
      device.blockReason = trimmedReason;
      device.sessionRevokedBefore = now;
      if (Array.isArray(device.associatedUsers)) {
        device.associatedUsers.forEach((item) => {
          item.status = DEVICE_STATUS.BLOCKED;
          item.blockedAt = now;
          item.blockedBy = actorId;
          item.blockReason = trimmedReason;
          item.sessionRevokedBefore = now;
          item.stayConfirmed = false;
        });
      }
    } else {
      device.reactivatedAt = now;
      device.reactivatedBy = actorId;
      if (Array.isArray(device.associatedUsers)) {
        device.associatedUsers.forEach((item) => {
          item.status = DEVICE_STATUS.ACTIVE;
          item.reactivatedAt = now;
          item.reactivatedBy = actorId;
        });
      }
    }
  }
  await device.save();

  if (status === DEVICE_STATUS.BLOCKED) {
    if (assoc?.userId) {
      wsHub.disconnectDeviceUserClients(device.deviceId, assoc.userId, 'Account deactivated on this device');
    } else {
      wsHub.disconnectDeviceClients(device.deviceId, 'Device session revoked');
    }
  }

  const eventType = status === DEVICE_STATUS.BLOCKED
    ? DEVICE_EVENT_TYPES.DEVICE_BLOCKED
    : DEVICE_EVENT_TYPES.DEVICE_REACTIVATED;

  await DeviceLoginEvent.create({
    deviceRef: device._id,
    deviceId: device.deviceId,
    eventType,
    userId: assoc?.userId || targetUserId || null,
    userName: assoc?.userName || '',
    userEmail: assoc?.userEmail || '',
    organizationId: assoc?.organizationId || device.organizationId,
    actorId: actor._id || actor.id,
    actorName: actor.username || '',
    metadata: { reason: String(reason || '').trim(), targetUserId: assoc?.userId ? String(assoc.userId) : null },
    occurredAt: now,
  });

  if (status === DEVICE_STATUS.BLOCKED) {
    await notifySuperAdminsOfDeviceEvent({
      eventType: DEVICE_EVENT_TYPES.DEVICE_BLOCKED,
      device,
      user: assoc ? { _id: assoc.userId, username: assoc.userName, email: assoc.userEmail } : null,
      actor,
      occurredAt: now,
    });
  }

  await auditService.recordAuditEvent({
    actorId: actor._id || actor.id,
    actorRole: actor.role || ROLES.ADMIN,
    organizationId: assoc?.organizationId || device.organizationId || null,
    action: status === DEVICE_STATUS.BLOCKED ? 'device.deactivate' : 'device.activate',
    targetResource: 'Device',
    targetId: device._id,
    outcome: 'success',
    metadata: {
      deviceId: device.deviceId,
      userId: assoc?.userId ? String(assoc.userId) : null,
      status,
      reason: String(reason || '').trim(),
    },
  });

  return device;
}

async function markDeviceStay(id, actor, targetUserId = null) {
  const device = await Device.findById(id);
  if (!device) {
    throw ApiError.notFound('Device not found');
  }
  const now = new Date();
  const resolvedUserId = targetUserId || device.lastUserId;
  if (!resolvedUserId) {
    throw ApiError.badRequest('No user account associated with this device');
  }
  const assoc = Array.isArray(device.associatedUsers)
    ? device.associatedUsers.find((a) => String(a.userId) === String(resolvedUserId))
    : null;
  if (!assoc) {
    throw ApiError.notFound('Account association not found on this device');
  }
  device.status = DEVICE_STATUS.ACTIVE;
  device.reactivatedAt = now;
  device.reactivatedBy = actor._id || actor.id;
  device.lastActivityAt = now;
  assoc.stayConfirmed = true;
  assoc.status = DEVICE_STATUS.ACTIVE;
  await device.save();

  await DeviceLoginEvent.create({
    deviceRef: device._id,
    deviceId: device.deviceId,
    eventType: DEVICE_EVENT_TYPES.DEVICE_STAY_CONFIRMED,
    userId: assoc.userId || resolvedUserId,
    userName: assoc.userName || device.lastUserName || '',
    userEmail: assoc.userEmail || device.lastUserEmail || '',
    organizationId: assoc.organizationId || device.organizationId,
    actorId: actor._id || actor.id,
    actorName: actor.username || '',
    metadata: { stayConfirmed: true, targetUserId: String(resolvedUserId) },
    occurredAt: now,
  });

  await auditService.recordAuditEvent({
    actorId: actor._id || actor.id,
    actorRole: actor.role || ROLES.ADMIN,
    organizationId: assoc.organizationId || device.organizationId || null,
    action: 'device.stay_confirmed',
    targetResource: 'Device',
    targetId: device._id,
    outcome: 'success',
    metadata: {
      deviceId: device.deviceId,
      userId: String(resolvedUserId),
      stayConfirmed: true,
    },
  });

  return device;
}

async function getDeviceReports(query = {}, reqUser) {
  const dateRange = resolveReportDateRange(query);
  const filter = {
    lastLoginAt: { $gte: dateRange.startDate, $lte: dateRange.endDate },
  };
  if (query.status && query.status !== 'all') {
    filter.status = query.status;
  }
  if (query.deviceId) {
    filter.deviceId = query.deviceId;
  }
  if (query.organizationId) {
    filter.organizationId = query.organizationId;
  }

  const devices = await Device.find(filter)
    .populate('organizationId', 'name type')
    .populate('blockedBy', 'username email')
    .sort({ lastLoginAt: -1 })
    .lean();

  const eventFilter = {
    occurredAt: { $gte: dateRange.startDate, $lte: dateRange.endDate },
  };
  if (query.deviceId) eventFilter.deviceId = query.deviceId;
  if (query.organizationId) eventFilter.organizationId = query.organizationId;

  const events = await DeviceLoginEvent.find(eventFilter)
    .sort({ occurredAt: -1 })
    .limit(500)
    .lean();

  return {
    reportMeta: {
      period: dateRange.period,
      formattedPeriodLabel: dateRange.formattedLabel,
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      generatedAt: new Date().toISOString(),
      generatedBy: {
        id: String(reqUser.id || reqUser._id),
        username: reqUser.username,
        role: reqUser.role,
      },
      summary: {
        totalDevices: devices.length,
        activeDevices: devices.filter((d) => d.status === DEVICE_STATUS.ACTIVE).length,
        blockedDevices: devices.filter((d) => d.status === DEVICE_STATUS.BLOCKED).length,
        totalEvents: events.length,
      },
    },
    records: devices.map((d) => ({
      id: String(d._id),
      deviceId: d.deviceId,
      model: d.model || 'Unknown',
      manufacturer: d.manufacturer || 'Unknown',
      deviceName: d.deviceName || 'Unknown',
      osVersion: d.osVersion || 'Unknown',
      appVersion: d.appVersion || 'Unknown',
      status: d.status,
      organizationName: d.organizationId?.name || 'Unassigned',
      lastUserName: d.lastUserName || 'Unknown',
      lastUserEmail: d.lastUserEmail || 'Unknown',
      lastLoginAt: d.lastLoginAt,
      lastLogoutAt: d.lastLogoutAt,
      blockedAt: d.blockedAt,
      blockedBy: d.blockedBy?.username || null,
      associatedUsers: d.associatedUsers || [],
    })),
    events: events.map((e) => ({
      id: String(e._id),
      deviceId: e.deviceId,
      eventType: e.eventType,
      userName: e.userName,
      userEmail: e.userEmail,
      actorName: e.actorName,
      occurredAt: e.occurredAt,
      metadata: e.metadata,
    })),
  };
}

module.exports = {
  handleLoginDevice,
  recordLogoutDevice,
  listDevices,
  getDeviceById,
  updateDeviceStatus,
  markDeviceStay,
  getDeviceReports,
};
