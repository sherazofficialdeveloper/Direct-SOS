const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const yellowCodeController = require('./yellowCode.controller');

const router = express.Router();

router.use(authenticate);

router.post('/', yellowCodeController.createYellowCode);
router.post('/proximity-check', yellowCodeController.checkProximity);
router.get('/active-geofences', yellowCodeController.getActiveGeofences);
router.post('/geofence-events', yellowCodeController.recordGeofenceEvent);
router.get('/geofence-events', yellowCodeController.listGeofenceEvents);
router.get('/', yellowCodeController.listYellowCodes);
router.get('/:id', yellowCodeController.getYellowCode);

module.exports = router;

