const mongoose = require('mongoose');
const Sos = require('../sos/sos.model');
const User = require('../users/user.model');
const Collection = require('../collections/collection.model');
const Notification = require('../notifications/notification.model');
const Device = require('../devices/device.model');
const DeletionRequest = require('../deletions/deletionRequest.model');
const Organization = require('../organizations/organization.model');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { SOS_TYPES } = require('../../constants/sosConstants');
const { resolveTenantScope, buildOrganizationFilter } = require('../../utils/tenantScope');
const { parseDateInput, getStartOfDay, getEndOfDay, formatDateOnly } = require('../sos/reportDate.util');
const { sanitizeExcelCell } = require('../excel/excel.util');

const REPORT_CATEGORIES = Object.freeze([
  'dashboard',
  'organizations',
  'users',
  'groups',
  'people_leaders',
  'primary_sos',
  'assistant_sos',
  'yellow_code',
  'welfare_check',
  'check_in_out',
  'notifications',
  'devices',
  'deleted_data',
]);

const USER_ALLOWED_CATEGORIES = new Set([
  'dashboard',
  'primary_sos',
  'yellow_code',
  'welfare_check',
  'check_in_out',
  'notifications',
]);

/**
 * Exact 5-case date filter behaviour:
 * - Empty + Empty: all available records
 * - From + Empty: From date through current date
 * - Empty + To: all history through To date
 * - From + To: inclusive between both dates
 * - Same + Same: records from that date only (00:00:00.000 - 23:59:59.999)
 */
function resolveExactDateFilter(fromInput, toInput) {
  const hasFrom = Boolean(fromInput && String(fromInput).trim());
  const hasTo = Boolean(toInput && String(toInput).trim());

  if (!hasFrom && !hasTo) {
    return { startDate: null, endDate: null, label: 'All available records' };
  }

  const fromParsed = hasFrom ? parseDateInput(fromInput) : null;
  const toParsed = hasTo ? parseDateInput(toInput) : null;

  if (hasFrom && !fromParsed) {
    throw ApiError.badRequest('Invalid fromDate');
  }
  if (hasTo && !toParsed) {
    throw ApiError.badRequest('Invalid toDate');
  }

  if (hasFrom && !hasTo) {
    const startDate = getStartOfDay(fromParsed);
    const endDate = getEndOfDay(new Date());
    return {
      startDate,
      endDate,
      label: `From ${formatDateOnly(startDate)} through ${formatDateOnly(endDate)}`,
    };
  }

  if (!hasFrom && hasTo) {
    const endDate = getEndOfDay(toParsed);
    return {
      startDate: null,
      endDate,
      label: `All history through ${formatDateOnly(endDate)}`,
    };
  }

  const startDate = getStartOfDay(fromParsed);
  const endDate = getEndOfDay(toParsed);
  if (startDate > endDate) {
    throw ApiError.badRequest('From Date cannot be after To Date');
  }
  const sameDay = formatDateOnly(startDate) === formatDateOnly(endDate);
  return {
    startDate,
    endDate,
    label: sameDay
      ? `${formatDateOnly(startDate)} only`
      : `${formatDateOnly(startDate)} to ${formatDateOnly(endDate)}`,
  };
}

function buildCreatedAtRange(dateFilter, fieldName = 'createdAt') {
  if (!dateFilter.startDate && !dateFilter.endDate) return null;
  const range = {};
  if (dateFilter.startDate) range.$gte = dateFilter.startDate;
  if (dateFilter.endDate) range.$lte = dateFilter.endDate;
  return { [fieldName]: range };
}

function getLeaderPermittedCollectionIds(reqUser) {
  const ids = new Set();
  if (reqUser.collectionId) {
    ids.add(String(reqUser.collectionId._id || reqUser.collectionId));
  }
  if (Array.isArray(reqUser.groupMemberships)) {
    for (const m of reqUser.groupMemberships) {
      const cid = m?.collectionId?._id || m?.collectionId;
      if (cid) ids.add(String(cid));
    }
  }
  return Array.from(ids);
}

