const excelService = require('./excel.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const httpStatus = require('../../constants/httpStatus');

const downloadTemplate = asyncHandler(async (req, res) => {
  const { entity } = req.params;
  const buffer = await excelService.generateTemplateBuffer(entity, req.user);
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="directsos-${entity}-template.xlsx"`
  );
  res.status(httpStatus.OK).send(buffer);
});

const exportEntity = asyncHandler(async (req, res) => {
  const { entity } = req.params;
  const buffer = await excelService.exportEntityWorkbook(entity, req.query, req.user);
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="directsos-${entity}-export.xlsx"`
  );
  res.status(httpStatus.OK).send(buffer);
});

const previewImport = asyncHandler(async (req, res) => {
  if (!req.file?.buffer) {
    throw ApiError.badRequest('An .xlsx file upload is required');
  }
  const result = await excelService.previewImport(
    req.params.entity,
    req.file.buffer,
    req.user,
    { organizationId: req.body?.organizationId || req.query?.organizationId }
  );
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Excel import preview generated',
    data: result,
  });
});

const commitImport = asyncHandler(async (req, res) => {
  if (!req.file?.buffer) {
    throw ApiError.badRequest('An .xlsx file upload is required');
  }
  const result = await excelService.commitImport(
    req.params.entity,
    req.file.buffer,
    req.user,
    { organizationId: req.body?.organizationId || req.query?.organizationId }
  );
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Excel import completed',
    data: result,
  });
});

module.exports = {
  downloadTemplate,
  exportEntity,
  previewImport,
  commitImport,
};

