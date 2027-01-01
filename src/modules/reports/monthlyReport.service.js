const mongoose = require('mongoose');
const MonthlyReport = require('./monthlyReport.model');
const {
  MONTHLY_REPORT_STATUS,
  MONTHLY_DELIVERY_STATUS,
  MONTHLY_SCOPE_TYPES,
} = require('./monthlyReport.model');
const Organization = require('../organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../organizations/organization.model');
const Collection = require('../collections/collection.model');
const User = require('../users/user.model');
const Sos = require('../sos/sos.model');
const CheckIn = require('../checkins/checkIn.model');
const Notification = require('../notifications/notification.model');
const storageProvider = require('../../services/storage/storage.provider');
const emailProvider = require('../../services/email/email.provider');
const emailService = require('../emails/email.service');
const { monthlyReportTemplate } = require('../emails/email.templates');
const { EMAIL_CATEGORIES } = require('../emails/emailLog.model');
const auditService = require('../audit/audit.service');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { SOS_TYPES, USER_STATUS } = require('../../constants/sosConstants');
const { resolveTenantScope, buildOrganizationFilter } = require('../../utils/tenantScope');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const { buildWorkbookBuffer } = require('../excel/excel.util');

function validateOrganizationTimezone(timezone) {
  const tz = String(timezone || '').trim();
  if (!tz) {
    throw ApiError.badRequest(
      'CONFIG_ERROR: Organization has no valid IANA timezone configured for automated monthly reporting.'
    );
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return tz;
  } catch {
    throw ApiError.badRequest(
      `CONFIG_ERROR: Invalid organization timezone "${tz}" for automated monthly reporting.`
    );
  }
}

function getZonedDateParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = parseInt(part.value, 10);
    }
  }
  if (parts.hour === 24) parts.hour = 0;
  return parts;
}

/**
 * Converts a local wall-clock timestamp in `timeZone` into the exact UTC Date,
 * iterating twice to resolve DST offset transitions accurately.
 */
