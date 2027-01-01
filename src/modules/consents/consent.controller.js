const consentService = require('./consent.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const publishAgreement = asyncHandler(async (req, res) => {
  const agreement = await consentService.publishAgreement(req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.CREATED,
    message: 'Agreement version published',
    data: { agreement },
  });
});

const getMyConsentStatus = asyncHandler(async (req, res) => {
  const status = await consentService.getUserConsentStatus(req.user._id, req.user.organizationId || null);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Consent status retrieved',
    data: status,
  });
});

const acceptConsent = asyncHandler(async (req, res) => {
  const consentRecord = await consentService.acceptConsent(req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.CREATED,
    message: 'Agreement accepted and signed',
    data: { consentRecord },
  });
});

const rejectConsent = asyncHandler(async (req, res) => {
  const consentRecord = await consentService.rejectConsent(req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Agreement rejected',
    data: { consentRecord },
  });
});

const withdrawConsent = asyncHandler(async (req, res) => {
  const consentRecord = await consentService.withdrawConsent(req.body || {}, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Consent withdrawn and active tracking stopped',
    data: { consentRecord },
  });
});

const listConsentManagement = asyncHandler(async (req, res) => {
  const data = await consentService.listConsentManagement(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Consent management overview retrieved',
    data,
  });
});

const grantException = asyncHandler(async (req, res) => {
  const exception = await consentService.grantAppAccessException(req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.CREATED,
    message: 'App Access Exception granted (does not permit Location Tracking)',
    data: { exception },
  });
});

const revokeException = asyncHandler(async (req, res) => {
  const exception = await consentService.revokeAppAccessException(req.params.id, req.body?.reason, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'App Access Exception revoked',
    data: { exception },
  });
});

const getSignatureFile = asyncHandler(async (req, res) => {
  const { stream, mimeType } = await consentService.getSignatureStream(req.params.id, req.user);
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Cache-Control', 'private, no-store');
  stream.pipe(res);
});

module.exports = {
  publishAgreement,
  getMyConsentStatus,
  acceptConsent,
  rejectConsent,
  withdrawConsent,
  listConsentManagement,
  grantException,
  revokeException,
  getSignatureFile,
};

