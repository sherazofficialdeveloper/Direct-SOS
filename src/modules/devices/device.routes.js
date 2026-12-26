const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const { ROLES } = require('../../constants/roles');
const deviceController = require('./device.controller');

const router = express.Router();

router.use(authenticate);
router.use(authorize(ROLES.ADMIN));

router.get('/', deviceController.listDevices);
router.get('/reports', deviceController.getDeviceReports);
router.get('/:id', deviceController.getDevice);
router.patch('/:id/block', deviceController.blockDevice);
router.patch('/:id/activate', deviceController.activateDevice);
router.patch('/:id/stay', deviceController.stayDevice);

module.exports = router;

