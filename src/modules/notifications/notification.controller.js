const notificationService = require('./notification.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const listMyNotifications = asyncHandler(async (req, res) => {
  const { items, meta } = await notificationService.listForUser(req.user.id, req.query);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Notifications retrieved',
    data: { notifications: items, meta },
  });
});

const markAllRead = asyncHandler(async (req, res) => {
  const count = await notificationService.markAllRead(req.user.id);
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'All notifications marked as read', data: { count } });
});

const markDelivered = asyncHandler(async (req, res) => {
  const notification = await notificationService.markDelivered(req.params.id, req.user.id);
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'Notification marked as delivered', data: { notification } });
});

const markRead = asyncHandler(async (req, res) => {
  const notification = await notificationService.markRead(req.params.id, req.user.id);
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'Notification marked as read', data: { notification } });
});

const acknowledge = asyncHandler(async (req, res) => {
  const notification = await notificationService.acknowledge(req.params.id, req.user);
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'Notification acknowledged', data: { notification } });
});

const getDeliverySummaryForSos = asyncHandler(async (req, res) => {
  const summary = await notificationService.getDeliverySummaryForSos(req.params.sosId, req.user);
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'Notification delivery summary retrieved', data: { summary } });
});

module.exports = { listMyNotifications, markDelivered, markRead, markAllRead, acknowledge, getDeliverySummaryForSos };
