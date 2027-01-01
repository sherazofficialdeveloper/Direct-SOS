const videoCallService = require('./videoCall.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const initiate = asyncHandler(async (req, res) => {
  const Sos = require('../sos/sos.model');
  const ApiError = require('../../utils/ApiError');
  const sos = await Sos.findById(req.body.sosId).lean();
  if (!sos) throw ApiError.notFound('SOS incident not found');
  if (String(sos.userId) !== String(req.user._id)) {
    throw ApiError.forbidden('Only the SOS owner can initiate SOS video-call routing');
  }
  const result = await videoCallService.initiateSosVideoCallRouting(sos);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'SOS video-call routing processed',
    data: result,
  });
});

const accept = asyncHandler(async (req, res) => {
  const result = await videoCallService.acceptVideoCall(req.params.id, req.user, req.body || {});
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Video call accepted',
    data: result,
  });
});

const reject = asyncHandler(async (req, res) => {
  const result = await videoCallService.rejectVideoCall(req.params.id, req.user, req.body || {});
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Video call rejected and forwarding checked',
    data: result,
  });
});

const end = asyncHandler(async (req, res) => {
  const result = await videoCallService.endVideoCall(req.params.id, req.user, req.body || {});
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Video call ended',
    data: result,
  });
});

const refreshToken = asyncHandler(async (req, res) => {
  const result = await videoCallService.refreshVideoCallToken(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Agora RTC token refreshed',
    data: result,
  });
});

const confirmSimFallback = asyncHandler(async (req, res) => {
  const result = await videoCallService.confirmSimFallback(req.params.id, req.user, req.body || {});
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'SIM fallback recorded',
    data: result,
  });
});

const getConfig = asyncHandler(async (req, res) => {
  const result = await videoCallService.getVideoCallConfig(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Video call configuration retrieved',
    data: result,
  });
});

const updateGroupSettings = asyncHandler(async (req, res) => {
  const group = await videoCallService.updateGroupVideoCallSettings(req.params.groupId, req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Group video call settings updated',
    data: { group },
  });
});

const updateIndividualPermissions = asyncHandler(async (req, res) => {
  const group = await videoCallService.updateIndividualUserPermissions(req.params.groupId, req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'User video call permissions updated',
    data: { group },
  });
});

const updateMyPreference = asyncHandler(async (req, res) => {
  const result = await videoCallService.updateMyVideoCallPreference(
    { enabled: req.body.enabled, recipientIds: req.body.recipientIds },
    req.user
  );
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Video call preference updated',
    data: result,
  });
});

const listHistory = asyncHandler(async (req, res) => {
  const result = await videoCallService.listVideoCallHistory(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Video call history retrieved',
    data: result,
  });
});

const toggleOrganizationVideoCalling = asyncHandler(async (req, res) => {
  const result = await videoCallService.toggleOrganizationVideoCalling(req.body || {}, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organization video calling settings updated',
    data: result,
  });
});

module.exports = {
  initiate,
  accept,
  reject,
  end,
  refreshToken,
  confirmSimFallback,
  getConfig,
  toggleOrganizationVideoCalling,
  updateGroupSettings,
  updateIndividualPermissions,
  updateMyPreference,
  listHistory,
};

