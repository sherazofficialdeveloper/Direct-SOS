const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const { ROLES } = require('../../constants/roles');
const reportController = require('./report.controller');

const router = express.Router();

router.use(authenticate);

router.get('/', reportController.getReport);
router.get('/export', reportController.exportReport);
router.get('/dashboard-analytics', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), reportController.getDashboardAnalytics);

router.get('/monthly', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), reportController.listMonthlyReports);
router.post('/monthly/generate', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), reportController.triggerMonthlyReport);
router.get('/monthly/:id/download', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), reportController.downloadMonthlyReport);
router.post('/monthly/:id/retry-delivery', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), reportController.retryMonthlyDelivery);

module.exports = router;

