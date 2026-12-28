const { verifyToken } = require('../utils/jwt');
const ApiError = require('../utils/ApiError');
const User = require('../modules/users/user.model');
const Collection = require('../modules/collections/collection.model');
const { USER_STATUS } = require('../constants/sosConstants');
const { ROLES } = require('../constants/roles');
const { ORGANIZATION_STATUS } = require('../modules/organizations/organization.model');
const { formatUserRecord } = require('../modules/users/user.service');
const Device = require('../modules/devices/device.model');

/**
 * Verifies the Bearer token, then loads the user fresh from the database
 * for every request.
 *
 * SECURITY: req.user.role (and .status) always come from the database
 * record looked up here — NOT from the JWT payload's role claim. This
 * means:
 *   - A token can never grant access based on a stale or forged role claim;
 *     the current DB role always wins.
 *   - A user deactivated after their token was issued is rejected
 *     immediately on their next request, not just at their next login.
 *
 * Downstream middleware/controllers must only use req.user for
 * authorization decisions — never req.body.role, req.query.role, or
 * anything else client-supplied.
 */
async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const [scheme, headerToken] = header.split(' ');

    // Media file requests (e.g. the mobile app's <AudioPlayer>/native
    // downloader hitting GET /sos/:id/media/:component/file) cannot always
    // attach an Authorization header — some fallback code paths and native
    // media players can only load a bare URL. Those callers append the JWT
    // as ?token=... instead. Without this fallback, that query token was
    // dead code (see sos.controller.js's getMediaFile, which already tried
    // to read req.query.token but never received a request that reached it,
    // since this middleware rejected header-less requests before the
    // controller ever ran) and every such request was silently rejected
    // with 401 — surfacing on mobile as "Audio is unavailable" even though
    // the exact same file streamed fine on the public emergency-token page
    // (a different, intentionally unauthenticated route).
    const token = (scheme === 'Bearer' && headerToken) ? headerToken : (req.query.token || null);

    if (!token) {
      throw ApiError.unauthorized('Authentication token missing');
    }

    let payload;
    try {
      payload = verifyToken(token);
    } catch (err) {
      throw ApiError.unauthorized('Invalid or expired authentication token');
    }

    if (payload?.purpose === 'mfa_challenge') {
      throw ApiError.unauthorized('MFA verification required');
    }

    const user = await User.findById(payload.sub)
      .populate('organizationId', 'name code status features')
      .populate('collectionId', 'name type emergencyCallNumber organizationId')
      .populate('groupMemberships.collectionId', 'name type emergencyCallNumber organizationId');
    if (!user) {
      throw ApiError.unauthorized('User no longer exists');
    }

    if (typeof payload.tokenVersion === 'number' && typeof user.tokenVersion === 'number' && payload.tokenVersion !== user.tokenVersion) {
      throw ApiError.unauthorized('Session has expired. Please sign in again.');
    }

    if (user.status !== USER_STATUS.ACTIVE) {
      throw ApiError.forbidden('This account is inactive. Contact your administrator.');
    }

    const orgDoc = user.organizationId && typeof user.organizationId === 'object' ? user.organizationId : null;
    if (user.role !== ROLES.ADMIN && orgDoc && orgDoc.status !== ORGANIZATION_STATUS.ACTIVE) {
      throw ApiError.forbidden('This organization is currently inactive.');
    }

    if (payload.deviceId) {
      const device = await Device.findOne({ deviceId: payload.deviceId }).select('status sessionRevokedBefore');
      if (device && device.status === Device.DEVICE_STATUS.BLOCKED) {
        throw ApiError.forbidden('This device has been blocked by an administrator.');
      }
      const issuedAtMs = typeof payload.deviceIssuedAtMs === 'number'
        ? payload.deviceIssuedAtMs
        : (typeof payload.iat === 'number' ? payload.iat * 1000 : null);
      if (
        device &&
        device.sessionRevokedBefore &&
        issuedAtMs !== null &&
        issuedAtMs < device.sessionRevokedBefore.getTime()
      ) {
        throw ApiError.unauthorized('Session for this device has been revoked. Please sign in again.');
      }
      if (device) {
        void Device.updateOne({ _id: device._id }, { $set: { lastActivityAt: new Date() } }).catch(() => {});
      }
    }

    const collection = user.collectionId
      ? (typeof user.collectionId === 'object' ? user.collectionId : await Collection.findById(user.collectionId).select('name type emergencyCallNumber'))
      : null;

    const formatted = formatUserRecord(user);

    const resolvedOrgId = orgDoc?._id
      ? orgDoc._id.toString()
      : (user.organizationId ? user.organizationId.toString() : null);

    req.user = {
      ...formatted,
      id: user._id.toString(),
      _id: user._id.toString(),
      ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
      organizationId: resolvedOrgId,
      organization: orgDoc
        ? {
            id: orgDoc._id.toString(),
            name: orgDoc.name,
            code: orgDoc.code,
            status: orgDoc.status,
            features: {
              videoCalling: Boolean(orgDoc.features?.videoCalling?.enabled),
              locationTracking: orgDoc.features?.locationTracking?.enabled !== false,
            },
          }
        : null,
      organizationFeatures: orgDoc
        ? {
            videoCalling: Boolean(orgDoc.features?.videoCalling?.enabled),
            locationTracking: orgDoc.features?.locationTracking?.enabled !== false,
          }
        : { videoCalling: false, locationTracking: true },
      collectionId: user.collectionId?._id ? user.collectionId._id.toString() : (user.collectionId ? user.collectionId.toString() : null),
      collection,
    };

    next();
  } catch (err) {
    next(err);
  }
}

module.exports = authenticate;