function parseSelectedIds(idsParam) {
  if (!idsParam) return null;
  const raw = Array.isArray(idsParam) ? idsParam : String(idsParam).split(',');
  const valid = raw.map((s) => String(s).trim()).filter((s) => mongoose.Types.ObjectId.isValid(s));
  return valid.length ? valid : null;
}

function assertCategoryAuthorized(category, reqUser) {
  if (!REPORT_CATEGORIES.includes(category)) {
    throw ApiError.badRequest(`Unsupported report category: ${category}`);
  }
  if (reqUser.role === ROLES.ADMIN) return;
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (category === 'devices' || category === 'deleted_data' || category === 'organizations') {
      throw ApiError.forbidden('Only Super Admin can generate this report category');
    }
    return;
  }
  if (!USER_ALLOWED_CATEGORIES.has(category)) {
    throw ApiError.forbidden('You do not have permission to access this report category');
  }
}

async function generateReport(query = {}, reqUser) {
  const category = String(query.category || 'dashboard').trim();
  assertCategoryAuthorized(category, reqUser);

  const dateFilter = resolveExactDateFilter(query.fromDate || query.startDate, query.toDate || query.endDate);
  const selectedIds = parseSelectedIds(query.ids);
  const isAdmin = reqUser.role === ROLES.ADMIN;
  const isLeader = reqUser.role === ROLES.PEOPLE_LEADER;
  const permittedCollectionIds = isLeader ? getLeaderPermittedCollectionIds(reqUser) : [];

  const orgScope = resolveTenantScope(reqUser, query.organizationId);
  const orgFilter = buildOrganizationFilter(orgScope);

  const applyScope = (filter, { userField = 'userId', collectionField = 'collectionId', includeOrg = true } = {}) => {
    if (includeOrg) {
      Object.assign(filter, orgFilter);
    }
    if (!isAdmin && !isLeader) {
      filter[userField] = reqUser.id;
    } else if (isLeader) {
      if (collectionField) {
        if (query.groupId && permittedCollectionIds.includes(String(query.groupId))) {
          filter[collectionField] = query.groupId;
        } else if (query.groupId && !permittedCollectionIds.includes(String(query.groupId))) {
          filter[collectionField] = { $in: [] };
        } else {
          filter[collectionField] = { $in: permittedCollectionIds };
        }
      }
      if (query.userId) filter[userField] = query.userId;
    } else {
      if (query.groupId && collectionField) filter[collectionField] = query.groupId;
      if (query.userId) filter[userField] = query.userId;
    }
    if (selectedIds) {
      filter._id = { $in: selectedIds };
    }
    return filter;
  };

  let records = [];
  let summary = {};

  if (category === 'primary_sos' || category === 'assistant_sos') {
    const incidentType = category === 'assistant_sos' ? SOS_TYPES.ASSISTANT : SOS_TYPES.PRIMARY;
    const filter = { incidentType };
    Object.assign(filter, buildCreatedAtRange(dateFilter, 'createdAt') || {});
    applyScope(filter);
    if (query.status && query.status !== 'all') filter.status = query.status;

    const docs = await Sos.find(filter)
      .populate('userId', 'username email mobileNumber')
      .populate('collectionId', 'name type')
      .sort({ createdAt: -1 })
      .lean();

    records = docs.map((d) => ({
      id: String(d._id),
      incidentType: d.incidentType || SOS_TYPES.PRIMARY,
      status: d.status,
      userName: d.userId?.username || 'Unknown',
      userEmail: d.userId?.email || '',
      groupName: d.collectionId?.name || 'Unassigned',
      latitude: d.location?.latitude ?? null,
      longitude: d.location?.longitude ?? null,
      createdAt: d.createdAt,
    }));
    summary = {
      totalRecords: records.length,
      active: records.filter((r) => r.status === 'active').length,
      deactivated: records.filter((r) => r.status === 'deactivated').length,
    };
  } else if (category === 'organizations') {
    const filter = {
      isDeleted: { $ne: true },
      deletedAt: null,
      isReservedAdmin: { $ne: true },
    };
    if (orgScope && orgScope !== 'ALL') {
      filter._id = orgScope;
    }
    Object.assign(filter, buildCreatedAtRange(dateFilter, 'createdAt') || {});
    if (query.status && query.status !== 'all') {
      filter.status = query.status;
    }
    if (selectedIds) {
      filter._id = { $in: selectedIds };
    }

    const docs = await Organization.find(filter)
      .sort({ createdAt: -1 })
      .lean();

    records = docs.map((o) => ({
      id: String(o._id),
      name: o.name,
      code: o.code || '',
      status: o.status || 'active',
      videoCallingEnabled: Boolean(o.features?.videoCalling?.enabled),
      locationTrackingEnabled: Boolean(o.features?.locationTracking?.enabled),
      consentManagementEnabled: Boolean(o.features?.consentManagement?.enabled),
      createdAt: o.createdAt,
    }));
    summary = {
      totalRecords: records.length,
      active: records.filter((r) => r.status === 'active').length,
      inactive: records.filter((r) => r.status !== 'active').length,
    };
  } else if (category === 'users' || category === 'people_leaders') {
    const filter = { deletedAt: null };
    Object.assign(filter, orgFilter);
    if (category === 'people_leaders') {
      filter.role = ROLES.PEOPLE_LEADER;
    }
    Object.assign(filter, buildCreatedAtRange(dateFilter, 'createdAt') || {});
    if (isLeader) {
      filter.collectionId = { $in: permittedCollectionIds };
    } else if (query.groupId) {
      filter.collectionId = query.groupId;
    }
    if (query.status && query.status !== 'all') filter.status = query.status;
    if (selectedIds) filter._id = { $in: selectedIds };

    const docs = await User.find(filter)
      .populate('collectionId', 'name type')
      .sort({ createdAt: -1 })
      .lean();

    records = docs.map((u) => ({
      id: String(u._id),
      username: u.username,
      email: u.email,
      mobileNumber: u.mobileNumber,
      role: u.role,
      status: u.status,
      groupName: u.collectionId?.name || 'Unassigned',
      createdAt: u.createdAt,
    }));
    summary = {
      totalRecords: records.length,
      active: records.filter((r) => r.status === 'active').length,
    };
  } else if (category === 'groups') {
    const filter = {...orgFilter};
    Object.assign(filter, buildCreatedAtRange(dateFilter, 'createdAt') || {});
    if (isLeader) {
      filter._id = { $in: permittedCollectionIds };
    }
    if (selectedIds) filter._id = { $in: selectedIds };

    const docs = await Collection.find(filter).sort({ createdAt: -1 }).lean();
    records = docs.map((g) => ({
      id: String(g._id),
      name: g.name,
      type: g.type,
      emergencyCallNumber: g.emergencyCallNumber,
      isWelfareCheckGroup: Boolean(g.isWelfareCheckGroup),
      createdAt: g.createdAt,
    }));
    summary = { totalRecords: records.length };
  } else if (category === 'notifications') {
    const filter = {};
    Object.assign(filter, buildCreatedAtRange(dateFilter, 'createdAt') || {});
    applyScope(filter, { userField: 'recipientUserId', collectionField: null });
    if (query.status && query.status !== 'all') filter.deliveryStatus = query.status;

    const docs = await Notification.find(filter)
      .populate('recipientUserId', 'username email')
      .sort({ createdAt: -1 })
      .lean();

    records = docs.map((n) => ({
      id: String(n._id),
      category: n.category || 'sos',
      title: n.title,
      body: n.body,
      recipientName: n.recipientUserId?.username || 'Unknown',
      deliveryStatus: n.deliveryStatus || (n.isRead ? 'read' : 'sent'),
      isRead: Boolean(n.isRead),
      acknowledgedAt: n.acknowledgedAt || null,
      createdAt: n.createdAt,
    }));
    summary = {
      totalRecords: records.length,
      readCount: records.filter((r) => r.isRead).length,
      acknowledgedCount: records.filter((r) => Boolean(r.acknowledgedAt)).length,
    };
  } else if (category === 'devices') {
    const filter = {...orgFilter};
    Object.assign(filter, buildCreatedAtRange(dateFilter, 'lastLoginAt') || {});
    if (query.status && query.status !== 'all') filter.status = query.status;
    if (selectedIds) filter._id = { $in: selectedIds };

    const docs = await Device.find(filter)
      .populate('organizationId', 'name')
      .sort({ lastLoginAt: -1 })
      .lean();
    records = docs.map((d) => ({
      id: String(d._id),
      deviceId: d.deviceId,
      model: d.model,
      manufacturer: d.manufacturer,
      osVersion: d.osVersion,
      status: d.status,
      lastUserName: d.lastUserName,
      lastUserEmail: d.lastUserEmail,
      lastLoginAt: d.lastLoginAt,
      createdAt: d.createdAt,
    }));
    summary = {
      totalRecords: records.length,
      active: records.filter((r) => r.status === 'active').length,
      blocked: records.filter((r) => r.status === 'blocked').length,
    };
  } else if (category === 'check_in_out') {
    const CheckIn = mongoose.models.CheckIn;
    if (CheckIn) {
      const filter = {};
      Object.assign(filter, buildCreatedAtRange(dateFilter, 'checkInAt') || {});
      applyScope(filter);
      const docs = await CheckIn.find(filter)
        .populate('userId', 'username email')
        .populate('collectionId', 'name')
        .sort({ checkInAt: -1 })
        .lean();
      records = docs.map((c) => ({
        id: String(c._id),
        userName: c.userId?.username || 'Unknown',
        groupName: c.collectionId?.name || 'Unassigned',
        status: c.status,
        checkInAt: c.checkInAt,
        checkOutAt: c.checkOutAt || null,
        durationMinutes: c.durationMinutes ?? null,
        checkInAddress: c.checkInLocation?.address || 'Unavailable',
        checkOutAddress: c.checkOutLocation?.address || 'Unavailable',
      }));
    }
    summary = { totalRecords: records.length };
  } else if (category === 'welfare_check') {
    const WelfareCheckCycle = mongoose.models.WelfareCheckCycle;
    if (WelfareCheckCycle) {
      const filter = {};
      Object.assign(filter, buildCreatedAtRange(dateFilter, 'createdAt') || {});
      applyScope(filter);
      const docs = await WelfareCheckCycle.find(filter)
        .populate('userId', 'username email')
        .populate('collectionId', 'name')
        .sort({ createdAt: -1 })
        .lean();
      records = docs.map((w) => ({
        id: String(w._id),
        userName: w.userId?.username || 'Unknown',
        groupName: w.collectionId?.name || 'Unassigned',
        responseStatus: w.responseStatus,
        firstReminderStatus: w.firstReminderStatus,
        secondReminderStatus: w.secondReminderStatus,
        escalatedToSos: Boolean(w.escalatedSosId),
        createdAt: w.createdAt,
      }));
    }
    summary = { totalRecords: records.length };
  } else if (category === 'yellow_code') {
    const YellowCode = mongoose.models.YellowCode;
    if (YellowCode) {
      const filter = {};
      Object.assign(filter, buildCreatedAtRange(dateFilter, 'createdAt') || {});
      applyScope(filter, { userField: 'createdBy', collectionField: 'collectionId' });
      const docs = await YellowCode.find(filter)
        .populate('createdBy', 'username email')
        .populate('collectionId', 'name')
        .sort({ createdAt: -1 })
        .lean();
      records = docs.map((y) => ({
        id: String(y._id),
        creatorName: y.createdBy?.username || 'Unknown',
        groupName: y.collectionId?.name || 'Unassigned',
        riskLevel: y.riskLevel,
        notes: y.notes,
        address: y.address,
        status: y.status,
        createdAt: y.createdAt,
      }));
    }
    summary = { totalRecords: records.length };
  } else if (category === 'deleted_data') {
    const filter = {};
    Object.assign(filter, buildCreatedAtRange(dateFilter, 'createdAt') || {});
    applyScope(filter, { userField: 'requesterId', collectionField: null });
    if (query.status && query.status !== 'all') filter.status = query.status;
    const docs = await DeletionRequest.find(filter)
      .populate('organizationId', 'name code')
      .populate('requesterId', 'username email')
      .populate('reviewedBy', 'username email')
      .sort({ createdAt: -1 })
      .lean();
    records = docs.map((d) => ({
      id: String(d._id),
      recordType: d.recordType,
      recordId: String(d.recordId),
      recordLabel: d.recordLabel,
      organizationName: d.organizationId?.name || 'Unassigned',
      requesterName: d.requesterId?.username || d.requesterName || 'Unknown',
      reason: d.reason,
      status: d.status,
      reviewedBy: d.reviewedBy?.username || d.reviewedByName || '',
      reviewedAt: d.reviewedAt || null,
      createdAt: d.createdAt,
    }));
    summary = {
      totalRecords: records.length,
      pendingApproval: records.filter((r) => r.status === 'pending_approval').length,
      permanentlyDeleted: records.filter((r) => r.status === 'permanently_deleted').length,
      restored: records.filter((r) => r.status === 'restored').length,
      rejected: records.filter((r) => r.status === 'rejected').length,
      failed: records.filter((r) => r.status === 'deletion_failed').length,
    };
  } else {
    // dashboard summary report
    const sosFilter = {};
    Object.assign(sosFilter, buildCreatedAtRange(dateFilter, 'createdAt') || {});
    applyScope(sosFilter);
    const docs = await Sos.find(sosFilter)
      .populate('userId', 'username email')
      .populate('collectionId', 'name')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    records = docs.map((d) => ({
      id: String(d._id),
      incidentType: d.incidentType || SOS_TYPES.PRIMARY,
      status: d.status,
      userName: d.userId?.username || 'Unknown',
      groupName: d.collectionId?.name || 'Unassigned',
      createdAt: d.createdAt,
    }));
    summary = {
      totalRecords: records.length,
      primarySosCount: records.filter((r) => r.incidentType === SOS_TYPES.PRIMARY).length,
      assistantSosCount: records.filter((r) => r.incidentType === SOS_TYPES.ASSISTANT).length,
    };
  }

  return {
    reportMeta: {
      category,
      dateLabel: dateFilter.label,
      startDate: dateFilter.startDate,
      endDate: dateFilter.endDate,
      generatedAt: new Date().toISOString(),
      generatedBy: {
        id: String(reqUser.id || reqUser._id),
        username: reqUser.username,
        role: reqUser.role,
      },
      summary,
    },
    records,
  };
}

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const rawValue = typeof value === 'object' ? JSON.stringify(value) : value;
  const safeValue = typeof rawValue === 'string' ? sanitizeExcelCell(rawValue) : rawValue;
  const str = String(safeValue);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvBuffer(report) {
  const rows = report.records || [];
  if (!rows.length) {
    return Buffer.from('\uFEFFMessage\nNo records matched the selected filters.\n', 'utf8');
  }
  const headers = Object.keys(rows[0]);
  const lines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => headers.map((h) => escapeCsvCell(row[h])).join(',')),
  ];
  return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

