const { param, query } = require('express-validator');
const paginationValidation = require('../../utils/paginationValidation');

const listNotificationsValidation = [
  ...paginationValidation,
  query('onlyActive').optional().isBoolean().withMessage('onlyActive must be true or false'),
  query('unreadOnly').optional().isBoolean().withMessage('unreadOnly must be true or false'),
];

const notificationIdParamValidation = [param('id').isMongoId().withMessage('Invalid notification id')];
const sosDeliveryParamValidation = [param('sosId').isMongoId().withMessage('Invalid SOS id')];

module.exports = { listNotificationsValidation, notificationIdParamValidation, sosDeliveryParamValidation };
