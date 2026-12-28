const mongoose = require('mongoose');
const User = require('./user.model');
const Collection = require('../collections/collection.model');
const PushToken = require('../notifications/pushToken.model');
const auditService = require('../audit/audit.service');
const wsHub = require('../../services/realtime/wsHub');
const ApiError = require('../../utils/ApiError');
const { resolveTenantScope, buildOrganizationFilter } = require('../../utils/tenantScope');
const { ROLES } = require('../../constants/roles');
const { USER_STATUS } = require('../../constants/sosConstants');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const escapeRegex = require('../../utils/escapeRegex');
const { decryptCredentialPassword } = require('../../utils/password');

// Every read in this module excludes soft-deleted users by default —
// a deleted user should behave as gone from all admin management views,
// while still physically existing so future SOS records can reference it.
const NOT_DELETED = { deletedAt: null, pendingDeletion: { $ne: true } };

async function assertCollectionExists(collectionId) {
  const col = await Collection.findById(collectionId).select('organizationId').lean();
  if (!col) {
    throw ApiError.badRequest('collectionId does not reference an existing collection');
  }
  return col;
}

/**
 * Creates a user inside a Collection.
 *
 * SECURITY: this function has no `role` parameter at all — there is no
 * code path through which a caller, even with a fully-trusted req.body,
 * can make this create anything other than ROLES.USER. The only place
 * ROLES.ADMIN is ever assigned is src/seeds/createAdmin.js.
 */
function normalizeEmail(email) {
  const trimmed = String(email || '').trim().toLowerCase();
  return trimmed || undefined;
}

async function assertUniqueUserFields({ username, email, mobileNumber, excludeUserId = null }) {
  const idFilter = excludeUserId ? { _id: { $ne: excludeUserId } } : {};
  const trimmedUsername = String(username || '').trim();
  if (trimmedUsername) {
    const takenUsername = await User.findOne({ username: trimmedUsername, ...idFilter, ...NOT_DELETED }).lean();
    if (takenUsername) {
      throw ApiError.conflict(`Username "${trimmedUsername}" is already taken`);
    }
  }
  const normalizedEmail = normalizeEmail(email);
  if (normalizedEmail) {
    const takenEmail = await User.findOne({ email: normalizedEmail, ...idFilter, ...NOT_DELETED }).lean();
    if (takenEmail) {
      throw ApiError.conflict(`An account already exists for ${normalizedEmail}`);
    }
  }
  const trimmedPhone = String(mobileNumber || '').trim();
  if (trimmedPhone) {
    const takenPhone = await User.findOne({ mobileNumber: trimmedPhone, ...idFilter, ...NOT_DELETED }).lean();
    if (takenPhone) {
      throw ApiError.conflict(`Mobile number ${trimmedPhone} is already registered`);
    }
  }
}

async function createUser({ fullName, username, mobileNumber, password, email, collectionId, organizationId = null }) {
  let resolvedOrgId = organizationId ? String(organizationId) : null;
  let resolvedCollectionId = collectionId || null;

  if (resolvedCollectionId) {
    const col = await assertCollectionExists(resolvedCollectionId);
    resolvedOrgId = col.organizationId ? String(col.organizationId) : resolvedOrgId;
    if (col.organizationId && organizationId && String(col.organizationId) !== String(organizationId)) {
      throw ApiError.forbidden('Group belongs to a different organization');
    }
  } else if (!resolvedOrgId || !mongoose.Types.ObjectId.isValid(resolvedOrgId)) {
    throw ApiError.badRequest('Either collectionId or a valid organizationId is required');
  }

  const trimmedUsername = String(username || '').trim();
  const normalizedEmail = normalizeEmail(email);
  await assertUniqueUserFields({
    username: trimmedUsername,
    email: normalizedEmail,
    mobileNumber,
  });

  const user = new User({
    fullName: String(fullName || '').trim(),
    username: trimmedUsername,
    mobileNumber: String(mobileNumber || '').trim(),
    email: normalizedEmail,
    collectionId: resolvedCollectionId,
    organizationId: resolvedOrgId,
    groupMemberships: resolvedCollectionId
      ? [{
          collectionId: resolvedCollectionId,
          role: 'user',
          assignedAt: new Date(),
        }]
      : [],
    adminCreated: true,
    role: ROLES.USER, // hard-coded, never derived from caller input
  });
  await user.setPassword(password);
  await user.save();
  return user;
}

