const mongoose = require('mongoose');
const Organization = require('../organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../organizations/organization.model');
const Collection = require('../collections/collection.model');
const User = require('../users/user.model');
const Sos = require('../sos/sos.model');
const CheckIn = require('../checkins/checkIn.model');
const WelfareCheckCycle = require('../welfare/welfareCycle.model');
const YellowCode = require('../yellowcode/yellowCode.model');
const Agreement = require('../consents/agreement.model');
const ConsentRecord = require('../consents/consentRecord.model');
const AppAccessException = require('../consents/appAccessException.model');
const AuditLog = require('../audit/auditLog.model');
const Notification = require('../notifications/notification.model');
const ApiError = require('../../utils/ApiError');
const escapeRegex = require('../../utils/escapeRegex');
const { ROLES } = require('../../constants/roles');
const { SOS_TYPES, USER_STATUS } = require('../../constants/sosConstants');
const { resolveTenantScope, buildOrganizationFilter } = require('../../utils/tenantScope');
const { resolveExactDateFilter } = require('./report.service');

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

function resolveDateRangeFromQuery(query = {}) {
  if (query.fromDate || query.startDate || query.toDate || query.endDate) {
    return resolveExactDateFilter(query.fromDate || query.startDate, query.toDate || query.endDate);
  }
  const preset = String(query.preset || '').trim().toLowerCase();
  if (!preset || preset === 'all') {
    return { startDate: null, endDate: null, label: 'All available records' };
  }
  const daysMap = { '7d': 7, '30d': 30, '90d': 90, '12m': 365 };
  const days = daysMap[preset];
  if (!days) {
    throw ApiError.badRequest('Invalid preset. Supported values: 7d, 30d, 90d, 12m, all');
  }
  const endDate = new Date();
  const startDate = new Date(endDate.getTime() - days * 24 * 60 * 60 * 1000);
  return { startDate, endDate, label: preset === '12m' ? 'Last 12 months' : `Last ${days} days` };
}

function computeTrendDelta(currentCount, previousCount) {
  const current = Number(currentCount) || 0;
  const previous = Number(previousCount) || 0;
  if (previous <= 0) {
    return {
      currentCount: current,
      previousCount: previous,
      trendDirection: current > 0 ? 'up' : 'flat',
      percentChange: null,
    };
  }
  const diff = current - previous;
  const percentChange = Math.round((diff / previous) * 100);
  return {
    currentCount: current,
    previousCount: previous,
    trendDirection: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat',
    percentChange,
  };
}

function buildRecentMonthKeys(count = 6, endDate = new Date()) {
  const keys = [];
  const base = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), 1));
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() - i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return keys;
}

