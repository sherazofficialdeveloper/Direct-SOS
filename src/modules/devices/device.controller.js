const deviceService = require('./device.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');
const { DEVICE_STATUS } = require('./device.model');

const listDevices = asyncHandler(async (req, res) => {
  const { items, meta } = await deviceService.listDevices(req.query);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Devices retrieved',
    data: { devices: items, meta },
  });
});

const getDevice = asyncHandler(async (req, res) => {
  const result = await deviceService.getDeviceById(req.params.id);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Device retrieved',
    data: result,
  });
});

const blockDevice = asyncHandler(async (req, res) => {
  const targetUserId = req.body?.userId || req.query?.userId || null;
  const device = await deviceService.updateDeviceStatus(
    req.params.id,
    DEVICE_STATUS.BLOCKED,
    req.user,
    req.body?.reason,
    targetUserId
  );
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Device blocked',
    data: { device },
  });
});

const activateDevice = asyncHandler(async (req, res) => {
  const targetUserId = req.body?.userId || req.query?.userId || null;
  const device = await deviceService.updateDeviceStatus(
    req.params.id,
    DEVICE_STATUS.ACTIVE,
    req.user,
    req.body?.reason || '',
    targetUserId
  );
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Device activated',
    data: { device },
  });
});

const stayDevice = asyncHandler(async (req, res) => {
  const targetUserId = req.body?.userId || req.query?.userId || null;
  const device = await deviceService.markDeviceStay(req.params.id, req.user, targetUserId);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Device kept authorized (Stay)',
    data: { device },
  });
});

const getDeviceReports = asyncHandler(async (req, res) => {
  const result = await deviceService.getDeviceReports(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Device report data retrieved',
    data: result,
  });
});

module.exports = {
  listDevices,
  getDevice,
  blockDevice,
  activateDevice,
  stayDevice,
  getDeviceReports,
};