function escapePdfText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, ' ');
}

function buildPdfBuffer(report) {
  const meta = report.reportMeta || {};
  const rows = (report.records || []).slice(0, 40);
  const lines = [
    `dot SOS Report - ${String(meta.category || '').toUpperCase()}`,
    `Range: ${meta.dateLabel || 'All'}`,
    `Generated: ${meta.generatedAt || new Date().toISOString()}`,
    `Total Records: ${(report.records || []).length}`,
    '------------------------------------------------------------',
    ...rows.map((r, idx) => {
      const summaryLine = Object.entries(r)
        .slice(0, 4)
        .map(([k, v]) => `${k}=${v ?? '-'}`)
        .join(' | ');
      return `${idx + 1}. ${summaryLine}`.slice(0, 95);
    }),
  ];

  const textOps = lines
    .map((line, idx) => {
      const y = 760 - idx * 14;
      if (y < 40) return '';
      return `BT /F1 10 Tf 40 ${y} Td (${escapePdfText(line)}) Tj ET`;
    })
    .filter(Boolean)
    .join('\n');

  const contentStream = textOps;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${Buffer.byteLength(contentStream, 'utf8')} >> stream\n${contentStream}\nendstream endobj`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${obj}\n`;
  }
  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

module.exports = {
  REPORT_CATEGORIES,
  resolveExactDateFilter,
  generateReport,
  buildCsvBuffer,
  buildPdfBuffer,
};

