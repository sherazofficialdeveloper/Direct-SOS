const { body, param } = require('express-validator');
const { ORGANIZATION_STATUS } = require('./organization.model');
const { isValidIanaTimeZone } = require('../welfare/schedule.util');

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
  body('timezone')
    .exists().withMessage('Organization timezone is required')
    .bail()
    .isString()
    .trim()
    .notEmpty()
    .custom(isValidIanaTimeZone)
    .withMessage('A valid organization IANA timezone is required'),
  body('features.videoCalling.enabled').optional().isBoolean(),
  body('features.locationTracking.enabled').optional().isBoolean(),
  body('features.sosLiveLocation.enabled').optional().isBoolean(),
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
  body('timezone')
    .optional()
    .isString()
    .trim()
    .notEmpty()
    .custom(isValidIanaTimeZone)
    .withMessage('A valid organization IANA timezone is required'),
];

const updateOrganizationStatusValidation = [
  ...orgIdParamValidation,
  body('status').isIn(Object.values(ORGANIZATION_STATUS)).withMessage('Status must be active or inactive'),
];

const updateOrganizationFeaturesValidation = [
  ...orgIdParamValidation,
  body('videoCalling').optional().isBoolean(),
  body('locationTracking').optional().isBoolean(),
  body('sosLiveLocation').optional().isBoolean(),
  body('consentManagement').optional().isBoolean(),
  body('features.videoCalling.enabled').optional().isBoolean(),
  body('features.locationTracking.enabled').optional().isBoolean(),
  body('features.sosLiveLocation.enabled').optional().isBoolean(),
  body('features.consentManagement.enabled').optional().isBoolean(),
];

const bulkUpdateOrganizationFeaturesValidation = [
  body('allOrganizations').optional().isBoolean(),
  body('organizationId').optional({ values: 'falsy' }).isMongoId().withMessage('Invalid organizationId'),
  body('videoCalling').optional().isBoolean(),
  body('locationTracking').optional().isBoolean(),
  body('sosLiveLocation').optional().isBoolean(),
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

