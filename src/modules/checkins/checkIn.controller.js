const checkInService = require('./checkIn.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const createCheckIn = asyncHandler(async (req, res) => {
  const { checkIn, alreadyExisted } = await checkInService.checkIn(req.user, req.body);
  ApiResponse.send(res, {
    statusCode: alreadyExisted ? httpStatus.OK : httpStatus.CREATED,
    message: alreadyExisted ? 'Check-In already recorded' : 'Checked in successfully',
    data: { checkIn },
  });
});

const checkOut = asyncHandler(async (req, res) => {
  const record = await checkInService.checkOut(req.user, req.body);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Checked out successfully',
    data: { checkIn: record },
  });
});

const listCheckIns = asyncHandler(async (req, res) => {
  const { items, meta } = await checkInService.listCheckIns(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Check-In records retrieved',
    data: { checkIns: items, meta },
  });
});

const getCheckIn = asyncHandler(async (req, res) => {
  const record = await checkInService.getCheckInById(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Check-In record retrieved',
    data: { checkIn: record },
  });
});

module.exports = { createCheckIn, checkOut, listCheckIns, getCheckIn };

