const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const validateRequest = require('../../middlewares/validateRequest');
const { listNotificationsValidation, notificationIdParamValidation, sosDeliveryParamValidation } = require('./notification.validation');
const notificationController = require('./notification.controller');

const router = express.Router();

router.use(authenticate);

// Always scoped to req.user — there is no "list all notifications"
// endpoint here; that view is served by the SOS admin listing instead.
router.get('/', listNotificationsValidation, validateRequest, notificationController.listMyNotifications);
router.get('/sos/:sosId/delivery-status', sosDeliveryParamValidation, validateRequest, notificationController.getDeliverySummaryForSos);
router.patch('/read-all', notificationController.markAllRead);
router.patch('/:id/delivered', notificationIdParamValidation, validateRequest, notificationController.markDelivered);
router.patch('/:id/read', notificationIdParamValidation, validateRequest, notificationController.markRead);
router.patch('/:id/acknowledge', notificationIdParamValidation, validateRequest, notificationController.acknowledge);

module.exports = router;
