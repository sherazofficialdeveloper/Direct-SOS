const Collection = require('./collection.model');
const User = require('../users/user.model');
const ApiError = require('../../utils/ApiError');
const { resolveTenantScope, buildOrganizationFilter, assertSameOrganization } = require('../../utils/tenantScope');
const { COLLECTION_TYPES } = require('../../constants/sosConstants');
const { ROLES } = require('../../constants/roles');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const escapeRegex = require('../../utils/escapeRegex');
const { parseTime } = require('../welfare/schedule.util');

function titleCase(str) {
  return str.charAt(0).toUpperCase() + str.slice(1);
}

/**
 * Resolves the final `name` for a collection given its type and the
 * (optional) name supplied by the admin.
 *   - type === "other": a non-empty custom name is REQUIRED.
 *   - any other type: name defaults to the title-cased type
 *     (e.g. "family" -> "Family") unless the admin supplied one.
 * This is the single place this rule is enforced, for both create and
 * update, so validation and business logic can't drift apart.
 */
function resolveName(type, name) {
  const trimmed = name && name.trim();
  if (type === COLLECTION_TYPES.OTHER) {
    if (!trimmed) {
      throw ApiError.badRequest('A custom collection name is required when type is "other"');
    }
    return trimmed;
  }
  if (type === COLLECTION_TYPES.PERSONAL) return 'Personal';
  if (type === COLLECTION_TYPES.EMPLOYEES) return 'Employees';
  // Preserve legacy records/clients exactly as they were stored.
  if (type === COLLECTION_TYPES.LEGACY_FAMILY || type === COLLECTION_TYPES.LEGACY_WORKERS) {
    return titleCase(type);
  }
  return trimmed || titleCase(type);
}

async function normalizeWelfareSchedule(raw, organizationId) {
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: false,
      type: null,
      reminderTime: '',
      intervalMinutes: null,
      workingHours: {start: '', end: ''},
      memberIds: [],
      leaderIds: [],
      memberSchedules: [],
    };
  }
  const enabled = raw.enabled === true;
  const type = raw.type;
  const intervalMinutes = Number(raw.intervalMinutes);
  const start = String(raw.workingHours?.start || '').trim();
  const end = String(raw.workingHours?.end || '').trim();
  const reminderTime = String(raw.reminderTime || '').trim();
  const SUPPORTED_WELFARE_TYPES = ['overnight', 'weekend', 'before8', 'weekdays_daytime', 'weekdays_afterhours', 'weekends_24h'];
  if (enabled && !SUPPORTED_WELFARE_TYPES.includes(type)) {
    throw ApiError.badRequest('An enabled Welfare Timer requires a supported schedule type');
  }
  if (enabled && (
    !Number.isSafeInteger(intervalMinutes) ||
    intervalMinutes < 1 ||
    parseTime(start) === null ||
    parseTime(end) === null ||
    parseTime(start) === parseTime(end)
  )) {
    throw ApiError.badRequest('An enabled Welfare Timer requires valid group hours and a positive reminder interval');
  }
  if (enabled && type === 'before8' && (
    parseTime(reminderTime) === null ||
    parseTime(reminderTime) > 20 * 60
  )) {
    throw ApiError.badRequest('Before-8 Welfare Timer requires a cutoff time at or before 8:00 PM');
  }

  const memberIds = Array.from(new Set((Array.isArray(raw.memberIds) ? raw.memberIds : []).map(String)));
  const leaderIds = Array.from(new Set((Array.isArray(raw.leaderIds) ? raw.leaderIds : []).map(String)));
  const memberSchedules = (Array.isArray(raw.memberSchedules) ? raw.memberSchedules : []).map(item => ({
    userId: String(item.userId || ''),
    start: String(item.start || '').trim(),
    end: String(item.end || '').trim(),
  }));
  const uniqueScheduleIds = new Set();
  for (const schedule of memberSchedules) {
    if (
      !memberIds.includes(schedule.userId) ||
      uniqueScheduleIds.has(schedule.userId) ||
      (schedule.start && parseTime(schedule.start) === null) ||
      (schedule.end && parseTime(schedule.end) === null) ||
      (schedule.start && schedule.end && parseTime(schedule.start) === parseTime(schedule.end))
    ) {
      throw ApiError.badRequest('Member working hours must be valid and belong to selected Welfare Timer members');
    }
    uniqueScheduleIds.add(schedule.userId);
  }

  if (enabled && (!organizationId || !memberIds.length)) {
    throw ApiError.badRequest('An enabled Welfare Timer requires an organization and at least one selected User');
  }
  const assignedIds = [...memberIds, ...leaderIds];
  if (assignedIds.length) {
    if (!organizationId) {
      throw ApiError.badRequest('Welfare Timer members and leaders require an organization');
    }
    const assignedUsers = await User.find({
      _id: {$in: assignedIds},
      organizationId,
      deletedAt: null,
    }).select('_id role groupMemberships').lean();
    const usersById = new Map(assignedUsers.map(user => [String(user._id), user]));
    if (assignedUsers.length !== new Set(assignedIds).size) {
      throw ApiError.badRequest('Every Welfare Timer member and People Leader must belong to this organization');
    }
    if (memberIds.some(id => usersById.get(id)?.role !== ROLES.USER)) {
      throw ApiError.badRequest('Welfare Timer members must be User accounts');
    }
    if (leaderIds.some(id => {
      const leader = usersById.get(id);
      return !leader || (
        leader.role !== ROLES.PEOPLE_LEADER &&
        !(leader.groupMemberships || []).some(item => ['boss', 'people leader'].includes(String(item.role).toLowerCase()))
      );
    })) {
      throw ApiError.badRequest('Welfare Timer escalation recipients must be People Leaders in this organization');
    }
  }

  return {
    enabled,
    type: SUPPORTED_WELFARE_TYPES.includes(type) ? type : null,
    reminderTime,
    intervalMinutes: enabled ? intervalMinutes : (Number.isSafeInteger(intervalMinutes) && intervalMinutes > 0 ? intervalMinutes : null),
    workingHours: {start, end},
    memberIds,
    leaderIds,
    memberSchedules,
  };
}

