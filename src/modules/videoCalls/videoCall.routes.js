const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const validateRequest = require('../../middlewares/validateRequest');
const { videoCallLimiter } = require('../../middlewares/rateLimiter');
const { ROLES } = require('../../constants/roles');
const {
  callIdParam,
  initiateValidation,
  acceptValidation,
  rejectValidation,
  endValidation,
  simFallbackValidation,
  updateGroupSettingsValidation,
  updateIndividualPermissionsValidation,
  updateUserPreferenceValidation,
  listHistoryValidation,
} = require('./videoCall.validation');
const videoCallController = require('./videoCall.controller');

const router = express.Router();

router.use(authenticate);

router.get('/config', videoCallController.getConfig);
router.get('/history', listHistoryValidation, validateRequest, videoCallController.listHistory);
router.patch('/preference', updateUserPreferenceValidation, validateRequest, videoCallController.updateMyPreference);

router.post('/initiate', videoCallLimiter, initiateValidation, validateRequest, videoCallController.initiate);
router.post('/:id/accept', acceptValidation, validateRequest, videoCallController.accept);
router.post('/:id/reject', rejectValidation, validateRequest, videoCallController.reject);
router.post('/:id/end', endValidation, validateRequest, videoCallController.end);
router.post('/:id/token', videoCallLimiter, callIdParam, validateRequest, videoCallController.refreshToken);
router.post('/:id/sim-fallback', simFallbackValidation, validateRequest, videoCallController.confirmSimFallback);

router.patch(
  '/organization-toggle',
  authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER),
  videoCallController.toggleOrganizationVideoCalling
);
router.patch(
  '/groups/:groupId/settings',
  authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER),
  updateGroupSettingsValidation,
  validateRequest,
  videoCallController.updateGroupSettings
);
router.patch(
  '/groups/:groupId/users',
  authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER),
  updateIndividualPermissionsValidation,
  validateRequest,
  videoCallController.updateIndividualPermissions
);

module.exports = router;

