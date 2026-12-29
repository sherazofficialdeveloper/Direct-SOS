const { body, param } = require('express-validator');
const { ORGANIZATION_STATUS } = require('./organization.model');

function isValidIanaTimeZone(value) {
  if (!value) return true;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: String(value).trim() });
    return true;
  } catch {
    return false;
  }
}

const orgIdParamValidation = [
  param('id').isMongoId().withMessage('Invalid organization ID'),
];

const createOrganizationValidation = [
  body('name').trim().notEmpty().withMessage('Organization name is required').isLength({ max: 140 }),
  body('code')
    .trim()
    .notEmpty()
    .withMessage('Organization code is required')
    .isLength({ min: 2, max: 40 })
    .matches(/^[a-zA-Z0-9_-]+$/)
    .withMessage('Organization code must contain only letters, numbers, hyphens, or underscores'),
  body('status').optional().isIn(Object.values(ORGANIZATION_STATUS)),
  body('contactEmail').optional({ values: 'falsy' }).isEmail().withMessage('Invalid contact email'),
  body('contactPhone').optional().isString().isLength({ max: 40 }),
  body('address').optional().isString().isLength({ max: 300 }),
  body('timezone').optional({ values: 'falsy' }).custom(isValidIanaTimeZone).withMessage('Invalid IANA timezone'),
  body('features.videoCalling.enabled').optional().isBoolean(),
  body('features.locationTracking.enabled').optional().isBoolean(),
  body('features.consentManagement.enabled').optional().isBoolean(),
];

const updateOrganizationValidation = [
  ...orgIdParamValidation,
  body('name').optional().trim().notEmpty().isLength({ max: 140 }),
  body('code')
    .optional()
    .trim()
    .isLength({ min: 2, max: 40 })
    .matches(/^[a-zA-Z0-9_-]+$/)
    .withMessage('Organization code must contain only letters, numbers, hyphens, or underscores'),
  body('status').optional().isIn(Object.values(ORGANIZATION_STATUS)),
  body('contactEmail').optional({ values: 'falsy' }).isEmail().withMessage('Invalid contact email'),
  body('contactPhone').optional().isString().isLength({ max: 40 }),
  body('address').optional().isString().isLength({ max: 300 }),
  body('timezone').optional({ values: 'falsy' }).custom(isValidIanaTimeZone).withMessage('Invalid IANA timezone'),
];

const updateOrganizationStatusValidation = [
  ...orgIdParamValidation,
  body('status').isIn(Object.values(ORGANIZATION_STATUS)).withMessage('Status must be active or inactive'),
];

const updateOrganizationFeaturesValidation = [
  ...orgIdParamValidation,
  body('videoCalling').optional().isBoolean(),
  body('locationTracking').optional().isBoolean(),
  body('consentManagement').optional().isBoolean(),
  body('features.videoCalling.enabled').optional().isBoolean(),
  body('features.locationTracking.enabled').optional().isBoolean(),
  body('features.consentManagement.enabled').optional().isBoolean(),
];

const bulkUpdateOrganizationFeaturesValidation = [
  body('allOrganizations').optional().isBoolean(),
  body('organizationId').optional({ values: 'falsy' }).isMongoId().withMessage('Invalid organizationId'),
  body('videoCalling').optional().isBoolean(),
  body('locationTracking').optional().isBoolean(),
  body('consentManagement').optional().isBoolean(),
];

module.exports = {
  orgIdParamValidation,
  createOrganizationValidation,
  updateOrganizationValidation,
  updateOrganizationStatusValidation,
  updateOrganizationFeaturesValidation,
  bulkUpdateOrganizationFeaturesValidation,
};

