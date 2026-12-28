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
  const result = await authService.login(
    identifier,
    password,
    selectedRole,
    device || deviceInfo || null,
    { organizationId, organizationCode }
  );

  if (result.mfaRequired) {
    return ApiResponse.send(res, {
      statusCode: httpStatus.OK,
      message: 'MFA verification required',
      data: result,
    });
  }

  return ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Login successful',
    data: {
      token: result.token,
      user: result.user,
      collection: result.collection,
      organization: result.organization,
      organizationFeatures: result.organizationFeatures,
    },
  });
});

const enableEmailMfa = asyncHandler(async (req, res) => {
  const result = await authService.enableEmailMfa(req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Email OTP MFA enabled',
    data: result,
  });
});

const resendMfaOtp = asyncHandler(async (req, res) => {
  const result = await authService.resendMfaOtp(req.body.mfaChallengeToken);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Verification code resent',
    data: result,
  });
});

const sendDisableMfaOtp = asyncHandler(async (req, res) => {
  const result = await authService.sendDisableMfaOtp(req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Disable verification code sent',
    data: result,
  });
});

const enrollMfa = asyncHandler(async (req, res) => {
  const result = await authService.enrollMfa(req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'MFA enrollment initialized',
    data: result,
  });
});

const verifyMfaEnrollment = asyncHandler(async (req, res) => {
  const result = await authService.verifyMfaEnrollment(req.user, req.body.code);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'MFA enabled',
    data: result,
  });
});

const verifyMfaChallenge = asyncHandler(async (req, res) => {
  const { mfaChallengeToken, code, device, deviceInfo } = req.body;
  const result = await authService.verifyMfaChallenge(mfaChallengeToken, code, device || deviceInfo || null);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'MFA login successful',
    data: {
      token: result.token,
      user: result.user,
      collection: result.collection,
      organization: result.organization,
      organizationFeatures: result.organizationFeatures,
    },
  });
});

const disableMfa = asyncHandler(async (req, res) => {
  const result = await authService.disableMfa(req.user, req.body.password, req.body.code);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'MFA disabled',
    data: result,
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
    message: 'If an account matches that email, a 6-digit OTP has been sent.',
    data: result,
  });
});

const verifyResetOtp = asyncHandler(async (req, res) => {
  const result = await authService.verifyPasswordResetOtp(req.body.email, req.body.otp);
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'OTP verified', data: result });
});

const resetPassword = asyncHandler(async (req, res) => {
  const result = await authService.resetPassword({
    email: req.body.email,
    otp: req.body.otp,
    newPassword: req.body.password,
  });
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Password has been reset successfully. Please sign in with your new password.',
    data: result,
  });
});

module.exports = {
  login,
  getMe,
  logout,
  forgotPassword,
  verifyResetOtp,
  resetPassword,
  enrollMfa,
  enableEmailMfa,
  resendMfaOtp,
  sendDisableMfaOtp,
  verifyMfaEnrollment,
  verifyMfaChallenge,
  disableMfa,
};
