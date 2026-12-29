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
  if (enabled && !['overnight', 'weekend', 'before8'].includes(type)) {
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
    type: ['overnight', 'weekend', 'before8'].includes(type) ? type : null,
    reminderTime,
    intervalMinutes: enabled ? intervalMinutes : (Number.isSafeInteger(intervalMinutes) && intervalMinutes > 0 ? intervalMinutes : null),
    workingHours: {start, end},
    memberIds,
    leaderIds,
    memberSchedules,
  };
}

async function createCollection({ type, name, emergencyCallNumber, organizationId = null, welfareSchedule }) {
  const resolvedName = resolveName(type, name);
  const normalizedWelfareSchedule = await normalizeWelfareSchedule(welfareSchedule, organizationId);
  const collection = await Collection.create({
    type,
    name: resolvedName,
    emergencyCallNumber,
    organizationId: organizationId || null,
    isWelfareCheckGroup: normalizedWelfareSchedule.enabled,
    welfareSchedule: normalizedWelfareSchedule,
  });
  return collection;
}

async function listCollections(query = {}, reqUser = null) {
  const { page, limit, skip } = parsePagination(query);
  const filter = reqUser
    ? { ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)), pendingDeletion: { $ne: true } }
    : { pendingDeletion: { $ne: true } };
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
  if (!collection) {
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

async function deleteCollection(id) {
  const collection = await getCollectionById(id);

  // Removing/deleting a group must NOT delete user accounts.
  // Pull this group membership from all users and re-assign primary collectionId
  // to their next assigned group or null if none remain.
  await User.updateMany(
    { 'groupMemberships.collectionId': collection._id },
    { $pull: { groupMemberships: { collectionId: collection._id } } }
  );

  const affectedUsers = await User.find({ collectionId: collection._id });
  for (const user of affectedUsers) {
    user.collectionId = user.groupMemberships && user.groupMemberships.length > 0
      ? user.groupMemberships[0].collectionId
      : null;
    await user.save();
  }

  await Collection.deleteOne({ _id: collection._id });
  return null;
}

async function removeCollectionUser(collectionId, userId) {
  await getCollectionById(collectionId);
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

module.exports = { createCollection, listCollections, getCollectionById, getMyCollections, updateCollection, deleteCollection, removeCollectionUser };
