const deletionService = require('./deletion.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const createDeletionRequest = asyncHandler(async (req, res) => {
  const deletionRequest = await deletionService.createDeletionRequest(req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.CREATED,
    message: 'Deletion request submitted for Super Admin approval',
    data: { deletionRequest },
  });
});

const listDeletionRequests = asyncHandler(async (req, res) => {
  const { items, meta } = await deletionService.listDeletionRequests(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Deletion requests retrieved',
    data: { deletionRequests: items, meta },
  });
});

const getDeletionRequest = asyncHandler(async (req, res) => {
  const details = await deletionService.getDeletionRequestById(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Deletion request details retrieved',
    data: details,
  });
});

const restoreDeletionRequest = asyncHandler(async (req, res) => {
  const deletionRequest = await deletionService.restoreDeletionRequest(req.params.id, req.body?.note, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Record restored from pending deletion',
    data: { deletionRequest },
  });
});

const rejectDeletionRequest = asyncHandler(async (req, res) => {
  const deletionRequest = await deletionService.rejectDeletionRequest(req.params.id, req.body?.note, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Deletion request rejected',
    data: { deletionRequest },
  });
});

const approvePermanentDeletion = asyncHandler(async (req, res) => {
  const { request: deletionRequest, alreadyDeleted } = await deletionService.approvePermanentDeletion(
    req.params.id,
    req.body?.note,
    req.user
  );
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: alreadyDeleted ? 'Record was already permanently deleted' : 'Record permanently deleted',
    data: { deletionRequest, alreadyDeleted },
  });
});

const retryDeletionRequest = asyncHandler(async (req, res) => {
  const { request: deletionRequest, alreadyDeleted } = await deletionService.retryDeletionRequest(
    req.params.id,
    req.body?.note,
    req.user
  );
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Deletion retry completed',
    data: { deletionRequest, alreadyDeleted },
  });
});

module.exports = {
  createDeletionRequest,
  listDeletionRequests,
  getDeletionRequest,
  restoreDeletionRequest,
  rejectDeletionRequest,
  approvePermanentDeletion,
  retryDeletionRequest,
};

