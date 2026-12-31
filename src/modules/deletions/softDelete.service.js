const crypto = require('crypto');
const Organization = require('../organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../organizations/organization.model');
const Collection = require('../collections/collection.model');
const User = require('../users/user.model');
const Sos = require('../sos/sos.model');
const { LIVE_LOCATION_STATUS } = require('../../constants/sosConstants');
const Device = require('../devices/device.model');
const PushToken = require('../notifications/pushToken.model');
const Invitation = require('../invitations/invitation.model');
const DeletionRequest = require('./deletionRequest.model');
const {
  DELETION_STATUS,
  DELETION_RECORD_TYPES,
  ACTIVE_DELETION_STATUSES,
} = require('./deletionRequest.model');
const auditService = require('../audit/audit.service');
const wsHub = require('../../services/realtime/wsHub');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { assertSameOrganization } = require('../../utils/tenantScope');

function isEnforixOrg(org) {
  if (!org) return false;
  return Boolean(
    org.isReservedAdmin ||
    /^enforix$/i.test(String(org.name || '').trim()) ||
    String(org.code || '').trim().toUpperCase() === 'ENFORIX'
  );
}

async function upsertTrashEntry({
  organizationId = null,
  reqUser,
  recordType,
  recordId,
  recordLabel,
  reason = '',
  deletionBatchId,
  deletionType,
  recordSnapshot = {},
  dependenciesSummary = {},
  cascadeSummary = {},
}) {
  const existing = await DeletionRequest.findOne({
    recordType,
    recordId,
    status: { $in: ACTIVE_DELETION_STATUSES },
  });
  if (existing) {
    existing.deletionBatchId = deletionBatchId;
    existing.deletionType = deletionType;
    existing.cascadeSummary = cascadeSummary;
    existing.dependenciesSummary = dependenciesSummary;
    if (reason) existing.reason = reason;
    await existing.save();
    return existing;
  }
  return DeletionRequest.create({
    organizationId,
    requesterId: reqUser?._id || reqUser?.id,
    requesterName: reqUser?.username || reqUser?.email || 'Administrator',
    requesterRole: reqUser?.role || ROLES.ADMIN,
    recordType,
    recordId,
    recordLabel,
    reason: String(reason || '').trim(),
    status: DELETION_STATUS.PENDING_APPROVAL,
    deletionBatchId,
    deletionType,
    recordSnapshot,
    dependenciesSummary,
    cascadeSummary,
  });
}

async function softDeleteOrganization(orgId, { reason = '', reqUser }) {
  if (!reqUser || reqUser.role !== ROLES.ADMIN) {
    throw ApiError.forbidden('Only Super Admin can delete an organization');
  }
  const org = await Organization.findById(orgId);
  if (!org) {
    throw ApiError.notFound('Organization not found');
  }
  if (isEnforixOrg(org)) {
    throw ApiError.forbidden('The reserved Enforix Admin organization cannot be deleted');
  }
  if (org.isDeleted || org.deletedAt) {
    return { organization: org, alreadyDeleted: true, deletionBatchId: org.deletionBatchId };
  }

  const now = new Date();
  const deletionBatchId = crypto.randomUUID();
  const actorId = reqUser._id || reqUser.id;
  const actorRole = reqUser.role;
  const trimmedReason = String(reason || 'Organization deleted by Super Admin').trim();

  const softSet = {
    isDeleted: true,
    pendingDeletion: true,
    deletedAt: now,
    deletedBy: actorId,
    deletedByRole: actorRole,
    deletionReason: trimmedReason,
    deletionBatchId,
    deletionType: 'organization_cascade',
  };

  await Organization.updateOne(
    { _id: org._id, isDeleted: { $ne: true } },
    { $set: { ...softSet, status: ORGANIZATION_STATUS.INACTIVE } }
  );

  const [groupsRes, usersRes, sosRes] = await Promise.all([
    Collection.updateMany(
      { organizationId: org._id, isDeleted: { $ne: true }, deletedAt: null },
      { $set: softSet }
    ),
    User.updateMany(
      { organizationId: org._id, isDeleted: { $ne: true }, deletedAt: null },
      {
        $set: { ...softSet, status: 'inactive' },
        $inc: { tokenVersion: 1 },
      }
    ),
    Sos.updateMany(
      { organizationId: org._id, isDeleted: { $ne: true }, deletedAt: null },
      {
        $set: {
          ...softSet,
          'liveLocation.status': LIVE_LOCATION_STATUS.STOPPED_SOS_DEACTIVATED,
          'liveLocation.stoppedAt': now,
        },
      }
    ),
  ]);

  const orgUsers = await User.find({ organizationId: org._id }).select('_id').lean();
  const orgUserIds = orgUsers.map((u) => u._id);
  if (orgUserIds.length > 0) {
    await Promise.all([
      PushToken.deleteMany({ userId: { $in: orgUserIds } }),
      Device.updateMany(
        { 'associatedUsers.userId': { $in: orgUserIds } },
        { $pull: { associatedUsers: { userId: { $in: orgUserIds } } } }
      ),
    ]);
  }
  await Invitation.updateMany(
    { organizationId: org._id, status: 'pending' },
    { $set: { status: 'revoked' } }
  );

  wsHub.disconnectOrganizationClients(org._id, 'This organization has been deleted.');

  const cascadeSummary = {
    groupsSoftDeleted: groupsRes.modifiedCount || 0,
    usersSoftDeleted: usersRes.modifiedCount || 0,
    sosSoftDeleted: sosRes.modifiedCount || 0,
  };

  const trashEntry = await upsertTrashEntry({
    organizationId: org._id,
    reqUser,
    recordType: DELETION_RECORD_TYPES.ORGANIZATION,
    recordId: org._id,
    recordLabel: `${org.name} (${org.code})`,
    reason: trimmedReason,
    deletionBatchId,
    deletionType: 'organization_cascade',
    recordSnapshot: { name: org.name, code: org.code, status: org.status },
    dependenciesSummary: {
      groupsAffected: cascadeSummary.groupsSoftDeleted,
      usersAffected: cascadeSummary.usersSoftDeleted,
      sosAffected: cascadeSummary.sosSoftDeleted,
    },
    cascadeSummary,
  });

  await auditService.recordAuditEvent({
    actorId,
    actorRole,
    organizationId: org._id,
    action: 'organization.soft_delete',
    targetResource: 'Organization',
    targetId: org._id,
    outcome: 'success',
    metadata: { deletionBatchId, reason: trimmedReason, ...cascadeSummary },
  });

  const updatedOrg = await Organization.findById(org._id);
  return { organization: updatedOrg, deletionBatchId, cascadeSummary, trashEntry };
}

