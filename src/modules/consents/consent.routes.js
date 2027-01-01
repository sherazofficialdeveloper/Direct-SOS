const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const validateRequest = require('../../middlewares/validateRequest');
const { ROLES } = require('../../constants/roles');
const consentController = require('./consent.controller');
const {
  createAgreementValidation,
  acceptConsentValidation,
  rejectConsentValidation,
  withdrawConsentValidation,
  grantExceptionValidation,
  revokeExceptionValidation,
  manageConsentsQueryValidation,
  recordIdParamValidation,
} = require('./consent.validation');

const router = express.Router();

router.use(authenticate);

router.get('/status', consentController.getMyConsentStatus);
router.post('/accept', acceptConsentValidation, validateRequest, consentController.acceptConsent);
router.post('/reject', rejectConsentValidation, validateRequest, consentController.rejectConsent);
router.post('/withdraw', withdrawConsentValidation, validateRequest, consentController.withdrawConsent);
router.get('/records/:id/signature', recordIdParamValidation, validateRequest, consentController.getSignatureFile);

router.post(
  '/agreements',
  authorize(ROLES.ADMIN),
  createAgreementValidation,
  validateRequest,
  consentController.publishAgreement
);

router.get(
  '/manage',
  authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER),
  manageConsentsQueryValidation,
  validateRequest,
  consentController.listConsentManagement
);

router.post(
  '/exceptions',
  authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER),
  grantExceptionValidation,
  validateRequest,
  consentController.grantException
);

router.post(
  '/exceptions/:id/revoke',
  authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER),
  revokeExceptionValidation,
  validateRequest,
  consentController.revokeException
);

module.exports = router;

