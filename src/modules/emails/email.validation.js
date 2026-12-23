const { body, param, query } = require('express-validator');
const { EMAIL_CATEGORIES, EMAIL_STATUSES } = require('./emailLog.model');

const logIdParam = [
  param('id').isMongoId().withMessage('Invalid email log ID'),
];

const broadcastIdParam = [
  param('id').isMongoId().withMessage('Invalid broadcast ID'),
];

const listLogsValidation = [
  query('organizationId').optional().isMongoId().withMessage('Invalid organizationId'),
  query('category').optional().isIn(Object.values(EMAIL_CATEGORIES)),
  query('status').optional().isIn(Object.values(EMAIL_STATUSES)),
];

const broadcastPayloadValidation = [
  body('subject').trim().notEmpty().withMessage('Subject is required').isLength({ max: 180 }),
  body('message').trim().notEmpty().withMessage('Message body is required').isLength({ max: 5000 }),
  body('organizationId').optional({ values: 'null' }).isMongoId().withMessage('Invalid organizationId'),
  body('allOrganizations').optional().isBoolean(),
  body('recipientRoles').optional().isArray(),
  body('recipientRoles.*').optional().isIn(['user', 'people leader']),
  body('groupIds').optional().isArray(),
  body('groupIds.*').optional().isMongoId().withMessage('Invalid group ID'),
  body('scheduledFor').optional({ values: 'falsy' }).isISO8601().withMessage('scheduledFor must be a valid ISO date'),
];

module.exports = {
  logIdParam,
  broadcastIdParam,
  listLogsValidation,
  broadcastPayloadValidation,
};