function zonedLocalToUtc({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  let guess = Date.UTC(year, month - 1, day, hour, minute, second);
  for (let i = 0; i < 3; i += 1) {
    const p = getZonedDateParts(new Date(guess), timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const target = Date.UTC(year, month - 1, day, hour, minute, second);
    const diff = target - asUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

function resolvePreviousMonthPeriod(nowDate, timeZone) {
  const tz = validateOrganizationTimezone(timeZone);
  const localNow = getZonedDateParts(nowDate, tz);

  let prevYear = localNow.year;
  let prevMonth = localNow.month - 1;
  if (prevMonth === 0) {
    prevMonth = 12;
    prevYear -= 1;
  }

  const periodKey = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
  const periodStart = zonedLocalToUtc(
    { year: prevYear, month: prevMonth, day: 1, hour: 0, minute: 0, second: 0 },
    tz
  );
  const currentMonthStart = zonedLocalToUtc(
    { year: localNow.year, month: localNow.month, day: 1, hour: 0, minute: 0, second: 0 },
    tz
  );
  const periodEnd = new Date(currentMonthStart.getTime() - 1);
  const scheduledRunAt = zonedLocalToUtc(
    { year: localNow.year, month: localNow.month, day: 1, hour: 8, minute: 0, second: 0 },
    tz
  );

  return {
    periodKey,
    periodStart,
    periodEnd,
    scheduledRunAt,
    isDue: nowDate.getTime() >= scheduledRunAt.getTime(),
    timezone: tz,
  };
}

function resolveExplicitPeriod(periodKey, timeZone) {
  const tz = validateOrganizationTimezone(timeZone);
  const match = /^(\d{4})-(\d{2})$/.exec(String(periodKey || '').trim());
  if (!match) {
    throw ApiError.badRequest('periodKey must be formatted as YYYY-MM');
  }
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  if (month < 1 || month > 12) {
    throw ApiError.badRequest('Invalid month in periodKey');
  }

  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const periodStart = zonedLocalToUtc({ year, month, day: 1, hour: 0, minute: 0, second: 0 }, tz);
  const nextStart = zonedLocalToUtc({ year: nextYear, month: nextMonth, day: 1, hour: 0, minute: 0, second: 0 }, tz);

  return {
    periodKey: `${year}-${String(month).padStart(2, '0')}`,
    periodStart,
    periodEnd: new Date(nextStart.getTime() - 1),
    timezone: tz,
  };
}

function getLeaderGroupIds(userDoc) {
  const ids = new Set();
  if (userDoc.collectionId) {
    ids.add(String(userDoc.collectionId._id || userDoc.collectionId));
  }
  if (Array.isArray(userDoc.groupMemberships)) {
    for (const m of userDoc.groupMemberships) {
      const cid = m?.collectionId?._id || m?.collectionId;
      if (cid) ids.add(String(cid));
    }
  }
  return Array.from(ids);
}

async function gatherMonthlyMetrics({ organizationId, groupIds = null, periodStart, periodEnd }) {
  const dateFilter = { $gte: periodStart, $lte: periodEnd };
  const sosFilter = { organizationId, createdAt: dateFilter };
  const checkInFilter = { organizationId, createdAt: dateFilter };

  let scopedUserIds = null;
  if (Array.isArray(groupIds) && groupIds.length > 0) {
    const groupUsers = await User.find({
      organizationId,
      deletedAt: null,
      $or: [
        { collectionId: { $in: groupIds } },
        { 'groupMemberships.collectionId': { $in: groupIds } },
      ],
    })
      .select('_id')
      .lean();
    scopedUserIds = groupUsers.map((u) => u._id);
    sosFilter.userId = { $in: scopedUserIds };
    checkInFilter.userId = { $in: scopedUserIds };
  }

  const [sosRecords, checkInRecords, notifCount] = await Promise.all([
    Sos.find(sosFilter)
      .populate('userId', 'username email collectionId')
      .sort({ createdAt: -1 })
      .lean(),
    CheckIn.find(checkInFilter)
      .populate('userId', 'username email collectionId')
      .sort({ createdAt: -1 })
      .lean(),
    Notification.countDocuments({
      organizationId,
      createdAt: dateFilter,
      ...(scopedUserIds ? { recipientUserId: { $in: scopedUserIds } } : {}),
    }),
  ]);

  let primarySos = 0;
  let assistantSos = 0;
  let yellowCodeCount = 0;
  let welfareCheckCount = 0;
  let responseSumMs = 0;
  let responseSamples = 0;

  for (const s of sosRecords) {
    const t = s.type || SOS_TYPES.PRIMARY;
    if (t === SOS_TYPES.ASSISTANT) assistantSos += 1;
    else if (t === SOS_TYPES.YELLOW_CODE) yellowCodeCount += 1;
    else if (t === SOS_TYPES.WELFARE) welfareCheckCount += 1;
    else primarySos += 1;

    if (s.acknowledgedAt && s.createdAt) {
      responseSumMs += Math.max(0, new Date(s.acknowledgedAt).getTime() - new Date(s.createdAt).getTime());
      responseSamples += 1;
    }
  }

  const metricsSnapshot = {
    totalSos: sosRecords.length,
    primarySos,
    assistantSos,
    yellowCodeCount,
    welfareCheckCount,
    checkInCount: checkInRecords.length,
    notificationCount: notifCount,
    avgResponseMinutes: responseSamples > 0 ? Number((responseSumMs / responseSamples / 60000).toFixed(2)) : 0,
  };

  return { metricsSnapshot, sosRecords, checkInRecords };
}

async function buildMonthlyWorkbook({ orgName, periodKey, timezone, metricsSnapshot, groupSections }) {
  const sheets = [
    {
      name: 'Summary',
      columns: [
        { header: 'Metric', key: 'metric', width: 32 },
        { header: 'Value', key: 'value', width: 24 },
      ],
      rows: [
        { metric: 'Organization', value: orgName },
        { metric: 'Reporting Period', value: periodKey },
        { metric: 'Timezone', value: timezone },
        { metric: 'Total Incidents & Alerts', value: metricsSnapshot.totalSos },
        { metric: 'Primary SOS', value: metricsSnapshot.primarySos },
        { metric: 'Assistant SOS', value: metricsSnapshot.assistantSos },
        { metric: 'Assistance (Non-emergency)', value: metricsSnapshot.assistantSos },
        { metric: 'Yellow Code', value: metricsSnapshot.yellowCodeCount },
        { metric: 'Welfare Check', value: metricsSnapshot.welfareCheckCount },
        { metric: 'Check-Ins', value: metricsSnapshot.checkInCount },
        { metric: 'Notifications', value: metricsSnapshot.notificationCount },
        { metric: 'Avg Response Time (min)', value: metricsSnapshot.avgResponseMinutes },
      ],
    },
  ];

  for (const section of groupSections) {
    sheets.push({
      name: section.groupName,
      columns: [
        { header: 'Record Type', key: 'recordType', width: 18 },
        { header: 'User', key: 'username', width: 24 },
        { header: 'Status', key: 'status', width: 16 },
        { header: 'Created At', key: 'createdAt', width: 26 },
        { header: 'Notes', key: 'notes', width: 36 },
      ],
      rows: section.rows,
    });
  }

  return buildWorkbookBuffer(sheets);
}

async function deliverMonthlyReport({ report, recipientEmail, orgName, workbookBuffer }) {
  report.deliveryAttempts = (report.deliveryAttempts || 0) + 1;
  try {
    if (report.recipientUserId) {
      await Notification.create({
        recipientUserId: report.recipientUserId,
        organizationId: report.organizationId,
        category: 'general',
        title: `Monthly Safety Report Ready (${report.periodKey})`,
        body: `Your consolidated monthly report for ${orgName} (${report.periodKey}) has been generated and is ready to download.`,
      });
    }

    if (!recipientEmail) {
      report.deliveryStatus = MONTHLY_DELIVERY_STATUS.UNSUPPORTED;
      report.lastDeliveryError = 'No recipient email configured for report delivery';
      await report.save();
      return report;
    }

    const template = monthlyReportTemplate({
      organizationName: orgName,
      periodKey: report.periodKey,
      timezone: report.timezone,
      metricsSnapshot: report.metricsSnapshot,
    });

    const tracked = await emailService.sendTrackedEmail({
      organizationId: report.organizationId,
      category: EMAIL_CATEGORIES.MONTHLY_REPORT,
      recipientUserId: report.recipientUserId,
      recipientEmail,
      subject: template.subject,
      body: template.body,
      html: template.html,
      attachments: [
        {
          filename: report.fileName || `dotsos-${report.periodKey}.xlsx`,
          content: workbookBuffer,
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
      ],
    });

    if (tracked?.status === 'sent') {
      report.deliveryStatus = MONTHLY_DELIVERY_STATUS.SENT;
      report.deliveredAt = new Date();
      report.lastDeliveryError = null;
    } else if (tracked?.status === 'unsupported') {
      report.deliveryStatus = MONTHLY_DELIVERY_STATUS.UNSUPPORTED;
      report.lastDeliveryError = tracked?.error || 'Email provider is not configured';
    } else {
      report.deliveryStatus = MONTHLY_DELIVERY_STATUS.FAILED;
      report.lastDeliveryError = tracked?.error || 'Email delivery failed';
    }
  } catch (err) {
    // Email failure is recorded independently and NEVER invalidates the generated report.
    report.deliveryStatus = MONTHLY_DELIVERY_STATUS.FAILED;
    report.lastDeliveryError = err.message || 'Email delivery failed';
  }

  await report.save();
  return report;
}

async function readStorageBuffer(storageRef) {
  const stream = await storageProvider.readStream(storageRef);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function generateOrGetMonthlyReport({
  organization,
  period,
  scopeType,
  recipientUser = null,
  groupIds = [],
  actorUser = null,
  forceRetryFailed = false,
}) {
  const recipientUserId = recipientUser ? recipientUser._id : null;
  const existing = await MonthlyReport.findOne({
    organizationId: organization._id,
    periodKey: period.periodKey,
    scopeType,
    recipientUserId,
  });

  if (existing && existing.status === MONTHLY_REPORT_STATUS.GENERATED) {
    return { report: existing, created: false };
  }
  if (existing && existing.status === MONTHLY_REPORT_STATUS.GENERATING) {
    return { report: existing, created: false };
  }
  if (existing && existing.status === MONTHLY_REPORT_STATUS.FAILED && !forceRetryFailed) {
    return { report: existing, created: false };
  }

  const report = existing || await MonthlyReport.create({
    organizationId: organization._id,
    periodKey: period.periodKey,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    timezone: period.timezone,
    scopeType,
    recipientUserId,
    groupIds,
    status: MONTHLY_REPORT_STATUS.GENERATING,
    createdBy: actorUser ? actorUser._id : null,
  });

  report.status = MONTHLY_REPORT_STATUS.GENERATING;
  report.errorMessage = null;
  await report.save();

  try {
    const groups = await Collection.find({
      organizationId: organization._id,
      ...(groupIds.length > 0 ? { _id: { $in: groupIds } } : {}),
      pendingDeletion: { $ne: true },
    }).lean();

    const { metricsSnapshot, sosRecords, checkInRecords } = await gatherMonthlyMetrics({
      organizationId: organization._id,
      groupIds,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
    });

    const groupSections = groups.map((group) => {
      const gId = String(group._id);
      const rows = [];
      for (const s of sosRecords) {
        if (String(s.userId?.collectionId || '') === gId || groupIds.length === 0) {
          rows.push({
            recordType: s.type || 'primary',
            username: s.userId?.username || 'Unknown',
            status: s.status,
            createdAt: new Date(s.createdAt).toISOString(),
            notes: s.notes || '',
          });
        }
      }
      for (const c of checkInRecords) {
        if (String(c.userId?.collectionId || '') === gId || groupIds.length === 0) {
          rows.push({
            recordType: 'check_in',
            username: c.userId?.username || 'Unknown',
            status: c.status,
            createdAt: new Date(c.createdAt).toISOString(),
            notes: c.locationName || '',
          });
        }
      }
      return { groupName: group.name, rows };
    });

    const fileName = `dotsos-${organization.code}-${period.periodKey}-${scopeType}.xlsx`;
    const workbookBuffer = await buildMonthlyWorkbook({
      orgName: organization.name,
      periodKey: period.periodKey,
      timezone: period.timezone,
      metricsSnapshot,
      groupSections,
    });

    const storageRef = await storageProvider.store({
      buffer: workbookBuffer,
      folder: `organizations/${organization._id}/reports/monthly`,
      originalFilename: fileName,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    report.status = MONTHLY_REPORT_STATUS.GENERATED;
    report.storageRef = storageRef;
    report.fileName = fileName;
    report.fileSizeBytes = workbookBuffer.length;
    report.generatedAt = new Date();
    report.metricsSnapshot = metricsSnapshot;
    await report.save();

    const recipientEmail = recipientUser?.email || organization.contactEmail || '';
    await deliverMonthlyReport({
      report,
      recipientEmail,
      orgName: organization.name,
      workbookBuffer,
    });

    return { report, created: true };
  } catch (err) {
    report.status = MONTHLY_REPORT_STATUS.FAILED;
    report.errorMessage = err.message || 'Monthly report generation failed';
    await report.save();
    return { report, created: !existing };
  }
}

async function runScheduledMonthlyReports(nowDate = new Date()) {
  const orgs = await Organization.find({ status: ORGANIZATION_STATUS.ACTIVE }).lean();
  const summary = { processedOrgs: 0, generated: 0, skipped: 0, errors: [] };

  for (const org of orgs) {
    summary.processedOrgs += 1;
    let period;
    try {
      period = resolvePreviousMonthPeriod(nowDate, org.timezone);
    } catch (err) {
      summary.errors.push({ organizationId: String(org._id), error: err.message });
      continue;
    }

    if (!period.isDue) {
      summary.skipped += 1;
      continue;
    }

    const orgRes = await generateOrGetMonthlyReport({
      organization: org,
      period,
      scopeType: MONTHLY_SCOPE_TYPES.ORGANIZATION,
      recipientUser: null,
      groupIds: [],
    });
    if (orgRes.created && orgRes.report.status === MONTHLY_REPORT_STATUS.GENERATED) {
      summary.generated += 1;
    }

    const leaders = await User.find({
      organizationId: org._id,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      deletedAt: null,
    }).lean();

    for (const leader of leaders) {
      const groupIds = getLeaderGroupIds(leader);
      if (groupIds.length === 0) continue;
      const leaderRes = await generateOrGetMonthlyReport({
        organization: org,
        period,
        scopeType: MONTHLY_SCOPE_TYPES.LEADER_GROUP,
        recipientUser: leader,
        groupIds,
      });
      if (leaderRes.created && leaderRes.report.status === MONTHLY_REPORT_STATUS.GENERATED) {
        summary.generated += 1;
      }
    }
  }

  return summary;
}

async function triggerManualMonthlyReport({ organizationId, periodKey }, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can generate monthly reports');
  }
  const targetOrgId = reqUser.role === ROLES.ADMIN ? (organizationId || reqUser.organizationId) : reqUser.organizationId;
  if (!targetOrgId || !mongoose.Types.ObjectId.isValid(targetOrgId)) {
    throw ApiError.badRequest('Valid organizationId is required');
  }
  if (reqUser.role === ROLES.PEOPLE_LEADER && organizationId && String(organizationId) !== String(reqUser.organizationId)) {
    throw ApiError.forbidden('Cross-organization monthly report access denied');
  }

  const org = await Organization.findById(targetOrgId).lean();
  if (!org) throw ApiError.notFound('Organization not found');

  const tz = validateOrganizationTimezone(org.timezone);
  const period = periodKey
    ? resolveExplicitPeriod(periodKey, tz)
    : resolvePreviousMonthPeriod(new Date(), tz);

  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const groupIds = getLeaderGroupIds(reqUser);
    if (groupIds.length === 0) {
      throw ApiError.forbidden('People Leader has no assigned groups for monthly reporting');
    }
    const { report } = await generateOrGetMonthlyReport({
      organization: org,
      period,
      scopeType: MONTHLY_SCOPE_TYPES.LEADER_GROUP,
      recipientUser: reqUser,
      groupIds,
      actorUser: reqUser,
      forceRetryFailed: true,
    });
    return report.toJSON();
  }

  const { report } = await generateOrGetMonthlyReport({
    organization: org,
    period,
    scopeType: MONTHLY_SCOPE_TYPES.ORGANIZATION,
    recipientUser: null,
    groupIds: [],
    actorUser: reqUser,
    forceRetryFailed: true,
  });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: org._id,
    action: 'monthly_report.generate',
    targetResource: 'MonthlyReport',
    targetId: report._id,
    outcome: report.status === MONTHLY_REPORT_STATUS.GENERATED ? 'success' : 'failure',
    metadata: { periodKey: period.periodKey, status: report.status, deliveryStatus: report.deliveryStatus },
  });

  return report.toJSON();
}

async function listMonthlyReports(query = {}, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can view monthly reports');
  }

  const scope = resolveTenantScope(reqUser, query.organizationId);
  const filter = { ...buildOrganizationFilter(scope) };
  if (query.periodKey) filter.periodKey = String(query.periodKey).trim();
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    filter.scopeType = MONTHLY_SCOPE_TYPES.LEADER_GROUP;
    filter.recipientUserId = reqUser._id;
  }

  const { page, limit, skip } = parsePagination(query, { defaultLimit: 25, maxLimit: 100 });
  const [items, total] = await Promise.all([
    MonthlyReport.find(filter)
      .populate('organizationId', 'name code timezone')
      .sort({ periodKey: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    MonthlyReport.countDocuments(filter),
  ]);

  return {
    reports: items.map((r) => ({
      ...r,
      id: String(r._id),
      organizationName: r.organizationId?.name || '',
    })),
    meta: buildPaginationMeta(total, page, limit),
  };
}

async function getAuthorizedMonthlyReport(reportId, reqUser) {
  if (!mongoose.Types.ObjectId.isValid(reportId)) {
    throw ApiError.badRequest('Invalid monthly report ID');
  }
  const report = await MonthlyReport.findById(reportId);
  if (!report) throw ApiError.notFound('Monthly report not found');

  if (reqUser.role === ROLES.ADMIN) return report;
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (String(report.organizationId) !== String(reqUser.organizationId)) {
      throw ApiError.forbidden('Cross-organization monthly report access denied');
    }
    if (String(report.recipientUserId || '') !== String(reqUser._id)) {
      throw ApiError.forbidden('You can only access your own group-scoped monthly reports');
    }
    return report;
  }
  throw ApiError.forbidden('Not authorized to access monthly reports');
}

async function downloadMonthlyReportBuffer(reportId, reqUser) {
  const report = await getAuthorizedMonthlyReport(reportId, reqUser);
  if (report.status !== MONTHLY_REPORT_STATUS.GENERATED || !report.storageRef) {
    throw ApiError.badRequest('Monthly report file is not available');
  }
  const fileBuffer = await readStorageBuffer(report.storageRef);
  return {
    buffer: fileBuffer,
    fileName: report.fileName || `dotsos-${report.periodKey}.xlsx`,
  };
}

async function retryMonthlyReportDelivery(reportId, reqUser) {
  const report = await getAuthorizedMonthlyReport(reportId, reqUser);
  if (report.status !== MONTHLY_REPORT_STATUS.GENERATED || !report.storageRef) {
    throw ApiError.badRequest('Cannot retry email delivery before report file is generated');
  }
  const org = await Organization.findById(report.organizationId).lean();
  const recipientUser = report.recipientUserId ? await User.findById(report.recipientUserId).lean() : null;
  const recipientEmail = recipientUser?.email || org?.contactEmail || '';
  const workbookBuffer = await readStorageBuffer(report.storageRef);

  await deliverMonthlyReport({
    report,
    recipientEmail,
    orgName: org?.name || 'dot SOS',
    workbookBuffer,
  });

  return report.toJSON();
}

module.exports = {
  validateOrganizationTimezone,
  resolvePreviousMonthPeriod,
  resolveExplicitPeriod,
  runScheduledMonthlyReports,
  triggerManualMonthlyReport,
  listMonthlyReports,
  downloadMonthlyReportBuffer,
  retryMonthlyReportDelivery,
};
