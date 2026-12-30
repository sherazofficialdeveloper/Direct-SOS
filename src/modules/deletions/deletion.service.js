const DeletionRequest = require('./deletionRequest.model');
const {
  DELETION_STATUS,
  DELETION_RECORD_TYPES,
  ACTIVE_DELETION_STATUSES,
} = require('./deletionRequest.model');
const User = require('../users/user.model');
const Collection = require('../collections/collection.model');
const Sos = require('../sos/sos.model');
const LiveLocationUpdate = require('../sos/liveLocationUpdate.model');
const CheckIn = require('../checkins/checkIn.model');
const WelfareCheckCycle = require('../welfare/welfareCycle.model');
const YellowCode = require('../yellowcode/yellowCode.model');
const YellowCodeGeofenceEvent = require('../yellowcode/yellowCodeGeofenceEvent.model');
const Device = require('../devices/device.model');
const DeviceLoginEvent = require('../devices/deviceLoginEvent.model');
const Notification = require('../notifications/notification.model');
const PushToken = require('../notifications/pushToken.model');
const Organization = require('../organizations/organization.model');
const auditService = require('../audit/audit.service');
const storageProvider = require('../../services/storage/storage.provider');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { resolveTenantScope, buildOrganizationFilter, assertSameOrganization } = require('../../utils/tenantScope');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const escapeRegex = require('../../utils/escapeRegex');

function getLeaderPermittedGroupIds(reqUser) {
  const ids = new Set();
  if (reqUser.collectionId) {
    ids.add(String(reqUser.collectionId._id || reqUser.collectionId));
  }
  for (const m of reqUser.groupMemberships || []) {
    const role = String(m?.role || '').toLowerCase();
    const cid = m?.collectionId?._id || m?.collectionId;
    if (cid && (role === 'people leader' || role === 'boss' || !role)) {
      ids.add(String(cid));
    }
  }
  return Array.from(ids);
}

async function loadTargetRecord(recordType, recordId) {
  switch (recordType) {
    case DELETION_RECORD_TYPES.ORGANIZATION:
      return Organization.findById(recordId);
    case DELETION_RECORD_TYPES.USER:
      return User.findById(recordId);
    case DELETION_RECORD_TYPES.GROUP:
      return Collection.findById(recordId);
    case DELETION_RECORD_TYPES.SOS:
      return Sos.findById(recordId);
    case DELETION_RECORD_TYPES.CHECK_IN:
      return CheckIn.findById(recordId);
    case DELETION_RECORD_TYPES.WELFARE_CHECK:
      return WelfareCheckCycle.findById(recordId);
    case DELETION_RECORD_TYPES.YELLOW_CODE:
      return YellowCode.findById(recordId);
    case DELETION_RECORD_TYPES.DEVICE:
      return Device.findById(recordId);
    default:
      throw ApiError.badRequest(`Unsupported deletion recordType: ${recordType}`);
  }
}

function buildRecordLabel(recordType, record) {
  if (!record) return 'Deleted Record';
  switch (recordType) {
    case DELETION_RECORD_TYPES.ORGANIZATION:
      return `${record.name || 'Organization'}${record.code ? ` (${record.code})` : ''}`;
    case DELETION_RECORD_TYPES.USER:
      return record.username || record.email || String(record._id);
    case DELETION_RECORD_TYPES.GROUP:
      return record.name || String(record._id);
    case DELETION_RECORD_TYPES.SOS:
      return `${record.incidentType === 'assistant' ? 'Assistant SOS' : 'Primary SOS'} (${String(record._id).slice(-6)})`;
    case DELETION_RECORD_TYPES.CHECK_IN:
      return `Check-In (${String(record._id).slice(-6)})`;
    case DELETION_RECORD_TYPES.WELFARE_CHECK:
      return `Welfare Check (${String(record._id).slice(-6)})`;
    case DELETION_RECORD_TYPES.YELLOW_CODE:
      return `Yellow Code - ${record.riskLevel || 'Alert'} (${String(record._id).slice(-6)})`;
    case DELETION_RECORD_TYPES.DEVICE:
      return record.deviceName || record.model || record.deviceId || String(record._id);
    default:
      return String(record._id);
  }
}

