const yellowCodeService = require('./yellowCode.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const createYellowCode = asyncHandler(async (req, res) => {
  const yellowCode = await yellowCodeService.createYellowCode(req.user, req.body);
  ApiResponse.send(res, {
    statusCode: httpStatus.CREATED,
    message: 'Yellow Code created',
    data: { yellowCode },
  });
});

const checkProximity = asyncHandler(async (req, res) => {
  const result = await yellowCodeService.checkProximity(req.user, req.body);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Geofence check complete',
    data: result,
  });
});

const listYellowCodes = asyncHandler(async (req, res) => {
  const { items, meta } = await yellowCodeService.listYellowCodes(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Yellow Codes retrieved',
    data: { yellowCodes: items, meta },
  });
});

const getYellowCode = asyncHandler(async (req, res) => {
  const yellowCode = await yellowCodeService.getYellowCodeById(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Yellow Code retrieved',
    data: { yellowCode },
  });
});


const getActiveGeofences = asyncHandler(async (req, res) => {
  const geofences = await yellowCodeService.getActiveGeofencesForUser(req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Active Yellow Code geofences retrieved',
    data: { geofences },
  });
});

const recordGeofenceEvent = asyncHandler(async (req, res) => {
  const result = await yellowCodeService.recordGeofenceEvent(req.user, req.body);
  ApiResponse.send(res, {
    statusCode: result.recorded ? httpStatus.CREATED : httpStatus.OK,
    message: result.duplicate ? 'Duplicate geofence entry suppressed' : 'Geofence event recorded',
    data: result,
  });
});

const listGeofenceEvents = asyncHandler(async (req, res) => {
  const { events, meta } = await yellowCodeService.listGeofenceEvents(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Yellow Code geofence events retrieved',
    data: { events, meta },
  });
});

module.exports = {
  createYellowCode,
  checkProximity,
  listYellowCodes,
  getYellowCode,
  getActiveGeofences,
  recordGeofenceEvent,
  listGeofenceEvents,
};