function normalizeCapacity(rawCapacity, fallback = 50) {
  if (rawCapacity === undefined || rawCapacity === null || rawCapacity === '') {
    return fallback;
  }
  const parsed = Number(rawCapacity);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
    throw ApiError.badRequest('Group capacity must be an integer between 1 and 50');
  }
  return parsed;
}

async function createCollection({ type, name, emergencyCallNumber, organizationId = null, welfareSchedule, capacity }) {
  const resolvedName = resolveName(type, name);
  const resolvedCapacity = normalizeCapacity(capacity, 50);
  const normalizedWelfareSchedule = await normalizeWelfareSchedule(welfareSchedule, organizationId);
  const collection = await Collection.create({
    type,
    name: resolvedName,
    emergencyCallNumber,
    capacity: resolvedCapacity,
    organizationId: organizationId || null,
    isWelfareCheckGroup: normalizedWelfareSchedule.enabled,
    welfareSchedule: normalizedWelfareSchedule,
  });
  return collection;
}

async function listCollections(query = {}, reqUser = null) {
  const { page, limit, skip } = parsePagination(query);
  const filter = reqUser
    ? { ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)), pendingDeletion: { $ne: true }, isDeleted: { $ne: true }, deletedAt: null }
    : { pendingDeletion: { $ne: true }, isDeleted: { $ne: true }, deletedAt: null };
  if (!reqUser && query.organizationId) filter.organizationId = query.organizationId;
  if (query.type) filter.type = query.type;
  if (query.search) filter.name = { $regex: escapeRegex(query.search), $options: 'i' };

  if (reqUser?.role === ROLES.PEOPLE_LEADER) {
    const leader = await User.findById(reqUser.id).select('collectionId groupMemberships').lean();
    const leaderGroupIds = new Set();
    if (leader?.collectionId) leaderGroupIds.add(String(leader.collectionId));
    for (const m of leader?.groupMemberships || []) {
      const cid = m?.collectionId?._id || m?.collectionId;
      if (cid) leaderGroupIds.add(String(cid));
    }
    filter._id = { $in: Array.from(leaderGroupIds) };
  }

  const [items, total] = await Promise.all([
    Collection.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    Collection.countDocuments(filter),
  ]);

  const itemsWithCounts = await Promise.all(items.map(async item => {
    const userCount = await User.countDocuments({
      deletedAt: null,
      $or: [{ collectionId: item._id }, { 'groupMemberships.collectionId': item._id }],
    });
    return {...item.toObject(), userCount};
  }));

  return { items: itemsWithCounts, meta: buildPaginationMeta({ page, limit, total }) };
}