async function computeDependenciesSummary(recordType, record) {
  if (!record) return {};
  const id = record._id;
  if (recordType === DELETION_RECORD_TYPES.ORGANIZATION) {
    const [groupCount, userCount, sosCount, checkInCount, yellowCount] = await Promise.all([
      Collection.countDocuments({ organizationId: id }),
      User.countDocuments({ organizationId: id }),
      Sos.countDocuments({ organizationId: id }),
      CheckIn.countDocuments({ organizationId: id }),
      YellowCode.countDocuments({ organizationId: id }),
    ]);
    return {
      groupsAffected: groupCount,
      usersAffected: userCount,
      sosAffected: sosCount,
      checkInsAffected: checkInCount,
      yellowCodesAffected: yellowCount,
      auditLogsPreserved: true,
    };
  }
  if (recordType === DELETION_RECORD_TYPES.USER) {
    const [sosCount, checkInCount, welfareCount, notificationCount] = await Promise.all([
      Sos.countDocuments({ userId: id }),
      CheckIn.countDocuments({ userId: id }),
      WelfareCheckCycle.countDocuments({ userId: id }),
      Notification.countDocuments({ recipientUserId: id }),
    ]);
    return {
      preservedSosIncidents: sosCount,
      preservedCheckIns: checkInCount,
      preservedWelfareCycles: welfareCount,
      preservedNotifications: notificationCount,
      auditLogsPreserved: true,
    };
  }
  if (recordType === DELETION_RECORD_TYPES.GROUP) {
    const [memberCount, sosCount, checkInCount, yellowCount] = await Promise.all([
      User.countDocuments({ deletedAt: null, $or: [{ collectionId: id }, { 'groupMemberships.collectionId': id }] }),
      Sos.countDocuments({ collectionId: id }),
      CheckIn.countDocuments({ collectionId: id }),
      YellowCode.countDocuments({ collectionId: id }),
    ]);
    return {
      assignedUsersPreserved: memberCount,
      preservedSosIncidents: sosCount,
      preservedCheckIns: checkInCount,
      preservedYellowCodes: yellowCount,
      auditLogsPreserved: true,
    };
  }
  if (recordType === DELETION_RECORD_TYPES.SOS) {
    const mediaKeys = [];
    for (const comp of ['frontImage', 'backImage', 'audio']) {
      const ref = record.components?.[comp]?.storageRef;
      if (ref) mediaKeys.push(ref);
    }
    const [liveLocationCount, notificationCount] = await Promise.all([
      LiveLocationUpdate.countDocuments({ sosId: id }),
      Notification.countDocuments({ sosId: id }),
    ]);
    return {
      mediaObjectKeys: mediaKeys,
      liveLocationUpdates: liveLocationCount,
      preservedNotifications: notificationCount,
      auditLogsPreserved: true,
    };
  }
  if (recordType === DELETION_RECORD_TYPES.YELLOW_CODE) {
    const geofenceEvents = await YellowCodeGeofenceEvent.countDocuments({ yellowCodeId: id });
    return { geofenceEvents, auditLogsPreserved: true };
  }
  if (recordType === DELETION_RECORD_TYPES.DEVICE) {
    const loginEvents = await DeviceLoginEvent.countDocuments({ deviceRef: id });
    return { loginEvents, auditLogsPreserved: true };
  }
  return { auditLogsPreserved: true };
}

function assertLeaderCanRequestDeletion(reqUser, recordType, record) {
  if (reqUser.role === ROLES.ADMIN) return;
  if (reqUser.role !== ROLES.PEOPLE_LEADER) {
    throw ApiError.forbidden('You do not have permission to request record deletion');
  }
  if (recordType === DELETION_RECORD_TYPES.DEVICE) {
    throw ApiError.forbidden('People Leaders cannot request deletion of devices');
  }
  if (recordType === DELETION_RECORD_TYPES.USER && record.role === ROLES.ADMIN) {
    throw ApiError.forbidden('People Leaders cannot request deletion of Super Admin accounts');
  }

  const permittedGroupIds = getLeaderPermittedGroupIds(reqUser);
  if (recordType === DELETION_RECORD_TYPES.GROUP) {
    if (!permittedGroupIds.includes(String(record._id))) {
      throw ApiError.forbidden('You can only request deletion for groups you lead');
    }
    return;
  }

  const recordGroupIds = new Set();
  if (record.collectionId) recordGroupIds.add(String(record.collectionId._id || record.collectionId));
  for (const m of record.groupMemberships || []) {
    const cid = m?.collectionId?._id || m?.collectionId;
    if (cid) recordGroupIds.add(String(cid));
  }

  const hasOverlap = Array.from(recordGroupIds).some((gid) => permittedGroupIds.includes(gid));
  if (!hasOverlap) {
    throw ApiError.forbidden('You can only request deletion for records within your assigned groups');
  }
}

