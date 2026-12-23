const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const { ROLES } = require('../../constants/roles');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');
const auditService = require('./audit.service');

const router = express.Router();

router.use(authenticate);
router.use(authorize(ROLES.ADMIN));

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { items, meta } = await auditService.listAuditLogs(req.query);
    ApiResponse.send(res, {
      statusCode: httpStatus.OK,
      message: 'Audit logs retrieved',
      data: { logs: items, meta },
    });
  })
);

module.exports = router;

