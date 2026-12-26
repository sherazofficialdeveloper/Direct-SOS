const User = require('../users/user.model');
const Collection = require('../collections/collection.model');
const Organization = require('../organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../organizations/organization.model');
const ApiError = require('../../utils/ApiError');
const { generateToken } = require('../../utils/jwt');
const { USER_STATUS } = require('../../constants/sosConstants');
const { ROLES } = require('../../constants/roles');
const { formatUserRecord } = require('../users/user.service');
const deviceService = require('../devices/device.service');
const auditService = require('../audit/audit.service');
const consentService = require('../consents/consent.service');

/**
 * Authenticates a user by username OR email + password.
 *
 * `selectedRole` is the requested portal, not an authorization claim. The database role is authoritative.
 *
 * Ordering is deliberate for security:
 *   1. Look up the user (by username or email).
 *   2. Verify the password.
 *   3. Check account status.
 *   4. Compare the requested portal with the actual database role.
 *   5. Issue a token with the actual database role.
 *
 * This means a caller without a valid password never learns whether an account
 * exists or whether it's active/inactive — both cases return the same generic
 * "Invalid credentials" error.
 */
async function login(identifier, plainPassword, selectedRole, deviceInfo = null, organizationScope = {}) {
  const normalizedIdentifier = identifier.trim();
  const emailIdentifier = normalizedIdentifier.toLowerCase();

  const user = await User.findOne({
    $or: [{ username: normalizedIdentifier }, { email: emailIdentifier }],
  })
    .select('+passwordHash')
    .populate('organizationId', 'name code status features');

  if (!user) {
    throw ApiError.unauthorized('Invalid credentials');
  }

  const isPasswordValid = await user.comparePassword(plainPassword);
  if (!isPasswordValid) {
    throw ApiError.unauthorized('Invalid credentials');
  }

  if (user.status !== USER_STATUS.ACTIVE) {
    const actorMsg = user.deactivatedByRole
      ? `Your account was deactivated by ${user.deactivatedByRole}. Contact your administrator.`
      : 'This account is inactive. Contact your administrator.';
    throw ApiError.forbidden(actorMsg);
  }

  if (selectedRole) {
    const normalizedRequestedRole = String(selectedRole).trim().toLowerCase() === 'officer'
      ? ROLES.USER
      : String(selectedRole).trim().toLowerCase();
    if (user.role !== normalizedRequestedRole) {
      const actualLabel = user.role === ROLES.ADMIN
        ? 'Admin'
        : user.role === ROLES.PEOPLE_LEADER
          ? 'People Leader'
          : 'User';
      const selectedLabel = normalizedRequestedRole === ROLES.ADMIN
        ? 'Admin'
        : normalizedRequestedRole === ROLES.PEOPLE_LEADER
          ? 'People Leader'
          : 'User';
      throw ApiError.forbidden(
        `Role mismatch for the selected sign-in mode: this account is registered as ${actualLabel}, not ${selectedLabel}. Please switch to the ${actualLabel} tab.`
      );
    }
  }

  let orgDoc = user.organizationId && typeof user.organizationId === 'object' ? user.organizationId : null;
  let userOrgId = orgDoc?._id ? orgDoc._id.toString() : (user.organizationId ? user.organizationId.toString() : null);

  if (user.role === ROLES.ADMIN) {
    const { ensureEnforixOrganization } = require('../organizations/organization.service');
    const enforix = await ensureEnforixOrganization();
    if (enforix && (!userOrgId || userOrgId !== String(enforix._id))) {
      await User.updateOne({ _id: user._id }, { $set: { organizationId: enforix._id } });
      orgDoc = enforix;
      userOrgId = String(enforix._id);
    }
  } else {
    if (orgDoc && orgDoc.status !== ORGANIZATION_STATUS.ACTIVE) {
      throw ApiError.forbidden('This organization is currently inactive.');
    }

    const reqOrgId = organizationScope?.organizationId ? String(organizationScope.organizationId).trim() : null;
    const reqOrgCode = organizationScope?.organizationCode ? String(organizationScope.organizationCode).trim().toUpperCase() : null;

    if (reqOrgId || reqOrgCode) {
      const requestedOrg = reqOrgId
        ? await Organization.findById(reqOrgId).select('status code isReservedAdmin').lean()
        : await Organization.findOne({ code: reqOrgCode }).select('status code isReservedAdmin').lean();

      if (!requestedOrg || requestedOrg.status !== ORGANIZATION_STATUS.ACTIVE || requestedOrg.isReservedAdmin || String(requestedOrg.code || '').toUpperCase() === 'ENFORIX') {
        throw ApiError.forbidden('You are not authorized for the selected organization.');
      }
      if (!userOrgId || String(requestedOrg._id) !== userOrgId) {
        throw ApiError.forbidden('You are not authorized for the selected organization.');
      }
    }
  }

  const device = await deviceService.handleLoginDevice({ user, deviceInfo });

  const token = generateToken({
    sub: user._id.toString(),
    role: user.role, // sourced from the DB record, never from the request
    ...(userOrgId ? { organizationId: userOrgId } : {}),
    ...(device?.deviceId ? { deviceId: device.deviceId } : {}),
  });

  void auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: userOrgId || null,
    action: 'auth.login',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
    metadata: { deviceId: device?.deviceId || null },
  });

  const populatedUser = await User.findById(user._id)
    .populate('organizationId', 'name code status features')
    .populate('collectionId', 'name type emergencyCallNumber organizationId')
    .populate('groupMemberships.collectionId', 'name type emergencyCallNumber organizationId');

  const userObj = formatUserRecord(populatedUser);
  if (userObj && userObj.collectionId && typeof userObj.collectionId === 'object') {
    userObj.collectionId = userObj.collectionId._id ? userObj.collectionId._id.toString() : userObj.collectionId.toString();
  }
  if (userObj && userOrgId) {
    userObj.organizationId = userOrgId;
  }

  const collection = user.collectionId
    ? (typeof user.collectionId === 'object' ? user.collectionId : await Collection.findById(user.collectionId).select('name type emergencyCallNumber organizationId'))
    : null;

  const organizationFeatures = orgDoc
    ? {
        videoCalling: Boolean(orgDoc.features?.videoCalling?.enabled),
        locationTracking: orgDoc.features?.locationTracking?.enabled !== false,
      }
    : { videoCalling: false, locationTracking: true };

  const organization = orgDoc
    ? {
        id: orgDoc._id.toString(),
        name: orgDoc.name,
        code: orgDoc.code,
        status: orgDoc.status,
        features: organizationFeatures,
      }
    : null;

  const consentStatus = user.role === ROLES.ADMIN
    ? null
    : await consentService.getUserConsentStatus(user._id, userOrgId || null);

  return { token, user: userObj, collection, organization, organizationFeatures, consentStatus };
}

async function logout(user, deviceId) {
  await deviceService.recordLogoutDevice({ deviceId, user });
  return { loggedOut: true };
}

module.exports = { login, logout };