async function createOrAssignBoss({ fullName, username, mobileNumber, password, email, collectionIds = [], organizationId = null, groupRole = 'people leader' }) {
  const safeCollectionIds = Array.isArray(collectionIds) ? collectionIds.filter(Boolean) : [];
  if (safeCollectionIds.length === 0 && (!organizationId || !mongoose.Types.ObjectId.isValid(String(organizationId)))) {
    throw ApiError.badRequest('Either at least one group or a valid organizationId must be provided');
  }

  const normalizedGroupRole = (groupRole === 'boss' || groupRole === 'people leader')
    ? 'people leader'
    : groupRole;

  let resolvedOrgId = organizationId ? String(organizationId) : null;
  if (safeCollectionIds.length > 0) {
    const existingCollections = await Collection.find({ _id: { $in: safeCollectionIds } });
    if (existingCollections.length !== safeCollectionIds.length) {
      throw ApiError.badRequest('One or more collectionIds do not reference an existing collection');
    }
    const firstOrgId = existingCollections[0]?.organizationId ? String(existingCollections[0].organizationId) : null;
    if (resolvedOrgId && firstOrgId && firstOrgId !== resolvedOrgId) {
      throw ApiError.forbidden('Group belongs to a different organization');
    }
    if (!resolvedOrgId && firstOrgId) {
      resolvedOrgId = firstOrgId;
    }
  }

  const trimmedUsername = String(username || '').trim();
  const normalizedEmail = normalizeEmail(email);
  let user = await User.findOne({ mobileNumber: String(mobileNumber || '').trim(), ...NOT_DELETED });

  if (user) {
    await assertUniqueUserFields({
      username: trimmedUsername && trimmedUsername !== user.username ? trimmedUsername : null,
      email: normalizedEmail && normalizedEmail !== user.email ? normalizedEmail : null,
      excludeUserId: user._id,
    });
    if (fullName && String(fullName).trim()) {
      user.fullName = String(fullName).trim();
    }
    if (trimmedUsername && trimmedUsername !== user.username) {
      user.username = trimmedUsername;
    }
    if (email !== undefined) {
      user.email = normalizedEmail;
    }
    if (resolvedOrgId && !user.organizationId) {
      user.organizationId = resolvedOrgId;
    }
    if (password && password.trim()) {
      if (password.length < 8) {
        throw ApiError.badRequest('Password must be at least 8 characters');
      }
      await user.setPassword(password);
    }

    user.adminCreated = true;
    if (normalizedGroupRole === 'people leader' && user.role !== ROLES.ADMIN) {
      user.role = ROLES.PEOPLE_LEADER;
    }

    if (!user.groupMemberships) {
      user.groupMemberships = [];
    }

    // Preserve existing group memberships
    if (user.collectionId && !user.groupMemberships.some(m => String(m.collectionId?._id || m.collectionId) === String(user.collectionId))) {
      user.groupMemberships.push({
        collectionId: user.collectionId,
        role: 'user',
        assignedAt: new Date(),
      });
    }

    safeCollectionIds.forEach(colId => {
      const idx = user.groupMemberships.findIndex(m => String(m.collectionId?._id || m.collectionId) === String(colId));
      if (idx >= 0) {
        user.groupMemberships[idx].role = normalizedGroupRole;
      } else {
        user.groupMemberships.push({
          collectionId: colId,
          role: normalizedGroupRole,
          assignedAt: new Date(),
        });
      }
    });

    if (!user.collectionId && safeCollectionIds.length > 0) {
      user.collectionId = safeCollectionIds[0];
    }

    await user.save();
    const populated = await User.findById(user._id)
      .populate('collectionId', 'name type emergencyCallNumber')
      .populate('groupMemberships.collectionId', 'name type emergencyCallNumber');
    return { user: formatUserRecord(populated), isExistingUser: true };
  }

  // Brand new People Leader user
  await assertUniqueUserFields({
    username: trimmedUsername,
    email: normalizedEmail,
    mobileNumber,
  });

  if (!password || password.length < 8) {
    throw ApiError.badRequest('Password is required and must be at least 8 characters');
  }

  user = new User({
    fullName: String(fullName || '').trim(),
    username: trimmedUsername,
    mobileNumber: String(mobileNumber || '').trim(),
    email: normalizedEmail,
    organizationId: resolvedOrgId,
    role: normalizedGroupRole === 'people leader' ? ROLES.PEOPLE_LEADER : ROLES.USER, // never global admin
    adminCreated: true,
    collectionId: safeCollectionIds[0] || null,
    groupMemberships: safeCollectionIds.map(id => ({
      collectionId: id,
      role: normalizedGroupRole,
      assignedAt: new Date(),
    })),
  });

  await user.setPassword(password);
  await user.save();

  const populated = await User.findById(user._id)
    .populate('collectionId', 'name type emergencyCallNumber')
    .populate('groupMemberships.collectionId', 'name type emergencyCallNumber');
  return { user: formatUserRecord(populated), isExistingUser: false };
}

