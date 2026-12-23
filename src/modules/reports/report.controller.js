const reportService = require('./report.service');
const monthlyReportService = require('./monthlyReport.service');
const dashboardAnalyticsService = require('./dashboardAnalytics.service');
const { buildWorkbookBuffer } = require('../excel/excel.util');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');

const getReport = asyncHandler(async (req, res) => {
  const result = await reportService.generateReport(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Report generated',
    data: result,
  });
});

const exportReport = asyncHandler(async (req, res) => {
  const format = String(req.query.format || 'csv').toLowerCase();
  const report = await reportService.generateReport(req.query, req.user);
  const category = report.reportMeta.category;

  if (format === 'pdf') {
    const buffer = reportService.buildPdfBuffer(report);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="directsos-${category}-report.pdf"`);
    res.status(httpStatus.OK).send(buffer);
    return;
  }

  if (format === 'xlsx' || format === 'excel') {
    const rows = Array.isArray(report.rows) ? report.rows : [];
    const keys = rows.length > 0 ? Object.keys(rows[0]) : ['category', 'total'];
    const buffer = await buildWorkbookBuffer([
      {
        name: category,
        columns: keys.map((k) => ({ header: k, key: k, width: 22 })),
        rows: rows.length > 0 ? rows : [{ category, total: report.summary?.total ?? 0 }],
      },
    ]);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="directsos-${category}-report.xlsx"`);
    res.status(httpStatus.OK).send(buffer);
    return;
  }

  const buffer = reportService.buildCsvBuffer(report);
  const ext = format === 'excel' || format === 'xlsx' ? 'csv' : 'csv';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="directsos-${category}-report.${ext}"`);
  res.setHeader('Content-Disposition', `attachment; filename="directsos-${category}-report.csv"`);
  res.status(httpStatus.OK).send(buffer);
});

module.exports = { getReport, exportReport };
const listMonthlyReports = asyncHandler(async (req, res) => {
  const result = await monthlyReportService.listMonthlyReports(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Monthly reports retrieved',
    data: result,
  });
});

const triggerMonthlyReport = asyncHandler(async (req, res) => {
  const report = await monthlyReportService.triggerManualMonthlyReport(req.body || {}, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Monthly report processed',
    data: { report },
  });
});

const downloadMonthlyReport = asyncHandler(async (req, res) => {
  const { buffer, fileName } = await monthlyReportService.downloadMonthlyReportBuffer(req.params.id, req.user);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.status(httpStatus.OK).send(buffer);
});

const retryMonthlyDelivery = asyncHandler(async (req, res) => {
  const report = await monthlyReportService.retryMonthlyReportDelivery(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Monthly report delivery retried',
    data: { report },
  });
});

const getDashboardAnalytics = asyncHandler(async (req, res) => {
  const analytics = await dashboardAnalyticsService.getDashboardAnalytics(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Dashboard analytics retrieved',
    data: { analytics },
  });
});

module.exports = {
  getReport,
  exportReport,
  listMonthlyReports,
  triggerMonthlyReport,
  downloadMonthlyReport,
  retryMonthlyDelivery,
  getDashboardAnalytics,
};

