const { body, param, query } = require('express-validator');
const { SOS_STATUS, SOS_TYPES, COMPONENT_STATUS, MEDIA_COMPONENT_NAMES, COMPONENT_NAMES } = require('../../constants/sosConstants');
const paginationValidation = require('../../utils/paginationValidation');

const sosIdParamValidation = [param('id').isMongoId().withMessage('Invalid SOS id')];

const createSosValidation = [
  body('incidentType')
    .optional()
    .isIn(Object.values(SOS_TYPES))
    .withMessage(`incidentType must be one of: ${Object.values(SOS_TYPES).join(', ')}`),
  body('idempotencyKey')
    .optional()
    .trim()
    .isLength({ min: 8, max: 128 })
    .withMessage('idempotencyKey must be between 8 and 128 characters'),
  // Optional: the exact emergency message the client already used for the
  // first SMS at trigger time. When present it is treated as the
  // authoritative message for this SOS so the backend/admin record never
  // shows different wording than what the recipients actually received.
  // Falls back to the user's stored profile message when omitted (older
  // clients, or other API consumers).
  body('emergencyMessage')
    .optional()
    .isString()
    .trim()
    .isLength({ min: 1, max: 1000 })
    .withMessage('emergencyMessage must be a non-empty string up to 1000 characters'),
  body('location').optional().isObject().withMessage('location must be an object'),
  body('location.latitude')
    .if(body('location').exists())
    .isFloat({ min: -90, max: 90 })
    .withMessage('location.latitude must be between -90 and 90'),
  body('location.longitude')
    .if(body('location').exists())
    .isFloat({ min: -180, max: 180 })
    .withMessage('location.longitude must be between -180 and 180'),
  body('location')
    .custom((location) => {
      if (location && Number(location.latitude) === 0 && Number(location.longitude) === 0) {
        throw new Error('location must not be the default 0,0 coordinate');
      }
      return true;
    }),
  body('location.accuracy')
    .optional()
    .isFloat({ min: 0 })
    .withMessage('location.accuracy must be a non-negative number'),
  body('location.capturedAt')
    .optional()
    .isISO8601()
    .withMessage('location.capturedAt must be a valid ISO8601 timestamp'),
  body('location.source')
    .optional()
    .isString()
    .isLength({ max: 32 })
    .withMessage('location.source must be a short string'),
];

const listSosValidation = [
  ...paginationValidation,
  query('status').optional().isIn([...Object.values(SOS_STATUS), 'all']).withMessage(`status must be one of: all, ${Object.values(SOS_STATUS).join(', ')}`),
  query('incidentType').optional().isIn([...Object.values(SOS_TYPES), 'all']).withMessage(`incidentType must be one of: all, ${Object.values(SOS_TYPES).join(', ')}`),
  query('collectionId').optional().isMongoId().withMessage('Invalid collectionId'),
  query('userId').optional().isMongoId().withMessage('Invalid userId'),
  query('startDate').optional().isISO8601().withMessage('startDate must be a valid date or timestamp'),
  query('endDate').optional().isISO8601().withMessage('endDate must be a valid date or timestamp'),
];

const reportQueryValidation = [
  ...paginationValidation,
  query('period').optional().isIn(['daily', 'weekly', 'monthly', 'yearly', 'custom']).withMessage('period must be one of: daily, weekly, monthly, yearly, custom'),
  query('startDate').optional().isISO8601().withMessage('startDate must be a valid date or timestamp'),
  query('endDate').optional().isISO8601().withMessage('endDate must be a valid date or timestamp'),
  query('date').optional().isISO8601().withMessage('date must be a valid date or timestamp'),
  query('year').optional().isInt({ min: 2000, max: 2100 }).withMessage('year must be an integer between 2000 and 2100'),
  query('month').optional().isInt({ min: 1, max: 12 }).withMessage('month must be an integer between 1 and 12'),
  query('status').optional().isIn([...Object.values(SOS_STATUS), 'all']).withMessage(`status must be one of: all, ${Object.values(SOS_STATUS).join(', ')}`),
  query('incidentType').optional().isIn([...Object.values(SOS_TYPES), 'all']).withMessage(`incidentType must be one of: all, ${Object.values(SOS_TYPES).join(', ')}`),
  query('userId').optional().isMongoId().withMessage('Invalid userId'),
];