async function createDeletionRequest({ recordType, recordId, reason = '' }, reqUser) {
  const record = await loadTargetRecord(recordType, recordId);
  if (!record || (recordType === DELETION_RECORD_TYPES.USER && record.deletedAt)) {
    throw ApiError.notFound('Target record not found');
  }

  const recordOrgId = record.organizationId?._id || record.organizationId || null;
  assertSameOrganization(reqUser, recordOrgId);
  assertLeaderCanRequestDeletion(reqUser, recordType, record);

  const existingActive = await DeletionRequest.findOne({
    recordType,
    recordId: record._id,
    status: { $in: ACTIVE_DELETION_STATUSES },
  });
  if (existingActive) {
    throw ApiError.conflict('An active deletion request already exists for this record');
  }

  const dependenciesSummary = await computeDependenciesSummary(recordType, record);
  const snapshot = typeof record.toJSON === 'function' ? record.toJSON() : { ...record.toObject() };
  delete snapshot.passwordHash;
  delete snapshot.credentialPasswordEncrypted;
  delete snapshot.emergencyToken;

  let created;
  try {
    created = await DeletionRequest.create({
      organizationId: recordOrgId,
      requesterId: reqUser._id,
      requesterName: reqUser.username || reqUser.email || '',
      requesterRole: reqUser.role,
      recordType,
      recordId: record._id,
      recordLabel: buildRecordLabel(recordType, record),
      reason: String(reason || '').trim(),
      status: DELETION_STATUS.PENDING_APPROVAL,
      legalHold: Boolean(record.legalHold),
      recordSnapshot: snapshot,
      dependenciesSummary,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      throw ApiError.conflict('An active deletion request already exists for this record');
    }
    throw err;
  }

  record.pendingDeletion = true;
  await record.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: recordOrgId,
    action: 'deletion.request.create',
    targetResource: 'DeletionRequest',
    targetId: created._id,
    outcome: 'success',
    metadata: {
      recordType,
      recordId: String(record._id),
      recordLabel: created.recordLabel,
      reason: created.reason,
    },
  });

  return created;
}

async function listDeletionRequests(query = {}, reqUser) {
  const { page, limit, skip } = parsePagination(query);
  const orgScope = resolveTenantScope(reqUser, query.organizationId);
  const filter = {
    ...buildOrganizationFilter(orgScope),
  };

  if (reqUser.role !== ROLES.ADMIN) {
    filter.requesterId = reqUser._id;
  }
  if (query.status && query.status !== 'all') {
    filter.status = query.status;
  }
  if (query.recordType && query.recordType !== 'all') {
    filter.recordType = query.recordType;
  }
  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search.trim()), 'i');
    filter.$or = [
      { recordLabel: regex },
      { requesterName: regex },
      { reason: regex },
    ];
  }

  const [items, total] = await Promise.all([
    DeletionRequest.find(filter)
      .populate('organizationId', 'name code status')
      .populate('requesterId', 'username email role')
      .populate('reviewedBy', 'username email role')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    DeletionRequest.countDocuments(filter),
  ]);

  return { items, meta: buildPaginationMeta({ page, limit, total }) };
}

async function getDeletionRequestById(id, reqUser) {
  const reqDoc = await DeletionRequest.findById(id)
    .populate('organizationId', 'name code status')
    .populate('requesterId', 'username email role')
    .populate('reviewedBy', 'username email role');

  if (!reqDoc) {
    throw ApiError.notFound('Deletion request not found');
  }

  const reqOrgId = reqDoc.organizationId?._id || reqDoc.organizationId || null;
  assertSameOrganization(reqUser, reqOrgId);

  if (reqUser.role !== ROLES.ADMIN && String(reqDoc.requesterId?._id || reqDoc.requesterId) !== String(reqUser._id)) {
    throw ApiError.forbidden('You do not have permission to view this deletion request');
  }

  const liveRecord = await loadTargetRecord(reqDoc.recordType, reqDoc.recordId);
  const dependenciesSummary = liveRecord
    ? await computeDependenciesSummary(reqDoc.recordType, liveRecord)
    : reqDoc.dependenciesSummary;

  return {
    request: reqDoc,
    liveRecord: liveRecord ? liveRecord.toJSON() : null,
    dependenciesSummary,
  };
}