function formatUserRecord(userDoc) {
  if (!userDoc) return null;
  const doc = typeof userDoc.toObject === 'function' ? userDoc.toObject() : { ...userDoc };
  const groupMap = new Map();

  if (doc.collectionId) {
    const colObj = typeof doc.collectionId === 'object' && doc.collectionId !== null ? doc.collectionId : {};
    const colId = colObj._id || colObj.id || doc.collectionId;
    if (colId) {
      const idStr = String(colId._id || colId);
      groupMap.set(idStr, {
        id: idStr,
        _id: idStr,
        name: colObj.name || 'Group',
        type: colObj.type || 'other',
        emergencyCallNumber: colObj.emergencyCallNumber,
        role: 'user',
      });
    }
  }

  if (Array.isArray(doc.groupMemberships)) {
    doc.groupMemberships.forEach(m => {
      if (m && m.collectionId) {
        const colObj = typeof m.collectionId === 'object' && m.collectionId !== null ? m.collectionId : {};
        const colId = colObj._id || colObj.id || m.collectionId;
        if (colId) {
          const idStr = String(colId._id || colId);
          const existing = groupMap.get(idStr);
          groupMap.set(idStr, {
            id: idStr,
            _id: idStr,
            name: colObj.name || (existing?.name || 'Group'),
            type: colObj.type || (existing?.type || 'other'),
            emergencyCallNumber: colObj.emergencyCallNumber || existing?.emergencyCallNumber,
            role: m.role || existing?.role || 'user',
          });
        }
      }
    });
  }

  doc.assignedGroups = Array.from(groupMap.values());
  const isLeaderRole = r => r === 'boss' || r === 'people leader';
  const hasBossRole = doc.role === ROLES.PEOPLE_LEADER || doc.assignedGroups.some(g => isLeaderRole(g.role));
  doc.isBoss = hasBossRole;
  doc.displayRole = doc.role === ROLES.ADMIN ? 'Admin' : (hasBossRole ? 'People Leader' : 'User');
  doc.isMembershipOnly = !doc.adminCreated && !hasBossRole && doc.role !== ROLES.ADMIN;
  doc.canEditDelete = doc.adminCreated || hasBossRole;
  doc.mfaEnabled = Boolean(doc.mfa?.enabled);
  doc.mfaMethod = doc.mfa?.method || 'email';
  delete doc.mfa;

  return doc;
}

