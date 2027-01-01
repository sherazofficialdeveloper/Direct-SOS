const { body, param, query } = require('express-validator');
const { COLLECTION_TYPES } = require('../../constants/sosConstants');
const paginationValidation = require('../../utils/paginationValidation');
const { parseTime } = require('../welfare/schedule.util');

const ALLOWED_TYPES = Object.values(COLLECTION_TYPES);
const PHONE_REGEX = /^\+?[0-9\s()-]+$/;
const WELFARE_TYPES = ['overnight', 'weekend', 'before8', 'weekdays_daytime', 'weekdays_afterhours', 'weekends_24h'];

const welfareScheduleValidation = [
  body('welfareSchedule').optional({nullable: true}).isObject().withMessage('welfareSchedule must be an object'),
  body('welfareSchedule.enabled').optional().isBoolean(),
  body('welfareSchedule.type').optional({nullable: true}).isIn(WELFARE_TYPES),
  body('welfareSchedule.reminderTime').optional({checkFalsy: true}).custom(value => parseTime(value) !== null),
  body('welfareSchedule.intervalMinutes').optional({nullable: true}).isInt({min: 1}),
  body('welfareSchedule.workingHours.start').optional({checkFalsy: true}).custom(value => parseTime(value) !== null),
  body('welfareSchedule.workingHours.end').optional({checkFalsy: true}).custom(value => parseTime(value) !== null),
  body('welfareSchedule.memberIds').optional().isArray(),
  body('welfareSchedule.memberIds.*').optional().isMongoId(),
  body('welfareSchedule.leaderIds').optional().isArray(),
  body('welfareSchedule.leaderIds.*').optional().isMongoId(),
  body('welfareSchedule.memberSchedules').optional().isArray(),
  body('welfareSchedule.memberSchedules.*.userId').optional().isMongoId(),
  body('welfareSchedule.memberSchedules.*.start').optional({checkFalsy: true}).custom(value => parseTime(value) !== null),
  body('welfareSchedule.memberSchedules.*.end').optional({checkFalsy: true}).custom(value => parseTime(value) !== null),
];

const createCollectionValidation = [
  ...welfareScheduleValidation,
  body('type')
    .trim()
    .notEmpty()
    .withMessage('Collection type is required')
    .isIn(ALLOWED_TYPES)
    .withMessage(`Collection type must be one of: ${ALLOWED_TYPES.join(', ')}`),
  body('name')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Collection name must be between 2 and 100 characters'),
  body('emergencyCallNumber')
    .trim()
    .notEmpty()
    .withMessage('Emergency call number is required')
    .matches(PHONE_REGEX)
    .withMessage('Emergency call number must be a valid phone number'),
  body('capacity')
    .optional()
    .isInt({ min: 1, max: 50 })
    .withMessage('Group capacity must be between 1 and 50')
    .toInt(),
  // The "name is required when type is other" business rule needs the
  // resolved value, not just syntax, so it's enforced in collection.service
  // (same place for both create and update — single source of truth).
];

const collectionIdParamValidation = [param('id').isMongoId().withMessage('Invalid collection id')];

const updateCollectionValidation = [
  ...welfareScheduleValidation,
  ...collectionIdParamValidation,
  body('type')
    .optional()
    .trim()
    .isIn(ALLOWED_TYPES)
    .withMessage(`Collection type must be one of: ${ALLOWED_TYPES.join(', ')}`),
  body('name')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Collection name must be between 2 and 100 characters'),
  body('emergencyCallNumber')
    .optional()
    .trim()
    .matches(PHONE_REGEX)
    .withMessage('Emergency call number must be a valid phone number'),
  body('capacity')
    .optional()
    .isInt({ min: 1, max: 50 })
    .withMessage('Group capacity must be between 1 and 50')
    .toInt(),
];

const listCollectionsValidation = [
  ...paginationValidation,
  query('type').optional().isIn(ALLOWED_TYPES).withMessage(`type must be one of: ${ALLOWED_TYPES.join(', ')}`),
  query('search').optional().trim().isLength({ max: 100 }).withMessage('search must be at most 100 characters'),
];

const listCollectionUsersValidation = [...collectionIdParamValidation, ...paginationValidation];

const removeCollectionUserValidation = [
  param('id').isMongoId().withMessage('Invalid collection id'),
  param('userId').isMongoId().withMessage('Invalid user id'),
];

const assignCollectionLeadersValidation = [
  ...collectionIdParamValidation,
  body('leaderIds').isArray().withMessage('leaderIds must be an array'),
  body('leaderIds.*').isMongoId().withMessage('Each leaderId must be a valid Mongo ID'),
];

const addCollectionUsersValidation = [
  ...collectionIdParamValidation,
  body('userIds').isArray({ min: 1 }).withMessage('userIds must be a non-empty array'),
  body('userIds.*').isMongoId().withMessage('Each userId must be a valid Mongo ID'),
];

module.exports = {
  createCollectionValidation,
  updateCollectionValidation,
  collectionIdParamValidation,
  listCollectionsValidation,
  listCollectionUsersValidation,
  removeCollectionUserValidation,
  assignCollectionLeadersValidation,
  addCollectionUsersValidation,
};