async function restoreDeletionRequest(id, note = '', reqUser) {
  const reqDoc = await DeletionRequest.findById(id);
  if (!reqDoc) throw ApiError.notFound('Deletion request not found');

  if (reqDoc.status === DELETION_STATUS.PERMANENTLY_DELETED) {
    throw ApiError.conflict('Cannot restore a permanently deleted record');
  }
  if (reqDoc.status === DELETION_STATUS.DELETION_IN_PROGRESS) {
    throw ApiError.conflict('Cannot restore while deletion is in progress');
  }
  if (reqDoc.status === DELETION_STATUS.RESTORED) {
    return reqDoc;
  }

  const record = await loadTargetRecord(reqDoc.recordType, reqDoc.recordId);
  const batchId = reqDoc.deletionBatchId || record?.deletionBatchId || null;

  if (reqDoc.recordType === DELETION_RECORD_TYPES.ORGANIZATION && record) {
    const clearFields = {
      isDeleted: false,
      pendingDeletion: false,
      deletedAt: null,
      deletedBy: null,
      deletedByRole: null,
      deletionReason: '',
      deletionBatchId: null,
      deletionType: null,
    };
    await Organization.updateOne(
      { _id: record._id },
      { $set: { ...clearFields, status: 'active' } }
    );
    if (batchId) {
      await Promise.all([
        Collection.updateMany({ organizationId: record._id, deletionBatchId: batchId }, { $set: clearFields }),
        User.updateMany({ organizationId: record._id, deletionBatchId: batchId }, { $set: { ...clearFields, status: 'active' } }),
        Sos.updateMany({ organizationId: record._id, deletionBatchId: batchId }, { $set: clearFields }),
      ]);
    }
  } else if (reqDoc.recordType === DELETION_RECORD_TYPES.GROUP && record) {
    const clearFields = {
      isDeleted: false,
      pendingDeletion: false,
      deletedAt: null,
      deletedBy: null,
      deletedByRole: null,
      deletionReason: '',
      deletionBatchId: null,
      deletionType: null,
    };
    await Collection.updateOne({ _id: record._id }, { $set: clearFields });
    if (reqDoc.deletionType === 'group_and_users' && batchId) {
      const batchUsers = await User.find({ deletionBatchId: batchId, isDeleted: true });
      for (const u of batchUsers) {
        const emailConflict = u.email
          ? await User.findOne({ _id: { $ne: u._id }, email: u.email, deletedAt: null, isDeleted: { $ne: true } }).lean()
          : null;
        const usernameConflict = u.username
          ? await User.findOne({ _id: { $ne: u._id }, username: u.username, deletedAt: null, isDeleted: { $ne: true } }).lean()
          : null;
        if (!emailConflict && !usernameConflict) {
          u.isDeleted = false;
          u.pendingDeletion = false;
          u.status = 'active';
          u.deletedAt = null;
          u.deletedBy = null;
          u.deletedByRole = null;
          u.deletionReason = '';
          u.deletionBatchId = null;
          u.deletionType = null;
          if (!u.collectionId) u.collectionId = record._id;
          await u.save();
        }
      }
    }
  } else if (reqDoc.recordType === DELETION_RECORD_TYPES.USER && record) {
    const emailConflict = record.email
      ? await User.findOne({ _id: { $ne: record._id }, email: record.email, deletedAt: null, isDeleted: { $ne: true } }).lean()
      : null;
    const usernameConflict = record.username
      ? await User.findOne({ _id: { $ne: record._id }, username: record.username, deletedAt: null, isDeleted: { $ne: true } }).lean()
      : null;
    if (emailConflict || usernameConflict) {
      throw ApiError.conflict('Cannot restore user because another active account uses the same username or email');
    }
    record.isDeleted = false;
    record.pendingDeletion = false;
    record.status = 'active';
    record.deletedAt = null;
    record.deletedBy = null;
    record.deletedByRole = null;
    record.deletionReason = '';
    record.deletionBatchId = null;
    record.deletionType = null;
    await record.save();
  } else if (reqDoc.recordType === DELETION_RECORD_TYPES.SOS && record) {
    record.isDeleted = false;
    record.pendingDeletion = false;
    record.deletedAt = null;
    record.deletedBy = null;
    record.deletedByRole = null;
    record.deletionReason = '';
    record.deletionBatchId = null;
    record.deletionType = null;
    await record.save();
  } else if (record) {
    record.pendingDeletion = false;
    if ('isDeleted' in record) record.isDeleted = false;
    if ('deletedAt' in record) record.deletedAt = null;
    await record.save();
  }

  reqDoc.status = DELETION_STATUS.RESTORED;
  reqDoc.reviewedBy = reqUser._id;
  reqDoc.reviewedByName = reqUser.username || reqUser.email || '';
  reqDoc.reviewedAt = new Date();
  reqDoc.reviewNote = String(note || '').trim();
  await reqDoc.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: reqDoc.organizationId || null,
    action: 'deletion.restore',
    targetResource: 'DeletionRequest',
    targetId: reqDoc._id,
    outcome: 'success',
    metadata: {
      recordType: reqDoc.recordType,
      recordId: String(reqDoc.recordId),
      note: reqDoc.reviewNote,
    },
  });

  return reqDoc;
}

