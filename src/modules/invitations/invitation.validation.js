const { body, param, query } = require('express-validator');
const { INVITATION_STATUS } = require('./invitation.model');

const invitationIdParam = [
  param('id').isMongoId().withMessage('Invalid invitation ID'),
];

const createInvitationValidation = [
  body('email').trim().isEmail().withMessage('Valid email is required').normalizeEmail(),
  body('fullName').optional().trim().isLength({ max: 120 }),
  body('username').optional().trim().isLength({ min: 3, max: 50 }),
  body('mobileNumber').optional().trim().isLength({ max: 30 }),
  body('organizationId').optional().isMongoId().withMessage('Invalid organizationId'),
  body('intendedRole').optional().isString().trim(),
  body('groupIds').optional().isArray(),
  body('groupIds.*').optional().isMongoId().withMessage('Invalid group ID'),
];

const listInvitationsValidation = [
  query('organizationId').optional().isMongoId().withMessage('Invalid organizationId'),
  query('status').optional().isIn(Object.values(INVITATION_STATUS)),
];

const verifyInvitationValidation = [
  query('token').trim().notEmpty().withMessage('Invitation token is required'),
];

const acceptInvitationValidation = [
  body('token').trim().notEmpty().withMessage('Invitation token is required'),
  body('password')
    .isString()
    .isLength({ min: 8, max: 128 })
    .withMessage('Password must be between 8 and 128 characters'),
  body('username').optional().trim().isLength({ min: 3, max: 80 }),
  body('mobileNumber').optional().trim().isLength({ min: 6, max: 30 }),
  body('clientPlatform').optional().isIn(['android', 'ios', 'web']),
];

module.exports = {
  invitationIdParam,
  createInvitationValidation,
  listInvitationsValidation,
  verifyInvitationValidation,
  acceptInvitationValidation,
};