async function getCollectionById(id, reqUser = null) {
  const collection = await Collection.findById(id);
  if (!collection || collection.isDeleted || collection.deletedAt) {
    throw ApiError.notFound('Collection not found');
  }
  if (reqUser) {
    assertSameOrganization(reqUser, collection.organizationId);
    if (reqUser.role === ROLES.PEOPLE_LEADER) {
      const leader = await User.findById(reqUser.id).select('collectionId groupMemberships').lean();
      const leaderGroupIds = new Set();
      if (leader?.collectionId) leaderGroupIds.add(String(leader.collectionId));
      for (const m of leader?.groupMemberships || []) {
        const cid = m?.collectionId?._id || m?.collectionId;
        if (cid) leaderGroupIds.add(String(cid));
      }
      if (!leaderGroupIds.has(String(collection._id))) {
        throw ApiError.forbidden('You do not have permission to access this group');
      }
    }
  }
  if (reqUser) {
    assertSameOrganization(reqUser, collection.organizationId);
  }
  return collection;
}

async function deleteCollection(id, { mode = 'group_only', reason = '', reqUser = null } = {}) {
  const { softDeleteCollection } = require('../deletions/softDelete.service');
  return softDeleteCollection(id, { mode, reason, reqUser });
}

async function removeCollectionUser(collectionId, userId, reqUser = null) {
  await getCollectionById(collectionId, reqUser);
  const user = await User.findById(userId);
  if (!user) {
    throw ApiError.notFound('User not found');
  }

  user.groupMemberships = (user.groupMemberships || []).filter(
    m => String(m.collectionId?._id || m.collectionId) !== String(collectionId)
  );

  if (String(user.collectionId?._id || user.collectionId) === String(collectionId)) {
    user.collectionId = user.groupMemberships[0]?.collectionId?._id || user.groupMemberships[0]?.collectionId || null;
  }

  await user.save();
  return user;
}

async function assignCollectionLeaders(collectionId, leaderIds = [], reqUser = null) {
  const collection = await getCollectionById(collectionId, reqUser);
  if (!collection.organizationId) {
    throw ApiError.badRequest('Group must belong to an organisation to assign People Leaders');
  }

  const uniqueLeaderIds = Array.from(new Set((Array.isArray(leaderIds) ? leaderIds : []).map(String).filter(Boolean)));
  if (uniqueLeaderIds.length > 0) {
    const validLeaders = await User.find({
      _id: { $in: uniqueLeaderIds },
      organizationId: collection.organizationId,
      role: ROLES.PEOPLE_LEADER,
      deletedAt: null,
    }).select('_id').lean();
    if (validLeaders.length !== uniqueLeaderIds.length) {
      throw ApiError.badRequest('All selected People Leaders must belong to this organisation');
    }
  }

  const targetIdStr = String(collection._id);
  const orgLeaders = await User.find({
    organizationId: collection.organizationId,
    role: ROLES.PEOPLE_LEADER,
    deletedAt: null,
  });

  for (const leader of orgLeaders) {
    const leaderIdStr = String(leader._id);
    const shouldBeAssigned = uniqueLeaderIds.includes(leaderIdStr);
    const memberships = Array.isArray(leader.groupMemberships) ? [...leader.groupMemberships] : [];
    const currentlyInGroup = memberships.some(
      (m) => String(m?.collectionId?._id || m?.collectionId) === targetIdStr
    ) || String(leader.collectionId?._id || leader.collectionId || '') === targetIdStr;

    if (shouldBeAssigned && !currentlyInGroup) {
      memberships.push({ collectionId: collection._id, role: 'people leader' });
      leader.groupMemberships = memberships;
      if (!leader.collectionId) {
        leader.collectionId = collection._id;
      }
      await leader.save();
    } else if (!shouldBeAssigned && currentlyInGroup) {
      leader.groupMemberships = memberships.filter(
        (m) => String(m?.collectionId?._id || m?.collectionId) !== targetIdStr
      );
      if (String(leader.collectionId?._id || leader.collectionId || '') === targetIdStr) {
        leader.collectionId = leader.groupMemberships[0]?.collectionId?._id || leader.groupMemberships[0]?.collectionId || null;
      }
      await leader.save();
    }
  }

  return { collectionId: targetIdStr, leaderIds: uniqueLeaderIds };
}

