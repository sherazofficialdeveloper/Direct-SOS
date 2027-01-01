const asyncHandler = require('../../utils/asyncHandler');
const normalTrackingService = require('./normalTracking.service');

const startSession = asyncHandler(async (req, res) => {
  const { targetUserId, deleteAfter30Days } = req.body || {};
  const session = await normalTrackingService.startSession(req.user, {
    targetUserId,
    deleteAfter30Days,
  });
  res.status(201).json({
    success: true,
    message: 'Normal location tracking started',
    data: { session },
  });
});

const getEligibleUsers = asyncHandler(async (req, res) => {
  const users = await normalTrackingService.getEligibleUsers(req.query, req.user);
  res.status(200).json({
    success: true,
    data: { users },
  });
});

const updateRetention = asyncHandler(async (req, res) => {
  const session = await normalTrackingService.updateRetention(
    req.params.id,
    req.body.deleteAfter30Days,
    req.user
  );
  res.status(200).json({
    success: true,
    message: 'Tracking retention setting updated',
    data: { session },
  });
});

const deleteSession = asyncHandler(async (req, res) => {
  const result = await normalTrackingService.deleteSession(req.params.id, req.user);
  res.status(200).json({
    success: true,
    message: 'Tracking session deleted',
    data: result,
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
  getEligibleUsers,
  updateRetention,
  deleteSession,
  uploadLocation,
  stopSession,
  listSessions,
  getSessionLocations,
};

