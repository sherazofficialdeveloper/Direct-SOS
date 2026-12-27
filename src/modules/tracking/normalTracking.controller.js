const asyncHandler = require('../../utils/asyncHandler');
const normalTrackingService = require('./normalTracking.service');

const startSession = asyncHandler(async (req, res) => {
  const session = await normalTrackingService.startSession(req.user);
  res.status(201).json({
    success: true,
    message: 'Normal location tracking started',
    data: { session },
  });
});

const uploadLocation = asyncHandler(async (req, res) => {
  const { latitude, longitude, accuracy, capturedAt, source } = req.body;
  const location = await normalTrackingService.uploadLocation(req.params.id, req.user, {
    latitude,
    longitude,
    accuracy,
    capturedAt,
    source,
  });
  res.status(201).json({
    success: true,
    message: 'Location point recorded',
    data: { location },
  });
});

const stopSession = asyncHandler(async (req, res) => {
  const { reason, source } = req.body || {};
  const session = await normalTrackingService.stopSession(req.params.id, req.user, { reason, source });
  res.status(200).json({
    success: true,
    message: 'Normal location tracking stopped',
    data: { session },
  });
});

const listSessions = asyncHandler(async (req, res) => {
  const { sessions, meta } = await normalTrackingService.listSessions(req.query, req.user);
  res.status(200).json({
    success: true,
    data: { sessions, meta },
  });
});

const getSessionLocations = asyncHandler(async (req, res) => {
  const { session, locations, meta } = await normalTrackingService.getSessionLocations(req.params.id, req.user, req.query);
  res.status(200).json({
    success: true,
    data: { session, locations, meta },
  });
});

module.exports = {
  startSession,
  uploadLocation,
  stopSession,
  listSessions,
  getSessionLocations,
};

