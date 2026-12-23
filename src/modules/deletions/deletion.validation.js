const { body, param, query } = require('express-validator');
const { DELETION_RECORD_TYPES, DELETION_STATUS } = require('./deletionRequest.model');

const deletionIdParamValidation = [
  param('id').isMongoId().withMessage('Invalid deletion request id'),
];

const createDeletionRequestValidation = [
  body('recordType')
    .isIn(Object.values(DELETION_RECORD_TYPES))
    .withMessage(`recordType must be one of: ${Object.values(DELETION_RECORD_TYPES).join(', ')}`),
  body('recordId')
    .isMongoId()
    .withMessage('recordId must be a valid Mongo ID'),
  body('reason')
    .optional({ nullable: true })
    .isString()
    .trim()
    .isLength({ max: 1000 })
    .withMessage('reason must be at most 1000 characters'),
];

const listDeletionRequestsValidation = [
  query('status')
    .optional()
    .isIn(['all', ...Object.values(DELETION_STATUS)])
    .withMessage('Invalid deletion status filter'),
  query('recordType')
    .optional()
    .isIn(['all', ...Object.values(DELETION_RECORD_TYPES)])
    .withMessage('Invalid recordType filter'),
  query('organizationId')
    .optional()
    .isMongoId()
    .withMessage('Invalid organizationId filter'),
  query('search').optional().isString().trim().isLength({ max: 120 }),
  query('page').optional().isInt({ min: 1 }),
  query('limit').optional().isInt({ min: 1, max: 200 }),
];

const reviewDeletionValidation = [
  body('note')
    .optional({ nullable: true })
    .isString()
    .trim()
    .isLength({ max: 1000 })
    .withMessage('note must be at most 1000 characters'),
];

module.exports = {
  deletionIdParamValidation,
  createDeletionRequestValidation,
  listDeletionRequestsValidation,
  reviewDeletionValidation,
};

