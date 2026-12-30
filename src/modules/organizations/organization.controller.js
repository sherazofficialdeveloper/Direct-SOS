const organizationService = require('./organization.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const httpStatus = require('../../constants/httpStatus');

const listPublicOrganizations = asyncHandler(async (req, res) => {
  const organizations = await organizationService.listPublicOrganizations();
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Active organizations retrieved',
    data: { organizations },
  });
});

const lookupPublicOrganization = asyncHandler(async (req, res) => {
  const organization = await organizationService.lookupPublicOrganization(req.query?.name);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organization verified',
    data: { organization },
  });
});

const listOrganizations = asyncHandler(async (req, res) => {
  const data = await organizationService.listOrganizations(req.query);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organizations retrieved',
    data,
  });
});

const getMyOrganization = asyncHandler(async (req, res) => {
  if (!req.user?.organizationId) {
    return ApiResponse.send(res, {
      statusCode: httpStatus.OK,
      message: 'No organization assigned',
      data: { organization: null },
    });
  }
  const organization = await organizationService.getOrganizationById(req.user.organizationId);
  return ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organization retrieved',
    data: { organization },
  });
});

const getOrganization = asyncHandler(async (req, res) => {
  if (req.user.role !== 'admin' && String(req.user.organizationId || '') !== String(req.params.id)) {
    throw ApiError.forbidden('You do not have access to this organization');
  }
  const organization = await organizationService.getOrganizationById(req.params.id);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organization retrieved',
    data: { organization },
  });
});

const createOrganization = asyncHandler(async (req, res) => {
  const organization = await organizationService.createOrganization(req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.CREATED,
    message: 'Organization created',
    data: { organization },
  });
});

const updateOrganization = asyncHandler(async (req, res) => {
  const organization = await organizationService.updateOrganization(req.params.id, req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organization updated',
    data: { organization },
  });
});

const setOrganizationStatus = asyncHandler(async (req, res) => {
  const organization = await organizationService.setOrganizationStatus(req.params.id, req.body.status, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: `Organization ${req.body.status === 'active' ? 'activated' : 'deactivated'}`,
    data: { organization },
  });
});

const updateOrganizationFeatures = asyncHandler(async (req, res) => {
  const organization = await organizationService.updateOrganizationFeatures(req.params.id, req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organization features updated',
    data: { organization },
  });
});

const getOrganizationFeatureStatus = asyncHandler(async (req, res) => {
  const status = await organizationService.getOrganizationFeatureStatus(req.query || {}, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organization feature status retrieved',
    data: status,
  });
});

const bulkUpdateOrganizationFeatures = asyncHandler(async (req, res) => {
  const result = await organizationService.bulkUpdateOrganizationFeatures(req.body || {}, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organization features updated',
    data: result,
  });
});

const getUnassignedSummary = asyncHandler(async (req, res) => {
  const summary = await organizationService.getUnassignedRecordsSummary();
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Unassigned legacy records summary retrieved',
    data: { summary },
  });
});

const deleteOrganization = asyncHandler(async (req, res) => {
  const reason = req.body?.reason || req.query?.reason || '';
  const result = await organizationService.deleteOrganization(req.params.id, req.user, reason);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Organization soft deleted',
    data: result,
  });
});

module.exports = {
  listPublicOrganizations,
  lookupPublicOrganization,
  listOrganizations,
  getMyOrganization,
  getOrganization,
  createOrganization,
  updateOrganization,
  setOrganizationStatus,
  updateOrganizationFeatures,
  getOrganizationFeatureStatus,
  bulkUpdateOrganizationFeatures,
  getUnassignedSummary,
  deleteOrganization,
};

