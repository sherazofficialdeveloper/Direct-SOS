const { body, param, query } = require('express-validator');

const callIdParam = [
  param('id').isMongoId().withMessage('Invalid video call ID'),
];

const groupIdParam = [
  param('groupId').isMongoId().withMessage('Invalid group ID'),
];

const initiateValidation = [
  body('sosId').isMongoId().withMessage('Valid sosId is required'),
];

const acceptValidation = [
  ...callIdParam,
  body('attemptIndex').optional().isInt({ min: 0 }).withMessage('attemptIndex must be a non-negative integer'),
];

const rejectValidation = [
  ...callIdParam,
  body('reason').optional().isString().isLength({ max: 200 }),
  body('attemptIndex').optional().isInt({ min: 0 }),
];

const endValidation = [
  ...callIdParam,
  body('reason').optional().isString().isLength({ max: 200 }),
];

const simFallbackValidation = [
  ...callIdParam,
  body('confirmed').isBoolean().withMessage('confirmed boolean is required'),
];

const updateGroupSettingsValidation = [
  ...groupIdParam,
  body('allowAllUsers').optional().isBoolean().withMessage('allowAllUsers must be boolean'),
  body('approvedUserIds').optional().isArray().withMessage('approvedUserIds must be an array'),
  body('approvedUserIds.*').optional().isMongoId().withMessage('Invalid user ID in approvedUserIds'),
  body('forwardingRecipients').optional().isArray().withMessage('forwardingRecipients must be an array'),
  body('forwardingRecipients.*.userId').optional().isMongoId().withMessage('Invalid recipient userId'),
  body('forwardingRecipients.*.priority').optional().isInt({ min: 1 }).withMessage('priority must be >= 1'),
];

const updateIndividualPermissionsValidation = [
  ...groupIdParam,
  body('userIds').isArray({ min: 1 }).withMessage('userIds must be a non-empty array'),
  body('userIds.*').isMongoId().withMessage('Invalid user ID'),
  body('enabled').isBoolean().withMessage('enabled boolean is required'),
];

const updateUserPreferenceValidation = [
  body('enabled').optional().isBoolean().withMessage('enabled must be a boolean'),
  body('recipientIds').optional().isArray().withMessage('recipientIds must be an array'),
  body('recipientIds.*').optional().isMongoId().withMessage('Invalid recipient ID'),
];

const listHistoryValidation = [
  query('organizationId').optional().isMongoId().withMessage('Invalid organizationId'),
  query('groupId').optional().isMongoId().withMessage('Invalid groupId'),
];

module.exports = {
  callIdParam,
  groupIdParam,
  initiateValidation,
  acceptValidation,
  rejectValidation,
  endValidation,
  simFallbackValidation,
  updateGroupSettingsValidation,
  updateIndividualPermissionsValidation,
  updateUserPreferenceValidation,
  listHistoryValidation,
};

