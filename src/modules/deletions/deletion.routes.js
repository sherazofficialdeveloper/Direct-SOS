const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const validateRequest = require('../../middlewares/validateRequest');
const { ROLES } = require('../../constants/roles');
const deletionController = require('./deletion.controller');
const {
  deletionIdParamValidation,
  createDeletionRequestValidation,
  listDeletionRequestsValidation,
  reviewDeletionValidation,
} = require('./deletion.validation');

const router = express.Router();

router.use(authenticate);

router.post(
  '/requests',
  authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER),
  createDeletionRequestValidation,
  validateRequest,
  deletionController.createDeletionRequest
);

router.get(
  '/',
  authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER),
  listDeletionRequestsValidation,
  validateRequest,
  deletionController.listDeletionRequests
);

router.get(
  '/:id',
  authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER),
  deletionIdParamValidation,
  validateRequest,
  deletionController.getDeletionRequest
);

router.post(
  '/:id/restore',
  authorize(ROLES.ADMIN),
  deletionIdParamValidation,
  reviewDeletionValidation,
  validateRequest,
  deletionController.restoreDeletionRequest
);

router.post(
  '/:id/reject',
  authorize(ROLES.ADMIN),
  deletionIdParamValidation,
  reviewDeletionValidation,
  validateRequest,
  deletionController.rejectDeletionRequest
);

router.post(
  '/:id/approve-delete',
  authorize(ROLES.ADMIN),
  deletionIdParamValidation,
  reviewDeletionValidation,
  validateRequest,
  deletionController.approvePermanentDeletion
);

router.post(
  '/:id/retry',
  authorize(ROLES.ADMIN),
  deletionIdParamValidation,
  reviewDeletionValidation,
  validateRequest,
  deletionController.retryDeletionRequest
);

module.exports = router;