async function getCollectionDeletionImpact(collectionId, reqUser) {
  const collection = await Collection.findById(collectionId);
  if (!collection || collection.isDeleted || collection.deletedAt) {
    throw ApiError.notFound('Group not found');
  }
  assertSameOrganization(reqUser, collection.organizationId);

  const memberUsers = await User.find({
    deletedAt: null,
    isDeleted: { $ne: true },
    $or: [{ collectionId: collection._id }, { 'groupMemberships.collectionId': collection._id }],
  })
    .select('_id collectionId groupMemberships')
    .lean();

  let sharedUsersCount = 0;
  for (const u of memberUsers) {
    const groupIds = new Set(
      (u.groupMemberships || []).map((m) => String(m.collectionId?._id || m.collectionId)).filter(Boolean)
    );
    if (u.collectionId) groupIds.add(String(u.collectionId));
    if (groupIds.size > 1) sharedUsersCount += 1;
  }

  const preservedSosCount = await Sos.countDocuments({
    collectionId: collection._id,
    deletedAt: null,
    isDeleted: { $ne: true },
  });

  return {
    groupId: String(collection._id),
    groupName: collection.name,
    affectedUsersCount: memberUsers.length,
    sharedUsersCount,
    affectedMembershipsCount: memberUsers.length,
    preservedSosCount,
  };
}