const reportLocationValidation = [
  ...sosIdParamValidation,
  body('status')
    .optional()
    .isIn([COMPONENT_STATUS.SUCCESS, COMPONENT_STATUS.FAILED])
    .withMessage(`status must be one of: ${COMPONENT_STATUS.SUCCESS}, ${COMPONENT_STATUS.FAILED}`),
  body('latitude')
    .if(body('status').not().equals(COMPONENT_STATUS.FAILED))
    .isFloat({ min: -90, max: 90 })
    .withMessage('latitude must be between -90 and 90'),
  body('longitude')
    .if(body('status').not().equals(COMPONENT_STATUS.FAILED))
    .isFloat({ min: -180, max: 180 })
    .withMessage('longitude must be between -180 and 180'),
  body()
    .custom((body) => {
      if (Number(body.latitude) === 0 && Number(body.longitude) === 0) {
        throw new Error('location must not be the default 0,0 coordinate');
      }
      return true;
    }),
  body('error')
    .if(body('status').equals(COMPONENT_STATUS.FAILED))
    .notEmpty()
    .withMessage('error is required when status is failed')
    .isLength({ max: 500 }),
];

const mediaComponentParamValidation = [
  ...sosIdParamValidation,
  param('component')
    .isIn(MEDIA_COMPONENT_NAMES)
    .withMessage(`component must be one of: ${MEDIA_COMPONENT_NAMES.join(', ')}`),
];

const reportMediaValidation = [
  ...mediaComponentParamValidation,
  body('status')
    .notEmpty()
    .isIn([COMPONENT_STATUS.SUCCESS, COMPONENT_STATUS.FAILED])
    .withMessage(`status must be one of: ${COMPONENT_STATUS.SUCCESS}, ${COMPONENT_STATUS.FAILED}`),
  body('storageRef')
    .if(body('status').equals(COMPONENT_STATUS.SUCCESS))
    .notEmpty()
    .withMessage('storageRef is required when status is success')
    .trim(),
  body('error')
    .if(body('status').equals(COMPONENT_STATUS.FAILED))
    .notEmpty()
    .withMessage('error is required when status is failed')
    .isLength({ max: 500 }),
];

const reportServiceValidation = [
  ...sosIdParamValidation,
  param('component')
    .isIn([
      COMPONENT_NAMES.SMS,
      COMPONENT_NAMES.PROFILE_SMS,
      COMPONENT_NAMES.LOCATION_SMS,
      COMPONENT_NAMES.TRACKING_SMS,
      COMPONENT_NAMES.EMAIL,
      COMPONENT_NAMES.PUSH,
      COMPONENT_NAMES.CALL,
      COMPONENT_NAMES.BACKEND,
    ])
    .withMessage('component must be a dispatch or backend component'),
  body('status')
    .notEmpty()
    .isIn(Object.values(COMPONENT_STATUS))
    .withMessage(`status must be one of: ${Object.values(COMPONENT_STATUS).join(', ')}`),
  body('error').optional({ nullable: true }).isLength({max: 500}),
  body('message').optional({ nullable: true }).isString().isLength({max: 1000}),
  body('recipients').optional().isArray({max: 100}),
  body('recipients.*').optional().isString().isLength({max: 64}),
  body('recipientCount').optional({ nullable: true }).isInt({min: 0, max: 1000}),
  body('sentAt').optional({ nullable: true }).isISO8601(),
];

const liveLocationPingValidation = [
  ...sosIdParamValidation,
  body('latitude').isFloat({ min: -90, max: 90 }).withMessage('latitude must be between -90 and 90'),
  body('longitude').isFloat({ min: -180, max: 180 }).withMessage('longitude must be between -180 and 180'),
  body()
    .custom((body) => {
      if (Number(body.latitude) === 0 && Number(body.longitude) === 0) {
        throw new Error('location must not be the default 0,0 coordinate');
      }
      return true;
    }),
  body('accuracy').optional().isFloat({ min: 0 }).withMessage('accuracy must be a non-negative number'),
  body('capturedAt').optional().isISO8601().withMessage('capturedAt must be a valid ISO8601 timestamp'),
  body('source').optional().isString().isLength({ max: 32 }).withMessage('source must be a short string'),
];

const getLiveLocationValidation = [...sosIdParamValidation, ...paginationValidation];

module.exports = {
  sosIdParamValidation,
  createSosValidation,
  listSosValidation,
  reportLocationValidation,
  mediaComponentParamValidation,
  reportMediaValidation,
  reportServiceValidation,
  liveLocationPingValidation,
  getLiveLocationValidation,
  reportQueryValidation,
};
