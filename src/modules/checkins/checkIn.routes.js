const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const checkInController = require('./checkIn.controller');

const router = express.Router();

router.use(authenticate);

router.post('/', checkInController.createCheckIn);
router.post('/check-out', checkInController.checkOut);
router.post('/alert-team', checkInController.alertTeam);
router.get('/', checkInController.listCheckIns);
router.get('/:id', checkInController.getCheckIn);

module.exports = router;