async function rejectDeletionRequest(id, note = '', reqUser) {
  const reqDoc = await DeletionRequest.findById(id);
  if (!reqDoc) throw ApiError.notFound('Deletion request not found');

  if (reqDoc.status === DELETION_STATUS.PERMANENTLY_DELETED) {
    throw ApiError.conflict('Cannot reject a permanently deleted record');
  }
  if (reqDoc.status === DELETION_STATUS.DELETION_IN_PROGRESS) {
    throw ApiError.conflict('Cannot reject while deletion is in progress');
  }
  if (reqDoc.status === DELETION_STATUS.REJECTED) {
    return reqDoc;
  }

  const record = await loadTargetRecord(reqDoc.recordType, reqDoc.recordId);
  const batchId = reqDoc.deletionBatchId || record?.deletionBatchId || null;

  if (reqDoc.recordType === DELETION_RECORD_TYPES.ORGANIZATION && record) {
    const clearFields = {
      isDeleted: false,
      pendingDeletion: false,
      deletedAt: null,
      deletedBy: null,
      deletedByRole: null,
      deletionReason: '',
      deletionBatchId: null,
      deletionType: null,
    };
    await Organization.updateOne(
      { _id: record._id },
      { $set: { ...clearFields, status: 'active' } }
    );
    if (batchId) {
      await Promise.all([
        Collection.updateMany({ organizationId: record._id, deletionBatchId: batchId }, { $set: clearFields }),
        User.updateMany({ organizationId: record._id, deletionBatchId: batchId }, { $set: { ...clearFields, status: 'active' } }),
        Sos.updateMany({ organizationId: record._id, deletionBatchId: batchId }, { $set: clearFields }),
      ]);
    }
  } else if (reqDoc.recordType === DELETION_RECORD_TYPES.GROUP && record) {
    const clearFields = {
      isDeleted: false,
      pendingDeletion: false,
      deletedAt: null,
      deletedBy: null,
      deletedByRole: null,
      deletionReason: '',
      deletionBatchId: null,
      deletionType: null,
    };
    await Collection.updateOne({ _id: record._id }, { $set: clearFields });
    if (reqDoc.deletionType === 'group_and_users' && batchId) {
      const batchUsers = await User.find({ deletionBatchId: batchId, isDeleted: true });
      for (const u of batchUsers) {
        const emailConflict = u.email
          ? await User.findOne({ _id: { $ne: u._id }, email: u.email, deletedAt: null, isDeleted: { $ne: true } }).lean()
          : null;
        const usernameConflict = u.username
          ? await User.findOne({ _id: { $ne: u._id }, username: u.username, deletedAt: null, isDeleted: { $ne: true } }).lean()
          : null;
        if (!emailConflict && !usernameConflict) {
          u.isDeleted = false;
          u.pendingDeletion = false;
          u.status = 'active';
          u.deletedAt = null;
          u.deletedBy = null;
          u.deletedByRole = null;
          u.deletionReason = '';
          u.deletionBatchId = null;
          u.deletionType = null;
          if (!u.collectionId) u.collectionId = record._id;
          await u.save();
        }
      }
    }
  } else if (reqDoc.recordType === DELETION_RECORD_TYPES.USER && record) {
    const emailConflict = record.email
      ? await User.findOne({ _id: { $ne: record._id }, email: record.email, deletedAt: null, isDeleted: { $ne: true } }).lean()
      : null;
    const usernameConflict = record.username
      ? await User.findOne({ _id: { $ne: record._id }, username: record.username, deletedAt: null, isDeleted: { $ne: true } }).lean()
      : null;
    if (emailConflict || usernameConflict) {
      throw ApiError.conflict('Cannot restore user because another active account uses the same username or email');
    }
    record.isDeleted = false;
    record.pendingDeletion = false;
    record.status = 'active';
    record.deletedAt = null;
    record.deletedBy = null;
    record.deletedByRole = null;
    record.deletionReason = '';
    record.deletionBatchId = null;
    record.deletionType = null;
    await record.save();
  } else if (reqDoc.recordType === DELETION_RECORD_TYPES.SOS && record) {
    record.isDeleted = false;
    record.pendingDeletion = false;
    record.deletedAt = null;
    record.deletedBy = null;
    record.deletedByRole = null;
    record.deletionReason = '';
    record.deletionBatchId = null;
    record.deletionType = null;
    await record.save();
  } else if (record) {
    record.pendingDeletion = false;
    if ('isDeleted' in record) record.isDeleted = false;
    if ('deletedAt' in record) record.deletedAt = null;
    await record.save();
  }

  reqDoc.status = DELETION_STATUS.REJECTED;
  reqDoc.reviewedBy = reqUser._id;
  reqDoc.reviewedByName = reqUser.username || reqUser.email || '';
  reqDoc.reviewedAt = new Date();
  reqDoc.reviewNote = String(note || '').trim();
  await reqDoc.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: reqDoc.organizationId || null,
    action: 'deletion.reject',
    targetResource: 'DeletionRequest',
    targetId: reqDoc._id,
    outcome: 'success',
    metadata: {
      recordType: reqDoc.recordType,
      recordId: String(reqDoc.recordId),
      note: reqDoc.reviewNote,
    },
  });

  return reqDoc;
}