async function getDashboardAnalytics(query = {}, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Dashboard analytics are restricted to Super Admin and People Leaders');
  }

  const isAdmin = reqUser.role === ROLES.ADMIN;
  const orgScope = resolveTenantScope(reqUser, query.organizationId);
  const orgFilter = buildOrganizationFilter(orgScope);
  const dateRange = resolveDateRangeFromQuery(query);
  const createdRange = {};
  if (dateRange.startDate) createdRange.$gte = dateRange.startDate;
  if (dateRange.endDate) createdRange.$lte = dateRange.endDate;
  const hasDateRange = Object.keys(createdRange).length > 0;

  // User scope: People Leaders see organisation-wide Users, People Leaders & Groups in their authorised organisation
  const baseUserFilter = {
    ...orgFilter,
    deletedAt: null,
    pendingDeletion: { $ne: true },
  };

  const groupFilter = {
    ...orgFilter,
    pendingDeletion: { $ne: true },
  };

  // Organization summary (Super Admin only)
  let organizationsSummary = null;
  if (isAdmin) {
    const enforixExclude = {
      name: { $not: /^enforix$/i },
      code: { $not: /^enforix$/i },
      isReservedAdmin: { $ne: true },
    };
    const orgQuery = orgScope
      ? { _id: new mongoose.Types.ObjectId(orgScope), ...enforixExclude }
      : { ...enforixExclude };
    const [totalOrganizations, activeOrganizations, activeLocationTrackingOrganizations] = await Promise.all([
      Organization.countDocuments(orgQuery),
      Organization.countDocuments({ ...orgQuery, status: ORGANIZATION_STATUS.ACTIVE }),
      Organization.countDocuments({
        ...orgQuery,
        status: ORGANIZATION_STATUS.ACTIVE,
        'features.locationTracking.enabled': true,
      }),
    ]);
    organizationsSummary = {
      total: totalOrganizations,
      active: activeOrganizations,
      inactive: Math.max(0, totalOrganizations - activeOrganizations),
      activeLocationTracking: activeLocationTrackingOrganizations,
    };
  }

  // People & Group counts (a user with groupMemberships.role 'boss'/'people leader' is counted as a People Leader, never double-counted as an ordinary User)
  const ordinaryUserMatch = {
    ...baseUserFilter,
    role: ROLES.USER,
    'groupMemberships.role': { $nin: ['boss', 'people leader'] },
  };
  const peopleLeaderMatch = {
    ...orgFilter,
    deletedAt: null,
    pendingDeletion: { $ne: true },
    $or: [
      { role: ROLES.PEOPLE_LEADER },
      { 'groupMemberships.role': { $in: ['boss', 'people leader'] } },
    ],
  };

  const [totalUsers, activeUsers, totalPeopleLeaders, totalGroups] = await Promise.all([
    User.countDocuments(ordinaryUserMatch),
    User.countDocuments({ ...ordinaryUserMatch, status: USER_STATUS.ACTIVE }),
    User.countDocuments(peopleLeaderMatch),
    Collection.countDocuments(groupFilter),
  ]);

  const sosFilter = {
    ...orgFilter,
    pendingDeletion: { $ne: true },
    ...(hasDateRange ? { createdAt: createdRange } : {}),
  };

  const checkInFilter = {
    ...orgFilter,
    pendingDeletion: { $ne: true },
    ...(hasDateRange ? { checkInAt: createdRange } : {}),
  };

  const welfareFilter = {
    ...orgFilter,
    pendingDeletion: { $ne: true },
    ...(hasDateRange ? { createdAt: createdRange } : {}),
  };

  const yellowFilter = {
    ...orgFilter,
    pendingDeletion: { $ne: true },
    ...(hasDateRange ? { createdAt: createdRange } : {}),
  };

  const aggOrgFilter = orgScope && mongoose.Types.ObjectId.isValid(String(orgScope))
    ? { organizationId: new mongoose.Types.ObjectId(String(orgScope)) }
    : orgFilter;

  const extraEntityFilter = {};
  if (query.groupId && mongoose.Types.ObjectId.isValid(String(query.groupId))) {
    extraEntityFilter.collectionId = new mongoose.Types.ObjectId(String(query.groupId));
  }
  if (query.userId && mongoose.Types.ObjectId.isValid(String(query.userId))) {
    extraEntityFilter.userId = new mongoose.Types.ObjectId(String(query.userId));
  }
  if (query.suburb && String(query.suburb).trim()) {
    const subRx = new RegExp(escapeRegex(String(query.suburb).trim()), 'i');
    extraEntityFilter['location.address'] = subRx;
  }

  const aggSosFilter = {
    ...aggOrgFilter,
    ...extraEntityFilter,
    pendingDeletion: { $ne: true },
    ...(hasDateRange ? { createdAt: createdRange } : {}),
  };

  const [
    totalSos,
    activeSos,
    deactivatedSos,
    primarySos,
    assistantSos,
    checkInTotal,
    checkInActive,
    welfareTotal,
    welfareConfirmed,
    welfareEscalated,
    yellowCodeTotal,
    yellowCodeActive,
    recentSosDocs,
    recentAuditDocs,
    topGroupAgg,
    topUserAgg,
    topLocationAgg,
  ] = await Promise.all([
    Sos.countDocuments(sosFilter),
    Sos.countDocuments({ ...sosFilter, status: 'active' }),
    Sos.countDocuments({ ...sosFilter, status: 'deactivated' }),
    Sos.countDocuments({ ...sosFilter, incidentType: { $ne: SOS_TYPES.ASSISTANT } }),
    Sos.countDocuments({ ...sosFilter, incidentType: SOS_TYPES.ASSISTANT }),
    CheckIn.countDocuments(checkInFilter),
    CheckIn.countDocuments({ ...checkInFilter, status: 'checked_in' }),
    WelfareCheckCycle.countDocuments(welfareFilter),
    WelfareCheckCycle.countDocuments({ ...welfareFilter, status: 'confirmed' }),
    WelfareCheckCycle.countDocuments({ ...welfareFilter, status: 'escalated' }),
    YellowCode.countDocuments(yellowFilter),
    YellowCode.countDocuments({ ...yellowFilter, status: 'active' }),
    Sos.find(sosFilter)
      .select('incidentType status userId collectionId organizationId createdAt')
      .populate('userId', 'username')
      .populate('collectionId', 'name')
      .populate('organizationId', 'name')
      .sort({ createdAt: -1 })
      .limit(3)
      .lean(),
    isAdmin
      ? AuditLog.find({ ...orgFilter, ...(hasDateRange ? { timestamp: createdRange } : {}) })
          .select('action targetResource actorRole organizationId outcome timestamp')
          .populate('organizationId', 'name')
          .sort({ timestamp: -1 })
          .limit(5)
          .lean()
      : Promise.resolve([]),
    Sos.aggregate([
      { $match: { ...aggSosFilter, collectionId: { $ne: null } } },
      { $group: { _id: '$collectionId', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 },
      { $lookup: { from: 'collections', localField: '_id', foreignField: '_id', as: 'group' } },
      { $unwind: { path: '$group', preserveNullAndEmptyArrays: true } },
    ]),
    Sos.aggregate([
      { $match: { ...aggSosFilter, userId: { $ne: null } } },
      { $group: { _id: '$userId', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
    ]),
    Sos.aggregate([
      {
        $match: {
          ...aggSosFilter,
          $or: [
            { 'location.address': { $exists: true, $nin: ['', null] } },
            { 'location.latitude': { $ne: null }, 'location.longitude': { $ne: null } },
          ],
        },
      },
      {
        $project: {
          locationLabel: {
            $cond: [
              { $and: [{ $ne: ['$location.address', null] }, { $ne: ['$location.address', ''] }] },
              '$location.address',
              {
                $concat: [
                  { $toString: { $round: ['$location.latitude', 3] } },
                  ', ',
                  { $toString: { $round: ['$location.longitude', 3] } },
                ],
              },
            ],
          },
        },
      },
      { $group: { _id: '$locationLabel', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 },
    ]),
  ]);

  // Consent & Option A App Access Exception counts (on active users in scope)
  const scopedUsers = await User.find({ ...baseUserFilter, role: ROLES.USER })
    .select('_id organizationId')
    .lean();
  const userIdsForConsent = scopedUsers.map((u) => u._id);

  let consentAccepted = 0;
  let consentExceptions = 0;
  let consentPending = 0;

  if (userIdsForConsent.length > 0) {
    const activeAgreements = await Agreement.find({
      key: 'location_tracking',
      isActive: true,
      ...(orgScope ? { $or: [{ organizationId: orgScope }, { organizationId: null }] } : {}),
    })
      .select('organizationId version')
      .lean();

    const latestVersionByOrg = new Map();
    let globalVersion = 0;
    for (const ag of activeAgreements) {
      if (!ag.organizationId) {
        globalVersion = Math.max(globalVersion, ag.version || 0);
      } else {
        const oid = String(ag.organizationId);
        latestVersionByOrg.set(oid, Math.max(latestVersionByOrg.get(oid) || 0, ag.version || 0));
      }
    }

    const [acceptedRecords, activeExceptions] = await Promise.all([
      ConsentRecord.find({
        userId: { $in: userIdsForConsent },
        agreementKey: 'location_tracking',
      })
        .select('userId agreementVersion')
        .lean(),
      AppAccessException.find({
        userId: { $in: userIdsForConsent },
        status: 'active',
      })
        .select('userId')
        .lean(),
    ]);

    const acceptedVersionByUser = new Map();
    for (const rec of acceptedRecords) {
      const uid = String(rec.userId);
      acceptedVersionByUser.set(uid, Math.max(acceptedVersionByUser.get(uid) || 0, rec.agreementVersion || 0));
    }
    const exceptionSet = new Set(activeExceptions.map((ex) => String(ex.userId)));

    for (const u of scopedUsers) {
      const uid = String(u._id);
      const reqVersion = latestVersionByOrg.get(String(u.organizationId || '')) || globalVersion;
      if (reqVersion === 0) {
        continue;
      }
      if ((acceptedVersionByUser.get(uid) || 0) >= reqVersion) {
        consentAccepted += 1;
      } else if (exceptionSet.has(uid)) {
        consentExceptions += 1;
      } else {
        consentPending += 1;
      }
    }
  }

  // Monthly Trends (true 6-month window ending at dateRange.endDate or now; never clamped to 30d preset)
  const trendEnd = dateRange.endDate || new Date();
  const monthKeys = buildRecentMonthKeys(6, trendEnd);
  const sixMonthsAgo = new Date(Date.UTC(trendEnd.getUTCFullYear(), trendEnd.getUTCMonth() - 5, 1));
  const trendRange = { $gte: sixMonthsAgo, $lte: trendEnd };

  const aggregateMonthly = (Model, extraMatch, dateField = 'createdAt') =>
    Model.aggregate([
      { $match: { ...extraMatch, pendingDeletion: { $ne: true }, [dateField]: trendRange } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m', date: `$${dateField}` } },
          count: { $sum: 1 },
        },
      },
    ]);

  const [sosTrend, checkInTrend, welfareTrend, yellowTrend] = await Promise.all([
    aggregateMonthly(Sos, { ...aggOrgFilter }),
    aggregateMonthly(CheckIn, { ...aggOrgFilter }, 'checkInAt'),
    aggregateMonthly(WelfareCheckCycle, { ...aggOrgFilter }),
    aggregateMonthly(YellowCode, { ...aggOrgFilter }),
  ]);

  const toMap = (arr) => new Map(arr.map((x) => [x._id, x.count]));
  const sosMap = toMap(sosTrend);
  const checkInMap = toMap(checkInTrend);
  const welfareMap = toMap(welfareTrend);
  const yellowMap = toMap(yellowTrend);

  const monthlyTrends = monthKeys.map((periodKey) => ({
    periodKey,
    sos: sosMap.get(periodKey) || 0,
    checkIns: checkInMap.get(periodKey) || 0,
    welfare: welfareMap.get(periodKey) || 0,
    yellowCode: yellowMap.get(periodKey) || 0,
  }));

  // Equivalent comparison period for Module 6 Trend Analysis
  let prevCreatedRange = null;
  if (dateRange.startDate && dateRange.endDate) {
    const windowMs = Math.max(24 * 60 * 60 * 1000, dateRange.endDate.getTime() - dateRange.startDate.getTime());
    prevCreatedRange = {
      $gte: new Date(dateRange.startDate.getTime() - windowMs),
      $lt: dateRange.startDate,
    };
  }
  const prevAggSosFilter = prevCreatedRange
    ? { ...aggOrgFilter, ...extraEntityFilter, pendingDeletion: { $ne: true }, createdAt: prevCreatedRange }
    : null;

  const [
    groupBreakdownAgg,
    prevGroupBreakdownAgg,
    userBreakdownAgg,
    prevUserBreakdownAgg,
    hotspotAgg,
    prevHotspotAgg,
    prevPrimaryCount,
    prevAssistantCount,
    dailyPatternAgg,
    categoryTrendAgg,
    sosResponseDocs,
    notifStatsAgg,
  ] = await Promise.all([
    Sos.aggregate([
      { $match: { ...aggSosFilter, collectionId: { $ne: null } } },
      { $group: { _id: '$collectionId', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 5 },
      { $lookup: { from: 'collections', localField: '_id', foreignField: '_id', as: 'group' } },
      { $unwind: { path: '$group', preserveNullAndEmptyArrays: true } },
    ]),
    prevAggSosFilter
      ? Sos.aggregate([
          { $match: { ...prevAggSosFilter, collectionId: { $ne: null } } },
          { $group: { _id: '$collectionId', count: { $sum: 1 } } },
        ])
      : Promise.resolve([]),
    Sos.aggregate([
      { $match: { ...aggSosFilter, userId: { $ne: null } } },
      { $group: { _id: '$userId', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 5 },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
    ]),
    prevAggSosFilter
      ? Sos.aggregate([
          { $match: { ...prevAggSosFilter, userId: { $ne: null } } },
          { $group: { _id: '$userId', count: { $sum: 1 } } },
        ])
      : Promise.resolve([]),
    Sos.aggregate([
      {
        $match: {
          ...aggSosFilter,
          $or: [
            { 'location.address': { $exists: true, $nin: ['', null] } },
            { 'location.latitude': { $ne: null }, 'location.longitude': { $ne: null } },
          ],
        },
      },
      {
        $group: {
          _id: {
            $cond: [
              { $and: [{ $ne: ['$location.address', null] }, { $ne: ['$location.address', ''] }] },
              '$location.address',
              {
                $concat: [
                  { $toString: { $round: ['$location.latitude', 3] } },
                  ', ',
                  { $toString: { $round: ['$location.longitude', 3] } },
                ],
              },
            ],
          },
          count: { $sum: 1 },
          latitude: { $first: '$location.latitude' },
          longitude: { $first: '$location.longitude' },
        },
      },
      { $sort: { count: -1 } },
      { $limit: 5 },
    ]),
    prevAggSosFilter
      ? Sos.aggregate([
          {
            $match: {
              ...prevAggSosFilter,
              $or: [
                { 'location.address': { $exists: true, $nin: ['', null] } },
                { 'location.latitude': { $ne: null }, 'location.longitude': { $ne: null } },
              ],
            },
          },
          {
            $group: {
              _id: {
                $cond: [
                  { $and: [{ $ne: ['$location.address', null] }, { $ne: ['$location.address', ''] }] },
                  '$location.address',
                  {
                    $concat: [
                      { $toString: { $round: ['$location.latitude', 3] } },
                      ', ',
                      { $toString: { $round: ['$location.longitude', 3] } },
                    ],
                  },
                ],
              },
              count: { $sum: 1 },
            },
          },
        ])
      : Promise.resolve([]),
    prevAggSosFilter
      ? Sos.countDocuments({ ...prevAggSosFilter, incidentType: { $ne: SOS_TYPES.ASSISTANT } })
      : Promise.resolve(0),
    prevAggSosFilter
      ? Sos.countDocuments({ ...prevAggSosFilter, incidentType: SOS_TYPES.ASSISTANT })
      : Promise.resolve(0),
    Sos.aggregate([
      { $match: aggSosFilter },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          primary: { $sum: { $cond: [{ $ne: ['$incidentType', SOS_TYPES.ASSISTANT] }, 1, 0] } },
          assistant: { $sum: { $cond: [{ $eq: ['$incidentType', SOS_TYPES.ASSISTANT] }, 1, 0] } },
          total: { $sum: 1 },
        },
      },
      { $sort: { _id: -1 } },
      { $limit: 14 },
    ]),
    YellowCode.aggregate([
      {
        $match: {
          ...aggOrgFilter,
          pendingDeletion: { $ne: true },
          ...(hasDateRange ? { createdAt: createdRange } : {}),
          riskCategory: { $exists: true, $nin: ['', null] },
        },
      },
      { $group: { _id: '$riskCategory', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 5 },
    ]),
    Sos.find(aggSosFilter)
      .select('status activatedAt createdAt resolvedAt deactivatedAt dispatchMetrics')
      .lean(),
    Notification.aggregate([
      {
        $match: {
          ...aggOrgFilter,
          pendingDeletion: { $ne: true },
          ...(hasDateRange ? { createdAt: createdRange } : {}),
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          sent: { $sum: { $cond: [{ $in: ['$deliveryStatus', ['sent', 'delivered']] }, 1, 0] } },
          delivered: { $sum: { $cond: [{ $eq: ['$deliveryStatus', 'delivered'] }, 1, 0] } },
          read: { $sum: { $cond: [{ $eq: ['$isRead', true] }, 1, 0] } },
          acknowledged: { $sum: { $cond: [{ $ne: ['$acknowledgedAt', null] }, 1, 0] } },
        },
      },
    ]),
  ]);

  const prevGroupMap = new Map(prevGroupBreakdownAgg.map((g) => [String(g._id), g.count]));
  const prevUserMap = new Map(prevUserBreakdownAgg.map((u) => [String(u._id), u.count]));
  const prevHotspotMap = new Map(prevHotspotAgg.map((h) => [String(h._id), h.count]));

  const groupBreakdown = groupBreakdownAgg.map((g) => ({
    id: String(g._id),
    name: g.group?.name || 'Group',
    ...computeTrendDelta(g.count, prevAggSosFilter ? (prevGroupMap.get(String(g._id)) || 0) : 0),
    periodLabel: dateRange.label,
  }));

  const userBreakdown = userBreakdownAgg.map((u) => ({
    id: String(u._id),
    name: u.user?.fullName || u.user?.username || 'Member',
    ...computeTrendDelta(u.count, prevAggSosFilter ? (prevUserMap.get(String(u._id)) || 0) : 0),
    periodLabel: dateRange.label,
  }));

  const suburbHotspots = hotspotAgg.map((h) => ({
    name: h._id,
    latitude: Number.isFinite(Number(h.latitude)) ? Number(h.latitude) : null,
    longitude: Number.isFinite(Number(h.longitude)) ? Number(h.longitude) : null,
    ...computeTrendDelta(h.count, prevAggSosFilter ? (prevHotspotMap.get(String(h._id)) || 0) : 0),
    periodLabel: dateRange.label,
  }));

  const notifSummary = notifStatsAgg[0] || { total: 0, sent: 0, delivered: 0, read: 0, acknowledged: 0 };
  const actionTakenCount = sosResponseDocs.filter((s) => ['resolved', 'deactivated', 'cancelled'].includes(String(s.status || ''))).length;
  const latencies = sosResponseDocs
    .map((s) => s.dispatchMetrics?.dispatchLatencyMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const avgDispatchMs = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;

  const trendAnalysis = {
    comparisonAvailable: Boolean(prevAggSosFilter),
    periodLabel: dateRange.label,
    topTrendingGroup: groupBreakdown[0] || null,
    topTrendingUser: userBreakdown[0] || null,
    suburbHotspots,
    groupBreakdown,
    userBreakdown,
    sosAnalysis: {
      primary: computeTrendDelta(primarySos, prevAggSosFilter ? prevPrimaryCount : 0),
      assistant: computeTrendDelta(assistantSos, prevAggSosFilter ? prevAssistantCount : 0),
      dailyPatterns: dailyPatternAgg.map((d) => ({
        date: d._id,
        primary: d.primary,
        assistant: d.assistant,
        total: d.total,
      })).reverse(),
    },
    responseTimeAnalytics: {
      triggered: sosResponseDocs.length,
      sent: notifSummary.sent || 0,
      delivered: notifSummary.delivered || 0,
      read: notifSummary.read || 0,
      acknowledged: notifSummary.acknowledged || 0,
      actionTaken: actionTakenCount,
      avgDispatchMs,
    },
    categoryTrends: categoryTrendAgg.map((c) => ({ category: c._id, count: c.count })),
    hashtagsSupported: false,
    hashtagsDataGap: 'Hashtags are not currently collected in the SOS or safety event schemas.',
  };

  return {
    scope: {
      role: reqUser.role,
      organizationId: orgScope || null,
      groupCount: totalGroups,
      dateLabel: dateRange.label,
    },
    organizations: organizationsSummary,
    people: {
      totalUsers,
      activeUsers,
      inactiveUsers: Math.max(0, totalUsers - activeUsers),
      totalPeopleLeaders,
      totalGroups,
    },
    incidents: {
      totalSos,
      activeSos,
      resolvedSos: Math.max(0, totalSos - activeSos - deactivatedSos),
      deactivatedSos,
      primarySos,
      assistantSos,
      topGroup: topGroupAgg[0]
        ? { id: String(topGroupAgg[0]._id), name: topGroupAgg[0].group?.name || 'Group', count: topGroupAgg[0].count }
        : null,
      topUser: topUserAgg[0]
        ? { id: String(topUserAgg[0]._id), name: topUserAgg[0].user?.fullName || topUserAgg[0].user?.username || 'Member', count: topUserAgg[0].count }
        : null,
      topLocation: topLocationAgg[0]
        ? { name: topLocationAgg[0]._id, count: topLocationAgg[0].count }
        : null,
    },
    safety: {
      checkInTotal,
      checkInActive,
      checkInCheckedOut: Math.max(0, checkInTotal - checkInActive),
      welfareTotal,
      welfareConfirmed,
      welfareEscalated,
      welfarePending: Math.max(0, welfareTotal - welfareConfirmed - welfareEscalated),
      yellowCodeTotal,
      yellowCodeActive,
    },
    consents: {
      accepted: consentAccepted,
      pending: consentPending,
      exceptions: consentExceptions,
    },
    monthlyTrends,
    trendAnalysis,
    recentSos: recentSosDocs.map((s) => ({
      id: String(s._id),
      incidentType: s.incidentType || SOS_TYPES.PRIMARY,
      status: s.status,
      userName: s.userId?.username || 'Member',
      groupName: s.collectionId?.name || 'Group',
      organizationName: s.organizationId?.name || '',
      createdAt: s.createdAt,
    })),
    recentOrgActivity: recentAuditDocs.map((a) => ({
      id: String(a._id),
      action: a.action,
      targetResource: a.targetResource,
      actorRole: a.actorRole,
      organizationName: a.organizationId?.name || 'Platform',
      outcome: a.outcome,
      timestamp: a.timestamp,
    })),
  };
}

module.exports = {
  getDashboardAnalytics,
};

