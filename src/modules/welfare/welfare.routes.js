const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const { ROLES } = require('../../constants/roles');
const welfareController = require('./welfare.controller');

const router = express.Router();

router.use(authenticate);

router.get('/', welfareController.listWelfareChecks);
router.post('/trigger', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), welfareController.triggerCycle);
router.post('/:id/respond', welfareController.respond);

module.exports = router;