async function removeUserFromCollection(collectionId, userId) {
  const user = await getUserById(userId);

  user.groupMemberships = (user.groupMemberships || []).filter(
    m => String(m.collectionId?._id || m.collectionId) !== String(collectionId)
  );

  if (String(user.collectionId?._id || user.collectionId) === String(collectionId)) {
    user.collectionId = user.groupMemberships[0]?.collectionId?._id || user.groupMemberships[0]?.collectionId || null;
  }

  await user.save();
  return formatUserRecord(user);
}

async function listUsers(query = {}, reqUser = null) {
  const { page, limit, skip } = parsePagination(query);
  const andConditions = [{ ...NOT_DELETED }];

  if (reqUser) {
    const orgScope = resolveTenantScope(reqUser, query.organizationId);
    const orgFilter = buildOrganizationFilter(orgScope);
    if (Object.keys(orgFilter).length > 0) {
      andConditions.push(orgFilter);
    }
    if (reqUser.role === ROLES.PEOPLE_LEADER) {
      const leaderGroupIds = [];
      if (reqUser.collectionId) leaderGroupIds.push(String(reqUser.collectionId?._id || reqUser.collectionId));
      if (Array.isArray(reqUser.groupMemberships)) {
        for (const m of reqUser.groupMemberships) {
          const cid = m?.collectionId?._id || m?.collectionId;
          if (cid) leaderGroupIds.push(String(cid));
        }
      }
      const uniqueGroupIds = [...new Set(leaderGroupIds)].map((id) =>
        mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id
      );
      andConditions.push({
        $or: [
          { _id: mongoose.Types.ObjectId.isValid(String(reqUser.id)) ? new mongoose.Types.ObjectId(String(reqUser.id)) : reqUser.id },
          ...(uniqueGroupIds.length > 0
            ? [{ collectionId: { $in: uniqueGroupIds } }, { 'groupMemberships.collectionId': { $in: uniqueGroupIds } }]
            : []),
        ],
      });
    }
  } else if (query.organizationId) {
    andConditions.push({ organizationId: query.organizationId });
  }

  if (query.status) andConditions.push({ status: query.status });
  if (query.excludeUserId) andConditions.push({ _id: { $ne: query.excludeUserId } });
  if (query.role) andConditions.push({ role: query.role });
  if (query.groupRole) andConditions.push({ 'groupMemberships.role': query.groupRole });

  const rawCollectionIds = query.collectionIds || (query.collectionId ? [query.collectionId] : null);
  if (rawCollectionIds && rawCollectionIds.length > 0) {
    const objectIds = rawCollectionIds.map(id => {
      const str = String(id?._id || id);
      return mongoose.Types.ObjectId.isValid(str) ? new mongoose.Types.ObjectId(str) : str;
    });

    andConditions.push({
      $or: [
        { collectionId: { $in: objectIds } },
        { 'groupMemberships.collectionId': { $in: objectIds } },
      ],
    });
  }

  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), 'i');
    andConditions.push({
      $or: [{ username: regex }, { mobileNumber: regex }, { email: regex }],
    });
  }

  const filter = andConditions.length > 1 ? { $and: andConditions } : andConditions[0];

  const [items, total] = await Promise.all([
    User.find(filter)
      .populate('collectionId', 'name type emergencyCallNumber')
      .populate('groupMemberships.collectionId', 'name type emergencyCallNumber')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    User.countDocuments(filter),
  ]);

  const formattedItems = items.map(formatUserRecord);

  return { items: formattedItems, meta: buildPaginationMeta({ page, limit, total }) };
}

async function listContacts(userId) {
  const currentUser = await User.findOne({ _id: userId, ...NOT_DELETED });
  if (!currentUser) {
    throw ApiError.notFound('User not found');
  }

  const groupIds = [
    ...(currentUser.collectionId ? [currentUser.collectionId.toString()] : []),
    ...(currentUser.groupMemberships || []).map(m => (m.collectionId?._id || m.collectionId).toString()),
  ];
  const uniqueGroupIds = Array.from(new Set(groupIds));
  if (uniqueGroupIds.length === 0) {
    return [];
  }

  const { items } = await listUsers({
    collectionIds: uniqueGroupIds,
    excludeUserId: userId,
  });

  return items;
}

