const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const validateRequest = require('../../middlewares/validateRequest');
const { invitationLimiter } = require('../../middlewares/rateLimiter');
const { ROLES } = require('../../constants/roles');
const {
  logIdParam,
  broadcastIdParam,
  listLogsValidation,
  broadcastPayloadValidation,
} = require('./email.validation');
const emailController = require('./email.controller');

const router = express.Router();

// Provider webhook endpoint (secured by webhook secret when configured)
router.post('/webhooks/resend', emailController.resendWebhook);

// Authenticated administrative email management routes (Super Admin & People Leader only)
router.use(authenticate);
router.use(authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER));

router.get('/health', emailController.getHealth);
router.get('/recipients', emailController.listRecipients);
router.get('/logs', listLogsValidation, validateRequest, emailController.listLogs);
router.post('/logs/:id/retry', invitationLimiter, logIdParam, validateRequest, emailController.retryLog);
router.delete('/logs/:id', logIdParam, validateRequest, emailController.deleteLog);

router.get('/broadcasts', emailController.listBroadcasts);
router.post('/broadcasts/preview', broadcastPayloadValidation, validateRequest, emailController.previewBroadcast);
router.post('/broadcasts/send', invitationLimiter, broadcastPayloadValidation, validateRequest, emailController.sendBroadcast);
router.post('/broadcasts/:id/cancel', broadcastIdParam, validateRequest, emailController.cancelBroadcast);

module.exports = router;

