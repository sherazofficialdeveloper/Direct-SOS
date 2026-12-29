const welfareService = require('./welfare.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const listWelfareChecks = asyncHandler(async (req, res) => {
  const { items, meta } = await welfareService.listWelfareCycles(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Welfare Check cycles retrieved',
    data: { cycles: items, meta },
  });
});

const triggerCycle = asyncHandler(async (req, res) => {
  const cycles = await welfareService.triggerWelfareCheckCycle({
    collectionId: req.body.collectionId,
    scheduledFor: req.body.scheduledFor || new Date(),
    reqUser: req.user,
  });
  ApiResponse.send(res, {
    statusCode: httpStatus.CREATED,
    message: 'Welfare Check cycle started',
    data: { cycles },
  });
});

const respond = asyncHandler(async (req, res) => {
  const cycle = await welfareService.respondToWelfareCheck(req.params.id, req.user, req.body.response);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Welfare Check response recorded',
    data: { cycle },
  });
});

module.exports = { listWelfareChecks, triggerCycle, respond };