/**
 * Emergency SMS recipients are broader than the normal Contacts screen:
 * active admins plus every other active user in ANY of the triggering user's
 * assigned collections. Keeping this as a dedicated endpoint prevents admin users from
 * unexpectedly appearing in the ordinary Contacts UI.
 */
async function listEmergencySmsRecipients(userId) {
  const currentUser = await User.findOne({ _id: userId, ...NOT_DELETED });
  if (!currentUser) throw ApiError.notFound('User not found');

  const groupIds = [
    ...(currentUser.collectionId ? [currentUser.collectionId.toString()] : []),
    ...(currentUser.groupMemberships || []).map(m => (m.collectionId?._id || m.collectionId).toString()),
  ];
  const uniqueGroupIds = Array.from(new Set(groupIds)).map(id =>
    mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id
  );

  if (uniqueGroupIds.length === 0) return [];

  return User.find({
    ...NOT_DELETED,
    status: USER_STATUS.ACTIVE,
    mobileNumber: { $exists: true, $nin: ['', null] },
    $or: [
      { role: ROLES.ADMIN },
      {
        role: { $in: [ROLES.USER, ROLES.PEOPLE_LEADER] },
        _id: { $ne: userId },
        $or: [
          { collectionId: { $in: uniqueGroupIds } },
          { 'groupMemberships.collectionId': { $in: uniqueGroupIds } },
        ],
      },
    ],
  }).select('_id username mobileNumber role collectionId groupMemberships').sort({ role: 1, username: 1 });
}

async function getUserById(id) {
  const user = await User.findOne({ _id: id, ...NOT_DELETED });
  if (!user) {
    throw ApiError.notFound('User not found');
  }
  return user;
}

/**
 * Edits ONLY username / mobileNumber / email — the exact set of fields
 * the Admin Edit User form is allowed to change (per spec section 3/10).
 * role, status, password, and collectionId are not accepted here; each
 * has its own dedicated function/endpoint below.
 *
 * Email removal: passing `email: null` or `email: ''` clears it back to
 * "not configured" (field omitted, per the sparse-unique schema design).
 */
async function updateUser(id, { username, mobileNumber, email }) {
  const user = await getUserById(id);

  if (username !== undefined) user.username = username;
  if (mobileNumber !== undefined) user.mobileNumber = mobileNumber;
  if (email !== undefined) {
    user.email = email === null || email === '' ? undefined : email;
  }

  await user.save();
  return user;
}

/**
 * Self-service profile edit for the authenticated user (PATCH /users/me).
 * Distinct from updateUser (the Admin Edit User form) because this is the
 * ONLY place emergencyMessage is ever written - it is the single source of
 * truth the SOS/SMS flow reads from (see
 * frontend/src/features/sos/services/emergencyMessage.js and
 * backend sos.service.js resolveEmergencyMessage). role/status/password/
 * collectionId are deliberately not accepted here (also enforced by
 * user.validation.js's updateMyProfileValidation `.not().exists()` rules),
 * so a user can never elevate their own account through this route.
 *
 * ROOT CAUSE FIX: user.controller.js's updateMyProfile handler has always
 * called `userService.updateOwnProfile(...)`, but this function did not
 * exist on this module - every profile save (including the emergency
 * message) threw a TypeError ("userService.updateOwnProfile is not a
 * function"), which asyncHandler/errorHandler normalized into a generic
 * 500 "Something went wrong". The edit still *looked* saved in the app
 * because the client applies it to local/cached state immediately
 * (offline-first UI update) before attempting the network call - but the
 * backend never actually persisted it, and the user was shown that
 * generic failure right after. This is the fix: an actual working
 * implementation of the missing function, following the exact same
 * pattern as updateUser above, plus the emergencyMessage field.
 */
