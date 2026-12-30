const mongoose = require('mongoose');
const Organization = require('../modules/organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../modules/organizations/organization.model');
const { ROLES } = require('../constants/roles');
const ApiError = require('./ApiError');

/**
 * Resolves the authoritative MongoDB organizationId scope for a request.
 *
 * - Platform-wide Super Admin (`ROLES.ADMIN`):
 *   - If `requestedOrgId` is supplied, validates it as an ObjectId and scopes to it.
 *   - If omitted ("All Organizations"), returns `null` (unscoped across all organizations).
 * - Organization-scoped roles (`ROLES.PEOPLE_LEADER`, `ROLES.USER`):
 *   - If `reqUser.organizationId` is set, ALWAYS enforces that organizationId.
 *   - If `requestedOrgId` is also supplied and differs from `reqUser.organizationId`, throws 403.
 *   - If `reqUser.organizationId` is null (legacy unassigned user), rejects any requestedOrgId (`403`)
 *     and returns `undefined` (legacy unassigned mode so unassigned records stay isolated from org-scoped records).
 */
function resolveTenantScope(reqUser, requestedOrgId = null) {
  const requested = requestedOrgId ? String(requestedOrgId).trim() : null;
  if (requested && !mongoose.Types.ObjectId.isValid(requested)) {
    throw ApiError.badRequest('Invalid organization ID');
  }

  if (reqUser?.role === ROLES.ADMIN) {
    return requested || null;
  }

  const userOrgId = reqUser?.organizationId ? String(reqUser.organizationId) : null;
  if (requested && requested !== userOrgId) {
    throw ApiError.forbidden('You do not have permission to access another organization');
  }

  return userOrgId || undefined;
}

/**
 * Builds a MongoDB filter fragment for `organizationId` isolation.
 * - Super Admin with All Organizations (`scope === null`): `{}` (all orgs).
 * - Org-scoped user or Super Admin with selected org (`scope` is ObjectId string): `{ organizationId: scope }`.
 * - Legacy unassigned non-admin user (`scope === undefined`): `{ organizationId: null }` (cannot see org-owned docs).
 */
function buildOrganizationFilter(scope) {
  if (scope === null) return {};
  if (scope === undefined) return { $or: [{ organizationId: null }, { organizationId: { $exists: false } }] };
  return { organizationId: scope };
}

function assertSameOrganization(reqUser, targetOrgId) {
  if (!reqUser || reqUser.role === ROLES.ADMIN) return;
  const userOrg = reqUser.organizationId ? String(reqUser.organizationId) : null;
  const targetOrg = targetOrgId ? String(targetOrgId) : null;
  if (userOrg !== targetOrg) {
    throw ApiError.forbidden('You do not have permission to access another organization');
  }
}

async function getOrganizationFeatures(organizationId) {
  if (!organizationId) {
    return {
      videoCalling: false,
      locationTracking: true,
      sosLiveLocation: true,
      consentManagement: false,
    };
  }
  const org = await Organization.findById(organizationId).select('status features').lean();
  if (!org) {
    throw ApiError.notFound('Organization not found');
  }
  if (org.status !== ORGANIZATION_STATUS.ACTIVE) {
    throw ApiError.forbidden('This organization is currently inactive.');
  }
  return {
    videoCalling: Boolean(org.features?.videoCalling?.enabled),
    locationTracking: org.features?.locationTracking?.enabled !== false,
    sosLiveLocation: org.features?.sosLiveLocation?.enabled !== false,
    consentManagement: Boolean(org.features?.consentManagement?.enabled),
  };
}

async function assertOrganizationFeature(organizationId, featureKey) {
  if (!organizationId) return true;
  const features = await getOrganizationFeatures(organizationId);
  if (!features[featureKey]) {
    const labelMap = {
      videoCalling: 'Video Calling',
      locationTracking: 'Location Tracking',
      sosLiveLocation: 'SOS Live Location',
      consentManagement: 'Consent Management',
    };
    const label = labelMap[featureKey] || 'This feature';
    throw ApiError.forbidden(`${label} is disabled for your organization by an administrator.`);
  }
  return true;
}

module.exports = {
  resolveTenantScope,
  buildOrganizationFilter,
  assertSameOrganization,
  getOrganizationFeatures,
  assertOrganizationFeature,
};