async function addCollectionUsers(collectionId, userIds = [], reqUser = null) {
  const collection = await getCollectionById(collectionId, reqUser);
  if (!collection.organizationId) {
    throw ApiError.badRequest('Group must belong to an organisation to assign Users');
  }

  const uniqueUserIds = Array.from(new Set((Array.isArray(userIds) ? userIds : []).map(String).filter(Boolean)));
  if (uniqueUserIds.length === 0) {
    throw ApiError.badRequest('Select at least one User to assign');
  }

  const targetUsers = await User.find({
    _id: { $in: uniqueUserIds },
    organizationId: collection.organizationId,
    role: ROLES.USER,
    deletedAt: null,
  });

  if (targetUsers.length !== uniqueUserIds.length) {
    throw ApiError.badRequest('All selected Users must belong to this organisation');
  }

  const targetIdStr = String(collection._id);
  const currentMemberCount = await User.countDocuments({
    deletedAt: null,
    role: ROLES.USER,
    $or: [{ collectionId: collection._id }, { 'groupMemberships.collectionId': collection._id }],
  });

  const usersToAdd = targetUsers.filter((u) => {
    const inMemberships = (u.groupMemberships || []).some(
      (m) => String(m?.collectionId?._id || m?.collectionId) === targetIdStr
    );
    const isPrimary = String(u.collectionId?._id || u.collectionId || '') === targetIdStr;
    return !inMemberships && !isPrimary;
  });

  const maxCapacity = Math.min(50, Math.max(1, Number(collection.capacity) || 50));
  if (currentMemberCount + usersToAdd.length > maxCapacity) {
    throw ApiError.badRequest(`Group capacity limit (${maxCapacity} members) exceeded`);
  }

  const addedUserIds = [];
  for (const user of usersToAdd) {
    const memberships = Array.isArray(user.groupMemberships) ? [...user.groupMemberships] : [];
    memberships.push({ collectionId: collection._id, role: 'user' });
    user.groupMemberships = memberships;
    if (!user.collectionId) {
      user.collectionId = collection._id;
    }
    await user.save();
    addedUserIds.push(String(user._id));
  }

  return {
    collectionId: targetIdStr,
    addedUserIds,
    capacity: maxCapacity,
    memberCount: currentMemberCount + addedUserIds.length,
  };
}

async function updateCollection(id, updates) {
  const collection = await getCollectionById(id);

  const nextType = updates.type !== undefined ? updates.type : collection.type;
  const nextNameInput = updates.name !== undefined ? updates.name : collection.name;
  const resolvedName = resolveName(nextType, nextNameInput);

  collection.type = nextType;
  collection.name = resolvedName;
  if (updates.emergencyCallNumber !== undefined) {
    collection.emergencyCallNumber = updates.emergencyCallNumber;
  }
  if (updates.capacity !== undefined) {
    collection.capacity = normalizeCapacity(updates.capacity, collection.capacity || 50);
  }
  if (updates.welfareSchedule !== undefined) {
    collection.welfareSchedule = await normalizeWelfareSchedule(updates.welfareSchedule, collection.organizationId);
    collection.isWelfareCheckGroup = collection.welfareSchedule.enabled;
  }

  await collection.save();
  return collection;
}

/**
 * Returns the authenticated user's assigned collections (groups) along with
 * active members in those collections so User/People Leader clients can resolve
 * group `emergencyCallNumber` and SMS recipient mobile numbers without needing
 * admin-level `listCollections` permission.
 */
async function getMyCollections(reqUser) {
  const userId = reqUser?.id || reqUser?._id;
  if (!userId) {
    throw ApiError.unauthorized('Authentication required');
  }

  const user = await User.findById(userId)
    .select('collectionId groupMemberships organizationId role')
    .lean();

  if (!user) {
    throw ApiError.notFound('User not found');
  }

  const idSet = new Set();
  if (user.collectionId) idSet.add(String(user.collectionId));
  for (const membership of user.groupMemberships || []) {
    const cid = membership?.collectionId?._id || membership?.collectionId;
    if (cid) idSet.add(String(cid));
  }
  if (reqUser.role === ROLES.PEOPLE_LEADER && Array.isArray(reqUser.assignedCollectionIds)) {
    for (const cid of reqUser.assignedCollectionIds) {
      if (cid) idSet.add(String(cid));
    }
  }

  const collectionIds = Array.from(idSet);
  if (collectionIds.length === 0) {
    return { collections: [], members: [] };
  }

  const orgFilter = user.organizationId ? { organizationId: user.organizationId } : {};

  const [collections, members] = await Promise.all([
    Collection.find({
      _id: { $in: collectionIds },
      ...orgFilter,
      isDeleted: { $ne: true },
    })
      .select('_id name type emergencyCallNumber organizationId isActive isWelfareCheckGroup welfareSchedule')
      .lean(),
    User.find({
      ...orgFilter,
      isDeleted: { $ne: true },
      isActive: { $ne: false },
      $or: [
        { collectionId: { $in: collectionIds } },
        { 'groupMemberships.collectionId': { $in: collectionIds } },
      ],
    })
      .select('_id name username email mobileNumber role collectionId groupMemberships')
      .lean(),
  ]);

  return { collections, members };
}

module.exports = {
  createCollection,
  listCollections,
  getCollectionById,
  getMyCollections,
  updateCollection,
  deleteCollection,
  removeCollectionUser,
  assignCollectionLeaders,
  addCollectionUsers,
};
