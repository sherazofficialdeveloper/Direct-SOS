const collectionService = require('./collection.service');
const userService = require('../users/user.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const createCollection = asyncHandler(async (req, res) => {
  const { type, name, emergencyCallNumber, organizationId, welfareSchedule, capacity } = req.body;
  const resolvedOrgId = req.user.role === 'admin'
    ? (organizationId || null)
    : (req.user.organizationId || null);
  const collection = await collectionService.createCollection({
    type,
    name,
    emergencyCallNumber,
    organizationId: resolvedOrgId,
    welfareSchedule,
    capacity,
  });
  ApiResponse.send(res, { statusCode: httpStatus.CREATED, message: 'Collection created', data: { collection } });
});

const listCollections = asyncHandler(async (req, res) => {
  const { items, meta } = await collectionService.listCollections(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Collections retrieved',
    data: { collections: items, meta },
  });
});

const getMyCollections = asyncHandler(async (req, res) => {
  const data = await collectionService.getMyCollections(req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'User collections retrieved',
    data,
  });
});

const getCollection = asyncHandler(async (req, res) => {
  const collection = await collectionService.getCollectionById(req.params.id, req.user);
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'Collection retrieved', data: { collection } });
});

const getCollectionDeletionImpact = asyncHandler(async (req, res) => {
  await collectionService.getCollectionById(req.params.id, req.user);
  const { getCollectionDeletionImpact: computeImpact } = require('../deletions/softDelete.service');
  const impact = await computeImpact(req.params.id, req.user);
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'Group deletion impact calculated', data: impact });
});

const deleteCollection = asyncHandler(async (req, res) => {
  await collectionService.getCollectionById(req.params.id, req.user);
  const mode = req.body?.mode || req.query?.mode || 'group_only';
  const reason = req.body?.reason || req.query?.reason || '';
  const result = await collectionService.deleteCollection(req.params.id, { mode, reason, reqUser: req.user });
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'Group soft deleted', data: result });
});

const updateCollection = asyncHandler(async (req, res) => {
  await collectionService.getCollectionById(req.params.id, req.user);
  const { type, name, emergencyCallNumber, welfareSchedule, capacity } = req.body;
  const collection = await collectionService.updateCollection(req.params.id, { type, name, emergencyCallNumber, welfareSchedule, capacity });
  ApiResponse.send(res, { statusCode: httpStatus.OK, message: 'Collection updated', data: { collection } });
});

/**
 * GET /api/collections/:id/users
 * "Manage users inside a collection" is served by reusing
 * user.service.listUsers scoped to this collection, rather than
 * duplicating query/pagination logic here.
 */
const listCollectionUsers = asyncHandler(async (req, res) => {
  await collectionService.getCollectionById(req.params.id); // 404s if the collection doesn't exist
  await collectionService.getCollectionById(req.params.id, req.user); // 404s/403s if missing or wrong org
  const { items, meta } = await userService.listUsers({ ...req.query, collectionId: req.params.id });
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Collection users retrieved',
    data: { users: items, meta },
  });
});

const removeCollectionUser = asyncHandler(async (req, res) => {
  const user = await collectionService.removeCollectionUser(req.params.id, req.params.userId, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'User removed from group',
    data: { user },
  });
});

const assignCollectionLeaders = asyncHandler(async (req, res) => {
  const result = await collectionService.assignCollectionLeaders(req.params.id, req.body.leaderIds, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'People Leaders updated for group',
    data: result,
  });
});

const addCollectionUsers = asyncHandler(async (req, res) => {
  const result = await collectionService.addCollectionUsers(req.params.id, req.body.userIds, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Users assigned to group',
    data: result,
  });
});

module.exports = {
  createCollection,
  listCollections,
  getMyCollections,
  getCollection,
  updateCollection,
  getCollectionDeletionImpact,
  deleteCollection,
  listCollectionUsers,
  removeCollectionUser,
  assignCollectionLeaders,
  addCollectionUsers,
};