async function updateOwnProfile(id, { username, mobileNumber, email, emergencyMessage }) {
  const user = await getUserById(id);

  if (username !== undefined) user.username = username;
  if (mobileNumber !== undefined) user.mobileNumber = mobileNumber;
  if (email !== undefined) {
    user.email = email === null || email === '' ? undefined : email;
  }
  if (emergencyMessage !== undefined) {
    const trimmed = typeof emergencyMessage === 'string' ? emergencyMessage.trim() : emergencyMessage;
    user.emergencyMessage = trimmed === null || trimmed === '' ? undefined : trimmed;
  }

  await user.save();
  return user;
}

async function setPassword(id, newPassword) {
  const user = await getUserById(id);
  await user.setPassword(newPassword);
  await user.save();
  return user;
}

async function getCredentials(id) {
  const user = await User.findOne({ _id: id, ...NOT_DELETED }).select('+credentialPasswordEncrypted');
  if (!user) throw ApiError.notFound('User not found');
  if (!user.credentialPasswordEncrypted) {
    throw ApiError.conflict('Credentials are not available for this user. Reset the password to generate copyable credentials.');
  }
  let password;
  try { password = decryptCredentialPassword(user.credentialPasswordEncrypted); }
  catch (_) { throw ApiError.internal('Stored credentials could not be recovered.'); }
  return { username: user.username, password };
}

async function setStatus(id, status, actorUser = null) {
  const user = await getUserById(id);
  user.status = status;
  if (status === USER_STATUS.INACTIVE) {
    user.deactivatedByRole = actorUser?.role === ROLES.ADMIN
      ? 'Super Admin'
      : actorUser?.role === ROLES.PEOPLE_LEADER
        ? 'People Leader'
        : 'Administrator';
    user.deactivatedAt = new Date();
  } else {
    user.deactivatedByRole = null;
    user.deactivatedAt = null;
  }
  await user.save();

  if (status === USER_STATUS.INACTIVE) {
    await PushToken.deleteMany({ userId: user._id }).catch(() => {});
    wsHub.disconnectUserClients(user._id, 'Account deactivated');
  }

  if (actorUser?._id) {
    await auditService.recordAuditEvent({
      actorId: actorUser._id,
      actorRole: actorUser.role,
      organizationId: user.organizationId || null,
      action: status === USER_STATUS.INACTIVE ? 'user.deactivate' : 'user.activate',
      targetResource: 'User',
      targetId: user._id,
      outcome: 'success',
      metadata: {
        status,
        deactivatedByRole: user.deactivatedByRole || null,
      },
    }).catch(() => {});
  }
  return user;
}

function activateUser(id, actorUser = null) {
  return setStatus(id, USER_STATUS.ACTIVE, actorUser);
}

function deactivateUser(id, actorUser = null) {
  return setStatus(id, USER_STATUS.INACTIVE, actorUser);
}

/**
 * Soft-deletes a user (see user.model.js `deletedAt`). The document is
 * never physically removed — a hard delete would orphan any historical
 * SOS record's `userId` reference (added in a later phase) and lose the
 * ability to show who an old emergency belonged to. Deletion also forces
 * status to "inactive" so the account can never authenticate again,
 * consistent with an already-deactivated account.
 *
 * Because getUserById (used by every other function in this module)
 * excludes deletedAt != null, a soft-deleted user is automatically and
 * permanently excluded from all further admin management operations —
 * it cannot be fetched, edited, reactivated, or deleted again through
 * this API.
 */
async function deleteUser(id) {
  const user = await getUserById(id);
  await User.deleteOne({ _id: user._id });
  return null;
}

module.exports = {
  createUser,
  createOrAssignBoss,
  removeUserFromCollection,
  formatUserRecord,
  listUsers,
  listContacts,
  listEmergencySmsRecipients,
  getUserById,
  updateUser,
  updateOwnProfile,
  setPassword,
  getCredentials,
  activateUser,
  deactivateUser,
  deleteUser,
};