async function executeEntityPermanentDeletion(recordType, record) {
  const id = record._id;
  switch (recordType) {
    case DELETION_RECORD_TYPES.ORGANIZATION: {
      if (record.isReservedAdmin || /^enforix$/i.test(String(record.name || '')) || String(record.code || '').toUpperCase() === 'ENFORIX') {
        throw ApiError.forbidden('The reserved Enforix Admin organization cannot be permanently deleted');
      }
      const orgSos = await Sos.find({ organizationId: id }).select('_id').lean();
      const orgSosIds = orgSos.map((s) => s._id);
      const [liveLocRes, sosRes, groupRes, userRes, checkInRes, welfareRes, yellowRes, notifRes] = await Promise.all([
        orgSosIds.length ? LiveLocationUpdate.deleteMany({ sosId: { $in: orgSosIds } }) : { deletedCount: 0 },
        Sos.deleteMany({ organizationId: id }),
        Collection.deleteMany({ organizationId: id }),
        User.deleteMany({ organizationId: id }),
        CheckIn.deleteMany({ organizationId: id }),
        WelfareCheckCycle.deleteMany({ organizationId: id }),
        YellowCode.deleteMany({ organizationId: id }),
        Notification.deleteMany({ organizationId: id }),
      ]);
      await PushToken.deleteMany({ organizationId: id });
      await Device.deleteMany({ organizationId: id });
      await Organization.deleteOne({ _id: id });
      return {
        deletedCollection: 'organizations',
        deletedId: String(id),
        deletedSos: sosRes.deletedCount || 0,
        deletedLiveLocationUpdates: liveLocRes.deletedCount || 0,
        deletedGroups: groupRes.deletedCount || 0,
        deletedUsers: userRes.deletedCount || 0,
        deletedCheckIns: checkInRes.deletedCount || 0,
        deletedWelfareCycles: welfareRes.deletedCount || 0,
        deletedYellowCodes: yellowRes.deletedCount || 0,
        deletedNotifications: notifRes.deletedCount || 0,
        preservedRelations: ['auditLogs'],
      };
    }
    case DELETION_RECORD_TYPES.USER: {
      await Sos.updateMany(
        { userId: id, creatorSnapshot: null },
        {
          $set: {
            creatorSnapshot: {
              username: record.username || null,
              name: record.username || record.email || 'Deleted User',
              role: record.role || 'user',
              mobileNumber: record.mobileNumber || null,
            },
          },
        }
      );
      await PushToken.deleteMany({ userId: id });
      await Device.updateMany(
        { 'associatedUsers.userId': id },
        { $pull: { associatedUsers: { userId: id } } }
      );
      await User.deleteOne({ _id: id });
      return {
        deletedCollection: 'users',
        deletedId: String(id),
        preservedRelations: ['sos', 'checkIns', 'welfareCycles', 'notifications', 'auditLogs'],
      };
    }
    case DELETION_RECORD_TYPES.GROUP: {
      await Sos.updateMany(
        { collectionId: id, groupSnapshot: null },
        { $set: { groupSnapshot: { name: record.name || 'Deleted Group', type: record.type || null } } }
      );
      await User.updateMany(
        { 'groupMemberships.collectionId': id },
        { $pull: { groupMemberships: { collectionId: id } } }
      );
      const affectedUsers = await User.find({ collectionId: id });
      for (const u of affectedUsers) {
        u.collectionId = u.groupMemberships?.length ? u.groupMemberships[0].collectionId : null;
        await u.save();
      }
      if (record.deletionType === 'group_and_users' && record.deletionBatchId) {
        const batchUsers = await User.find({ deletionBatchId: record.deletionBatchId, isDeleted: true });
        for (const bu of batchUsers) {
          await Sos.updateMany(
            { userId: bu._id, creatorSnapshot: null },
            {
              $set: {
                creatorSnapshot: {
                  username: bu.username || null,
                  name: bu.username || bu.email || 'Deleted User',
                  role: bu.role || 'user',
                  mobileNumber: bu.mobileNumber || null,
                },
              },
            }
          );
          await PushToken.deleteMany({ userId: bu._id });
        }
        await User.deleteMany({ deletionBatchId: record.deletionBatchId, isDeleted: true });
      }
      await Collection.deleteOne({ _id: id });
      return {
        deletedCollection: 'collections',
        deletedId: String(id),
        preservedRelations: ['users', 'sos', 'checkIns', 'yellowCodes', 'notifications', 'auditLogs'],
      };
    }
    case DELETION_RECORD_TYPES.SOS: {
      const liveLoc = await LiveLocationUpdate.deleteMany({ sosId: id });
      await Sos.deleteOne({ _id: id });
      return {
        deletedCollection: 'sos',
        deletedId: String(id),
        deletedLiveLocationUpdates: liveLoc.deletedCount || 0,
        preservedRelations: ['notifications', 'auditLogs'],
      };
    }
    case DELETION_RECORD_TYPES.CHECK_IN: {
      await CheckIn.deleteOne({ _id: id });
      return { deletedCollection: 'checkins', deletedId: String(id), preservedRelations: ['auditLogs'] };
    }
    case DELETION_RECORD_TYPES.WELFARE_CHECK: {
      await WelfareCheckCycle.deleteOne({ _id: id });
      return { deletedCollection: 'welfarecheckcycles', deletedId: String(id), preservedRelations: ['sos', 'auditLogs'] };
    }
    case DELETION_RECORD_TYPES.YELLOW_CODE: {
      const geo = await YellowCodeGeofenceEvent.deleteMany({ yellowCodeId: id });
      await YellowCode.deleteOne({ _id: id });
      return {
        deletedCollection: 'yellowcodes',
        deletedId: String(id),
        deletedGeofenceEvents: geo.deletedCount || 0,
        preservedRelations: ['auditLogs'],
      };
    }
    case DELETION_RECORD_TYPES.DEVICE: {
      const events = await DeviceLoginEvent.deleteMany({ deviceRef: id });
      await Device.deleteOne({ _id: id });
      return {
        deletedCollection: 'devices',
        deletedId: String(id),
        deletedLoginEvents: events.deletedCount || 0,
        preservedRelations: ['users', 'auditLogs'],
      };
    }
    default:
      throw ApiError.badRequest(`Unsupported deletion recordType: ${recordType}`);
  }
}

