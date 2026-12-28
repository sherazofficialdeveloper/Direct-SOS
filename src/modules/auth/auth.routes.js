const express = require('express');
const { authLimiter, authIpLimiter } = require('../../middlewares/rateLimiter');
const validateRequest = require('../../middlewares/validateRequest');
const authenticate = require('../../middlewares/authenticate');
const {
  loginValidation,
  forgotPasswordValidation,
  verifyResetOtpValidation,
  resetPasswordValidation,
  mfaCodeValidation,
  mfaChallengeTokenValidation,
  mfaVerifyChallengeValidation,
  mfaDisableValidation,
} = require('./auth.validation');
const authController = require('./auth.controller');

const router = express.Router();

// POST /api/auth/login — username OR email + password. Stricter rate limit
// than the general API to slow down credential-stuffing attempts.
router.post('/login', authIpLimiter, authLimiter, loginValidation, validateRequest, authController.login);
router.post('/forgot-password', authIpLimiter, authLimiter, forgotPasswordValidation, validateRequest, authController.forgotPassword);
router.post('/forgot-password/verify-otp', authIpLimiter, authLimiter, verifyResetOtpValidation, validateRequest, authController.verifyResetOtp);
router.post('/reset-password', authIpLimiter, authLimiter, resetPasswordValidation, validateRequest, authController.resetPassword);
// GET /api/auth/me — returns the authenticated user's identity as read
// fresh from the database by the `authenticate` middleware.
router.get('/me', authenticate, authController.getMe);
router.post('/logout', authenticate, authController.logout);

router.post('/mfa/enroll', authenticate, authController.enrollMfa);
router.post('/mfa/email/enable', authenticate, authController.enableEmailMfa);
router.post('/mfa/resend', authIpLimiter, authLimiter, mfaChallengeTokenValidation, validateRequest, authController.resendMfaOtp);
router.post('/mfa/disable/send-otp', authenticate, authController.sendDisableMfaOtp);
router.post('/mfa/verify-enrollment', authenticate, mfaCodeValidation, validateRequest, authController.verifyMfaEnrollment);
router.post('/mfa/verify', authIpLimiter, authLimiter, mfaVerifyChallengeValidation, validateRequest, authController.verifyMfaChallenge);
router.post('/mfa/disable', authenticate, mfaDisableValidation, validateRequest, authController.disableMfa);

module.exports = router;
