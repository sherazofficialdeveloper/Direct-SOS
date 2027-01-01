const emailService = require('./email.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const getHealth = asyncHandler(async (req, res) => {
  const health = emailService.getProviderHealth(req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Email provider health retrieved',
    data: { health },
  });
});

const listRecipients = asyncHandler(async (req, res) => {
  const result = await emailService.listEmailRecipients(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Email recipients retrieved',
    data: result,
  });
});

const listLogs = asyncHandler(async (req, res) => {
  const result = await emailService.listEmailLogs(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Email logs retrieved',
    data: result,
  });
});

const retryLog = asyncHandler(async (req, res) => {
  const log = await emailService.retryEmailLog(req.params.id, req.user, {
    bypassBackoff: Boolean(req.body?.bypassBackoff),
  });
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Email retry processed',
    data: { log },
  });
});

const deleteLog = asyncHandler(async (req, res) => {
  const result = await emailService.deleteEmailLog(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Email log deleted',
    data: result,
  });
});

const previewBroadcast = asyncHandler(async (req, res) => {
  const preview = await emailService.previewBroadcast(req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Broadcast preview generated',
    data: preview,
  });
});

const sendBroadcast = asyncHandler(async (req, res) => {
  const result = await emailService.sendBroadcast(req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.CREATED,
    message: 'Broadcast processed',
    data: result,
  });
});

const listBroadcasts = asyncHandler(async (req, res) => {
  const result = await emailService.listBroadcasts(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Broadcasts retrieved',
    data: result,
  });
});

const cancelBroadcast = asyncHandler(async (req, res) => {
  const broadcast = await emailService.cancelBroadcast(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Broadcast cancelled',
    data: { broadcast },
  });
});

const resendWebhook = asyncHandler(async (req, res) => {
  const result = await emailService.handleResendWebhook(req.body, req.headers);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Webhook processed',
    data: result,
  });
});

module.exports = {
  getHealth,
  listRecipients,
  listLogs,
  retryLog,
  deleteLog,
  previewBroadcast,
  sendBroadcast,
  listBroadcasts,
  cancelBroadcast,
  resendWebhook,
};

