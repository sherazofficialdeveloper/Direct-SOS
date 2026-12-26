const authService = require('./auth.service');
const consentService = require('../consents/consent.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

/**
 * POST /api/auth/login
 * Body: { identifier, password, role?, device?, organizationId?, organizationCode? }
 */
const login = asyncHandler(async (req, res) => {
  const { identifier, password, role: selectedRole, device, deviceInfo, organizationId, organizationCode } = req.body;
  const { token, user, collection, organization, organizationFeatures } = await authService.login(
    identifier,
    password,
    selectedRole,
    device || deviceInfo || null,
    { organizationId, organizationCode }
  );

  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Login successful',
    data: { token, user, collection, organization, organizationFeatures },
  });
});

/**
 * GET /api/auth/me
 * Requires authentication. Returns the identity `authenticate` middleware
 * attached to req.user, sourced fresh from the database.
 */
const getMe = asyncHandler(async (req, res) => {
  const consentStatus = req.user.role === 'admin'
    ? null
    : await consentService.getUserConsentStatus(req.user._id, req.user.organizationId || null);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Current authenticated user',
    data: {
      user: req.user,
      collection: req.user.collection,
      organization: req.user.organization || null,
      organizationFeatures: req.user.organizationFeatures || { videoCalling: false, locationTracking: true },
      consentStatus,
    },
  });
});

const logout = asyncHandler(async (req, res) => {
  const deviceId = req.body?.deviceId || req.user?.deviceId || null;
  await authService.logout(req.user, deviceId);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Logout successful',
    data: { loggedOut: true },
  });
});

const forgotPassword = asyncHandler(async (req, res) => {
  const result = await authService.requestPasswordReset(req.body.email);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'If an account matches that email, a password reset link has been sent.',
    data: result,
  });
});

const resetPassword = asyncHandler(async (req, res) => {
  const result = await authService.resetPassword(req.body.token, req.body.password);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Password has been reset successfully. Please sign in with your new password.',
    data: result,
  });
});

module.exports = { login, getMe, logout, forgotPassword, resetPassword };