async function approvePermanentDeletion(id, note = '', reqUser, { isRetry = false } = {}) {
  const existing = await DeletionRequest.findById(id);
  if (!existing) throw ApiError.notFound('Deletion request not found');

  if (existing.status === DELETION_STATUS.PERMANENTLY_DELETED) {
    return { request: existing, alreadyDeleted: true };
  }
  if (existing.status === DELETION_STATUS.DELETION_IN_PROGRESS) {
    throw ApiError.conflict('Deletion is already in progress for this request');
  }
  if ([DELETION_STATUS.REJECTED, DELETION_STATUS.RESTORED].includes(existing.status)) {
    throw ApiError.conflict(`Cannot permanently delete a request in "${existing.status}" status`);
  }
  if (!isRetry && existing.status === DELETION_STATUS.DELETION_FAILED) {
    throw ApiError.conflict('Previous deletion failed; use retry endpoint to re-attempt');
  }
  if (isRetry && existing.status !== DELETION_STATUS.DELETION_FAILED) {
    throw ApiError.conflict('Only failed deletion requests can be retried');
  }

  const allowedFrom = isRetry
    ? [DELETION_STATUS.DELETION_FAILED]
    : [DELETION_STATUS.PENDING_APPROVAL, DELETION_STATUS.APPROVED_FOR_DELETION];

  const locked = await DeletionRequest.findOneAndUpdate(
    { _id: id, status: { $in: allowedFrom } },
    {
      $set: {
        status: DELETION_STATUS.DELETION_IN_PROGRESS,
        reviewedBy: reqUser._id,
        reviewedByName: reqUser.username || reqUser.email || '',
        reviewedAt: new Date(),
        reviewNote: String(note || existing.reviewNote || '').trim(),
      },
      ...(isRetry ? { $inc: { retryCount: 1 } } : {}),
    },
    { returnDocument: 'after' }
  );

  if (!locked) {
    throw ApiError.conflict('Deletion request state changed concurrently');
  }

  const record = await loadTargetRecord(locked.recordType, locked.recordId);

  // Legal hold protection
  if (locked.legalHold || record?.legalHold) {
    locked.status = DELETION_STATUS.DELETION_FAILED;
    locked.failureDetails = 'Record is under legal hold and cannot be permanently deleted.';
    await locked.save();
    await auditService.recordAuditEvent({
      actorId: reqUser._id,
      actorRole: reqUser.role,
      organizationId: locked.organizationId || null,
      action: 'deletion.permanent.blocked_legal_hold',
      targetResource: 'DeletionRequest',
      targetId: locked._id,
      outcome: 'failure',
      metadata: { recordType: locked.recordType, recordId: String(locked.recordId) },
    });
    throw ApiError.conflict(locked.failureDetails);
  }

  // Organization consistency check
  if (record) {
    const recOrgId = record.organizationId?._id || record.organizationId || null;
    const reqOrgId = locked.organizationId ? String(locked.organizationId) : null;
    if ((recOrgId ? String(recOrgId) : null) !== reqOrgId) {
      locked.status = DELETION_STATUS.DELETION_FAILED;
      locked.failureDetails = 'Target record organization mismatch.';
      await locked.save();
      throw ApiError.forbidden(locked.failureDetails);
    }
    if (locked.organizationId) {
      const org = await Organization.findById(locked.organizationId).select('_id');
      if (!org) {
        locked.status = DELETION_STATUS.DELETION_FAILED;
        locked.failureDetails = 'Target organization no longer exists.';
        await locked.save();
        throw ApiError.notFound(locked.failureDetails);
      }
    }
  }

  // Step 1: R2 / Storage media deletion for SOS records (or previously recorded keys on retry)
  const r2Outcomes = [];
  if (locked.recordType === DELETION_RECORD_TYPES.SOS) {
    const keySet = new Set();
    if (record) {
      for (const comp of ['frontImage', 'backImage', 'audio']) {
        const ref = record.components?.[comp]?.storageRef;
        if (ref) keySet.add(ref);
      }
    }
    for (const ref of locked.dependenciesSummary?.mediaObjectKeys || []) {
      if (ref) keySet.add(ref);
    }

    for (const key of keySet) {
      try {
        const outcome = await storageProvider.deleteObject(key, {
          expectedOrgId: locked.organizationId ? String(locked.organizationId) : null,
          expectedRecordId: String(locked.recordId),
          allowLegacySosPrefix: true,
        });
        r2Outcomes.push(outcome);
      } catch (err) {
        r2Outcomes.push({
          key,
          status: 'failed',
          error: err?.message || 'Storage deletion error',
        });
      }
    }
  }

  const failedMedia = r2Outcomes.filter((o) => o.status === 'failed');
  if (failedMedia.length > 0) {
    locked.status = DELETION_STATUS.DELETION_FAILED;
    locked.r2Result = { objects: r2Outcomes, failedCount: failedMedia.length };
    locked.failureDetails = `Storage media deletion failed for ${failedMedia.length} object(s): ${failedMedia.map((f) => `${f.key} (${f.error})`).join('; ')}`;
    await locked.save();

    await auditService.recordAuditEvent({
      actorId: reqUser._id,
      actorRole: reqUser.role,
      organizationId: locked.organizationId || null,
      action: 'deletion.permanent.failed',
      targetResource: 'DeletionRequest',
      targetId: locked._id,
      outcome: 'failure',
      metadata: {
        recordType: locked.recordType,
        recordId: String(locked.recordId),
        r2Result: locked.r2Result,
        failureDetails: locked.failureDetails,
      },
    });

    throw ApiError.serviceUnavailable(locked.failureDetails);
  }

  // Step 2: MongoDB permanent deletion
  let mongoResult = { deletedCollection: locked.recordType, deletedId: String(locked.recordId), alreadyMissing: !record };
  if (record) {
    try {
      mongoResult = await executeEntityPermanentDeletion(locked.recordType, record);
    } catch (err) {
      locked.status = DELETION_STATUS.DELETION_FAILED;
      locked.r2Result = r2Outcomes.length ? { objects: r2Outcomes, failedCount: 0 } : null;
      locked.failureDetails = `MongoDB deletion failed: ${err?.message || 'unknown error'}`;
      await locked.save();

      await auditService.recordAuditEvent({
        actorId: reqUser._id,
        actorRole: reqUser.role,
        organizationId: locked.organizationId || null,
        action: 'deletion.permanent.failed',
        targetResource: 'DeletionRequest',
        targetId: locked._id,
        outcome: 'failure',
        metadata: {
          recordType: locked.recordType,
          recordId: String(locked.recordId),
          failureDetails: locked.failureDetails,
        },
      });
      throw err;
    }
  }

  locked.status = DELETION_STATUS.PERMANENTLY_DELETED;
  locked.mongoResult = mongoResult;
  locked.r2Result = r2Outcomes.length ? { objects: r2Outcomes, failedCount: 0 } : { objects: [], failedCount: 0 };
  locked.failureDetails = '';
  locked.completedAt = new Date();
  await locked.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: locked.organizationId || null,
    action: 'deletion.permanent.success',
    targetResource: 'DeletionRequest',
    targetId: locked._id,
    outcome: 'success',
    metadata: {
      recordType: locked.recordType,
      recordId: String(locked.recordId),
      mongoResult,
      r2Result: locked.r2Result,
    },
  });

  return { request: locked, alreadyDeleted: false };
}

async function retryDeletionRequest(id, note = '', reqUser) {
  return approvePermanentDeletion(id, note, reqUser, { isRetry: true });
}

module.exports = {
  createDeletionRequest,
  listDeletionRequests,
  getDeletionRequestById,
  restoreDeletionRequest,
  rejectDeletionRequest,
  approvePermanentDeletion,
  retryDeletionRequest,
};

