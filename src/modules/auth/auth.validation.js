const { body } = require('express-validator');
const { ALL_ROLES } = require('../../constants/roles');

/**
 * Validates the login payload only. The role is a portal selection and is
 * checked against the database-authoritative role by the auth service.
 */
const loginValidation = [
  body('identifier')
    .trim()
    .notEmpty()
    .withMessage('Username or email is required')
    .isLength({ max: 254 })
    .withMessage('Username or email is too long'),
  body('password')
    .notEmpty()
    .withMessage('Password is required')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters'),
  body('role')
    .optional()
    .customSanitizer((val) => (String(val || '').trim().toLowerCase() === 'officer' ? 'user' : val))
    .isIn(ALL_ROLES)
    .withMessage('Select a valid sign-in mode'),
];

const forgotPasswordValidation = [
  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email address is required')
    .isEmail()
    .withMessage('Enter a valid email address')
    .normalizeEmail(),
];

const verifyResetOtpValidation = [
  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email address is required')
    .isEmail()
    .withMessage('Enter a valid email address')
    .normalizeEmail(),
  body('otp')
    .trim()
    .matches(/^\d{6}$/)
    .withMessage('Enter the 6-digit verification OTP'),
];

const resetPasswordValidation = [
  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email address is required')
    .isEmail()
    .withMessage('Enter a valid email address')
    .normalizeEmail(),
  body('otp')
    .trim()
    .matches(/^\d{6}$/)
    .withMessage('Enter the 6-digit verification OTP'),
  body('password')
    .isString()
    .isLength({ min: 8, max: 128 })
    .withMessage('Password must be between 8 and 128 characters'),
  body('confirmPassword')
    .isString()
    .custom((val, { req }) => val === req.body.password)
    .withMessage('Passwords do not match'),
];

const mfaCodeValidation = [
  body('code')
    .trim()
    .notEmpty()
    .withMessage('Verification code is required')
    .isLength({ min: 6, max: 16 })
    .withMessage('Invalid verification code format'),
];

const mfaChallengeTokenValidation = [
  body('mfaChallengeToken')
    .trim()
    .notEmpty()
    .withMessage('MFA challenge token is required'),
];

const mfaVerifyChallengeValidation = [
  ...mfaChallengeTokenValidation,
  ...mfaCodeValidation,
];

const mfaDisableValidation = [
  body('password')
    .notEmpty()
    .withMessage('Password is required'),
  ...mfaCodeValidation,
];

module.exports = {
  loginValidation,
  forgotPasswordValidation,
  verifyResetOtpValidation,
  resetPasswordValidation,
  mfaCodeValidation,
  mfaChallengeTokenValidation,
  mfaVerifyChallengeValidation,
  mfaDisableValidation,
};