async function softDeleteCollection(collectionId, { mode = 'group_only', reason = '', reqUser }) {
  if (!['group_only', 'group_and_users'].includes(mode)) {
    throw ApiError.badRequest('Group deletion mode must be "group_only" or "group_and_users"');
  }
  const collection = await Collection.findById(collectionId);
  if (!collection || collection.isDeleted || collection.deletedAt) {
    throw ApiError.notFound('Group not found');
  }
  assertSameOrganization(reqUser, collection.organizationId);

  const now = new Date();
  const deletionBatchId = crypto.randomUUID();
  const actorId = reqUser._id || reqUser.id;
  const actorRole = reqUser.role;
  const trimmedReason = String(reason || `Group deleted (${mode})`).trim();

  const memberUsers = await User.find({
    deletedAt: null,
    isDeleted: { $ne: true },
    $or: [{ collectionId: collection._id }, { 'groupMemberships.collectionId': collection._id }],
  });

  const preservedSosCount = await Sos.countDocuments({
    collectionId: collection._id,
    deletedAt: null,
    isDeleted: { $ne: true },
  });

  await Collection.updateOne(
    { _id: collection._id },
    {
      $set: {
        isDeleted: true,
        pendingDeletion: true,
        deletedAt: now,
        deletedBy: actorId,
        deletedByRole: actorRole,
        deletionReason: trimmedReason,
        deletionBatchId,
        deletionType: mode,
      },
    }
  );

  let usersSoftDeleted = 0;
  for (const member of memberUsers) {
    member.groupMemberships = (member.groupMemberships || []).filter(
      (m) => String(m.collectionId?._id || m.collectionId) !== String(collection._id)
    );
    if (String(member.collectionId?._id || member.collectionId) === String(collection._id)) {
      member.collectionId = member.groupMemberships[0]?.collectionId || null;
    }

    if (mode === 'group_and_users' && member.role !== ROLES.ADMIN) {
      member.isDeleted = true;
      member.pendingDeletion = true;
      member.status = 'inactive';
      member.deletedAt = now;
      member.deletedBy = actorId;
      member.deletedByRole = actorRole;
      member.deletionReason = trimmedReason;
      member.deletionBatchId = deletionBatchId;
      member.deletionType = 'group_and_users';
      member.tokenVersion = (member.tokenVersion || 0) + 1;
      usersSoftDeleted += 1;
    }
    await member.save();

    if (mode === 'group_and_users' && member.role !== ROLES.ADMIN) {
      await Promise.all([
        PushToken.deleteMany({ userId: member._id }),
        Device.updateMany(
          { 'associatedUsers.userId': member._id },
          { $pull: { associatedUsers: { userId: member._id } } }
        ).catch(() => {}),
      ]);
    }
  }

  const cascadeSummary = {
    mode,
    affectedMemberships: memberUsers.length,
    usersSoftDeleted,
    preservedSosCount,
  };

  const trashEntry = await upsertTrashEntry({
    organizationId: collection.organizationId || null,
    reqUser,
    recordType: DELETION_RECORD_TYPES.GROUP,
    recordId: collection._id,
    recordLabel: collection.name,
    reason: trimmedReason,
    deletionBatchId,
    deletionType: mode,
    recordSnapshot: { name: collection.name, type: collection.type },
    dependenciesSummary: {
      assignedUsersPreserved: mode === 'group_only' ? memberUsers.length : 0,
      usersSoftDeleted,
      preservedSosIncidents: preservedSosCount,
    },
    cascadeSummary,
  });

  await auditService.recordAuditEvent({
    actorId,
    actorRole,
    organizationId: collection.organizationId || null,
    action: 'collection.soft_delete',
    targetResource: 'Collection',
    targetId: collection._id,
    outcome: 'success',
    metadata: { deletionBatchId, mode, ...cascadeSummary },
  });

  return { groupId: String(collection._id), deletionBatchId, mode, cascadeSummary, trashEntry };
}

async function softDeleteUser(userId, { reason = '', reqUser }) {
  const user = await User.findById(userId);
  if (!user || user.isDeleted || user.deletedAt) {
    throw ApiError.notFound('User not found');
  }
  if (reqUser) {
    assertSameOrganization(reqUser, user.organizationId);
    if (reqUser.role !== ROLES.ADMIN && user.role === ROLES.ADMIN) {
      throw ApiError.forbidden('Only Super Admin can delete Admin accounts');
    }
  }

  const now = new Date();
  const deletionBatchId = crypto.randomUUID();
  const actorId = reqUser?._id || reqUser?.id || null;
  const actorRole = reqUser?.role || ROLES.ADMIN;
  const trimmedReason = String(reason || 'User deleted').trim();

  user.isDeleted = true;
  user.pendingDeletion = true;
  user.status = 'inactive';
  user.deletedAt = now;
  user.deletedBy = actorId;
  user.deletedByRole = actorRole;
  user.deletionReason = trimmedReason;
  user.deletionBatchId = deletionBatchId;
  user.deletionType = 'user_soft_delete';
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  user.collectionId = null;
  user.groupMemberships = [];
  await user.save();

  const preservedSosCount = await Sos.countDocuments({ userId: user._id });

  await Promise.all([
    PushToken.deleteMany({ userId: user._id }),
    Device.updateMany(
      { 'associatedUsers.userId': user._id },
      { $pull: { associatedUsers: { userId: user._id } } }
    ),
    user.email
      ? Invitation.updateMany(
          { email: String(user.email).toLowerCase(), status: 'pending' },
          { $set: { status: 'revoked' } }
        )
      : Promise.resolve(),
  ]);

  const trashEntry = reqUser
    ? await upsertTrashEntry({
        organizationId: user.organizationId || null,
        reqUser,
        recordType: DELETION_RECORD_TYPES.USER,
        recordId: user._id,
        recordLabel: user.username || user.email || String(user._id),
        reason: trimmedReason,
        deletionBatchId,
        deletionType: 'user_soft_delete',
        recordSnapshot: { username: user.username, email: user.email, role: user.role },
        dependenciesSummary: { preservedSosIncidents: preservedSosCount },
        cascadeSummary: { preservedSosCount },
      })
    : null;

  await auditService.recordAuditEvent({
    actorId,
    actorRole,
    organizationId: user.organizationId || null,
    action: 'user.soft_delete',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
    metadata: { deletionBatchId, preservedSosCount, reason: trimmedReason },
  });

  return { user, deletionBatchId, preservedSosCount, trashEntry };
}

module.exports = {
  isEnforixOrg,
  upsertTrashEntry,
  softDeleteOrganization,
  getCollectionDeletionImpact,
  softDeleteCollection,
  softDeleteUser,
};
