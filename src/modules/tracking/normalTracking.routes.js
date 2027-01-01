const express = require('express');
const { param, body } = require('express-validator');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const validateRequest = require('../../middlewares/validateRequest');
const { ROLES } = require('../../constants/roles');
const normalTrackingController = require('./normalTracking.controller');

const router = express.Router();

router.use(authenticate);

const sessionIdParam = [
  param('id').isMongoId().withMessage('Invalid tracking session id'),
];

const locationBody = [
  body('latitude').isFloat({ min: -90, max: 90 }).withMessage('Valid latitude is required'),
  body('longitude').isFloat({ min: -180, max: 180 }).withMessage('Valid longitude is required'),
  body('accuracy').optional({ nullable: true }).isFloat({ min: 0 }).withMessage('Accuracy must be non-negative'),
  body('capturedAt').optional({ nullable: true }).isISO8601().withMessage('capturedAt must be ISO8601'),
  body('source').optional({ nullable: true }).isString().trim().isLength({ max: 50 }),
];

router.post('/start', normalTrackingController.startSession);
router.get('/eligible-users', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), normalTrackingController.getEligibleUsers);
router.get('/sessions', normalTrackingController.listSessions);
router.post('/:id/location', [...sessionIdParam, ...locationBody], validateRequest, normalTrackingController.uploadLocation);
router.post('/:id/stop', sessionIdParam, validateRequest, normalTrackingController.stopSession);
router.patch('/:id/retention', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), [...sessionIdParam, body('deleteAfter30Days').isBoolean()], validateRequest, normalTrackingController.updateRetention);
router.delete('/:id', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), sessionIdParam, validateRequest, normalTrackingController.deleteSession);
router.get('/:id/locations', sessionIdParam, validateRequest, normalTrackingController.getSessionLocations);

module.exports = router;

