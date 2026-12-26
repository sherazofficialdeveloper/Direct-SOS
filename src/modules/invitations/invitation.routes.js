const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const validateRequest = require('../../middlewares/validateRequest');
const { authLimiter, invitationLimiter } = require('../../middlewares/rateLimiter');
const { ROLES } = require('../../constants/roles');
const {
  invitationIdParam,
  createInvitationValidation,
  listInvitationsValidation,
  verifyInvitationValidation,
  acceptInvitationValidation,
} = require('./invitation.validation');
const invitationController = require('./invitation.controller');

const router = express.Router();

// Public token verification, landing page & activation (rate-limited)
router.get('/verify', authLimiter, verifyInvitationValidation, validateRequest, invitationController.verifyInvitation);
router.post('/accept', authLimiter, acceptInvitationValidation, validateRequest, invitationController.acceptInvitation);
router.get('/landing', verifyInvitationValidation, validateRequest, invitationController.landingPage);

// Authenticated management routes (Super Admin & People Leader only)
router.use(authenticate);
router.use(authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER));

router.get('/', listInvitationsValidation, validateRequest, invitationController.listInvitations);
router.post('/', invitationLimiter, createInvitationValidation, validateRequest, invitationController.createInvitation);
router.post('/resend-all', invitationLimiter, invitationController.resendAllPending);
router.post('/:id/resend', invitationLimiter, invitationIdParam, validateRequest, invitationController.resendInvitation);
router.post('/:id/revoke', invitationIdParam, validateRequest, invitationController.revokeInvitation);
router.delete('/:id', invitationIdParam, validateRequest, invitationController.deleteInvitation);

module.exports = router;

