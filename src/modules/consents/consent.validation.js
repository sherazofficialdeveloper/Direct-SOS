const { body, param, query } = require('express-validator');

const createAgreementValidation = [
  body('key').isString().trim().isLength({ min: 2, max: 80 }).withMessage('Agreement key is required'),
  body('title').isString().trim().isLength({ min: 3, max: 200 }).withMessage('Agreement title is required'),
  body('content').isString().trim().isLength({ min: 10 }).withMessage('Agreement content must be at least 10 characters'),
  body('organizationId').optional({ nullable: true }).isMongoId().withMessage('Invalid organizationId'),
  body('mandatory').optional().isBoolean().withMessage('mandatory must be boolean'),
  body('effectiveAt').optional().isISO8601().withMessage('effectiveAt must be a valid ISO date'),
];

const acceptConsentValidation = [
  body('agreementId').isMongoId().withMessage('Valid agreementId is required'),
  body('acceptedCheckbox')
    .custom((val) => val === true)
    .withMessage('You must tick the acceptance checkbox to proceed'),
  body('signatureData').custom((val) => {
    if (!val || typeof val !== 'object') {
      throw new Error('Digital signature is required');
    }
    const paths = Array.isArray(val.paths) ? val.paths : [];
    const validPaths = paths.filter((p) => typeof p === 'string' && p.trim().length >= 4);
    if (validPaths.length === 0) {
      throw new Error('Please draw your signature before submitting');
    }
    return true;
  }),
];

const grantExceptionValidation = [
  body('userId').isMongoId().withMessage('Valid userId is required'),
  body('reason').isString().trim().isLength({ min: 3, max: 500 }).withMessage('Exception reason must be 3-500 characters'),
  body('agreementKey').optional().isString().trim().isLength({ min: 2, max: 80 }),
];

const revokeExceptionValidation = [
  param('id').isMongoId().withMessage('Invalid exception id'),
  body('reason').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
];

const manageConsentsQueryValidation = [
  query('organizationId').optional().isMongoId(),
  query('agreementKey').optional().isString().trim().isLength({ min: 2, max: 80 }),
];

const recordIdParamValidation = [
  param('id').isMongoId().withMessage('Invalid consent record id'),
];

const rejectConsentValidation = [
  body('agreementId').isMongoId().withMessage('Valid agreementId is required'),
  body('reason').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
];

const withdrawConsentValidation = [
  body('agreementKey').optional().isString().trim().isLength({ min: 2, max: 80 }),
  body('reason').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
];

module.exports = {
  createAgreementValidation,
  acceptConsentValidation,
  rejectConsentValidation,
  withdrawConsentValidation,
  grantExceptionValidation,
  revokeExceptionValidation,
  manageConsentsQueryValidation,
  recordIdParamValidation,
};

