const CheckIn = require('./checkIn.model');
const { CHECKIN_STATUS } = require('./checkIn.model');
const User = require('../users/user.model');
const Notification = require('../notifications/notification.model');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const { resolveTenantScope, buildOrganizationFilter, assertSameOrganization } = require('../../utils/tenantScope');
const { resolveExactDateFilter } = require('../reports/report.service');

function normalizeCheckInLocation(raw) {
  if (!raw || typeof raw !== 'object') {
    return { status: 'unavailable', latitude: null, longitude: null, address: '', mapsUrl: null, accuracy: null, capturedAt: null };
  }
  const hasCoords =
    typeof raw.latitude === 'number' &&
    typeof raw.longitude === 'number' &&
    !Number.isNaN(raw.latitude) &&
    !Number.isNaN(raw.longitude) &&
    !(raw.latitude === 0 && raw.longitude === 0);

  if (!hasCoords) {
    return {
      latitude: null,
      longitude: null,
      address: typeof raw.address === 'string' ? raw.address.trim() : '',
      mapsUrl: null,
      accuracy: null,
      capturedAt: raw.capturedAt ? new Date(raw.capturedAt) : null,
      status: 'unavailable',
    };
  }

  return {
    latitude: raw.latitude,
    longitude: raw.longitude,
    address: typeof raw.address === 'string' ? raw.address.trim() : '',
    mapsUrl: `https://maps.google.com/?q=${raw.latitude},${raw.longitude}`,
    accuracy: typeof raw.accuracy === 'number' ? raw.accuracy : null,
    capturedAt: raw.capturedAt ? new Date(raw.capturedAt) : new Date(),
    status: raw.source === 'last_known' || raw.status === 'last_known' ? 'last_known' : 'available',
  };
}

function formatDuration(minutes) {
  const safe = Math.max(0, Math.round(minutes));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${h}h ${m}m`;
}

async function checkIn(reqUser, body = {}) {
  const user = await User.findById(reqUser.id).select('collectionId organizationId groupMemberships');
  if (!user) throw ApiError.unauthorized('User no longer exists');

  if (body.idempotencyKey) {
    const existingByKey = await CheckIn.findOne({ userId: user._id, idempotencyKey: body.idempotencyKey });
    if (existingByKey) return { checkIn: existingByKey, alreadyExisted: true };
  }

  const active = await CheckIn.findOne({ userId: user._id, status: CHECKIN_STATUS.CHECKED_IN });
  if (active) {
    throw ApiError.conflict('You already have an active Check-In session. Please Check Out first.');
  }

  const primaryCollectionId =
    user.collectionId ||
    (user.groupMemberships?.length ? (user.groupMemberships[0].collectionId?._id || user.groupMemberships[0].collectionId) : null);

  const created = await CheckIn.create({
    userId: user._id,
    collectionId: primaryCollectionId,
    organizationId: user.organizationId || null,
    status: CHECKIN_STATUS.CHECKED_IN,
    checkInAt: new Date(),
    checkInLocation: normalizeCheckInLocation(body.location),
    idempotencyKey: body.idempotencyKey || undefined,
  });

  return { checkIn: created, alreadyExisted: false };
}

async function checkOut(reqUser, body = {}) {
  if (body.idempotencyKey) {
    const existingByKey = await CheckIn.findOne({ userId: reqUser.id, checkOutIdempotencyKey: body.idempotencyKey });
    if (existingByKey) return existingByKey;
  }

  const active = await CheckIn.findOne({ userId: reqUser.id, status: CHECKIN_STATUS.CHECKED_IN });
  if (!active) {
    throw ApiError.conflict('No active Check-In session found to Check Out.');
  }

  const now = new Date();
  let effectiveCheckOutAt = now;
  if (body.checkOutAt) {
    const parsed = new Date(body.checkOutAt);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() <= now.getTime() + 60_000 && parsed.getTime() >= active.checkInAt.getTime()) {
      effectiveCheckOutAt = parsed;
    }
  }
  const durationMinutes = Math.max(0, Math.round((effectiveCheckOutAt.getTime() - active.checkInAt.getTime()) / 60000));

  active.status = CHECKIN_STATUS.CHECKED_OUT;
  active.checkOutAt = effectiveCheckOutAt;
  active.durationMinutes = durationMinutes;
  active.durationLabel = formatDuration(durationMinutes);
  active.checkOutLocation = normalizeCheckInLocation(body.location);
  if (body.idempotencyKey) {
    active.checkOutIdempotencyKey = body.idempotencyKey;
  }
  await active.save();

  // Notify authorized People Leaders in the organization/group (non-blocking)
  if (active.organizationId) {
    const leaders = await User.find({
      organizationId: active.organizationId,
      deletedAt: null,
      status: 'active',
      _id: { $ne: reqUser.id },
      $or: [
        { role: ROLES.PEOPLE_LEADER },
        ...(active.collectionId
          ? [{ groupMemberships: { $elemMatch: { collectionId: active.collectionId, role: { $in: ['boss', 'people leader'] } } } }]
          : []),
      ],
    })
      .select('_id')
      .lean()
      .catch(() => []);
    if (leaders.length > 0) {
      await Notification.insertMany(
        leaders.map((l) => ({
          recipientUserId: l._id,
          organizationId: active.organizationId,
          category: 'check_in',
          title: 'Member Checked Out',
          body: `${reqUser.username || 'Member'} checked out (${active.durationLabel}).`,
          deliveryStatus: 'pending',
          metadata: { checkInId: String(active._id), durationMinutes },
        })),
        { ordered: false }
      ).catch(() => {});
    }
  }

  return active;
}

function getLeaderCollectionIds(reqUser) {
  const ids = new Set();
  if (reqUser.collectionId) ids.add(String(reqUser.collectionId._id || reqUser.collectionId));
  for (const m of reqUser.groupMemberships || []) {
    const cid = m?.collectionId?._id || m?.collectionId;
    if (cid) ids.add(String(cid));
  }
  return Array.from(ids);
}

async function listCheckIns(query = {}, reqUser) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {
    ...buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId)),
    pendingDeletion: { $ne: true },
  };

  if (reqUser.role === ROLES.ADMIN) {
    if (query.userId) filter.userId = query.userId;
    if (query.groupId) filter.collectionId = query.groupId;
  } else if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const permitted = getLeaderCollectionIds(reqUser);
    filter.collectionId = query.groupId && permitted.includes(String(query.groupId))
      ? query.groupId
      : { $in: permitted };
    if (query.userId) filter.userId = query.userId;
  } else {
    filter.userId = reqUser.id;
  }

  if (query.status && query.status !== 'all') {
    filter.status = query.status;
  }

  if (query.fromDate || query.toDate) {
    const range = resolveExactDateFilter(query.fromDate, query.toDate);
    if (range.startDate || range.endDate) {
      filter.checkInAt = {};
      if (range.startDate) filter.checkInAt.$gte = range.startDate;
      if (range.endDate) filter.checkInAt.$lte = range.endDate;
    }
  }

  const [items, total] = await Promise.all([
    CheckIn.find(filter)
      .populate('userId', 'username email mobileNumber')
      .populate('collectionId', 'name type')
      .sort({ checkInAt: -1 })
      .skip(skip)
      .limit(limit),
    CheckIn.countDocuments(filter),
  ]);

  return { items, meta: buildPaginationMeta({ page, limit, total }) };
}

async function getCheckInById(id, reqUser) {
  const record = await CheckIn.findById(id)
    .populate('userId', 'username email mobileNumber')
    .populate('collectionId', 'name type');
  if (!record) throw ApiError.notFound('Check-In record not found');
  assertSameOrganization(reqUser, record.organizationId);

  if (reqUser.role === ROLES.USER && String(record.userId?._id || record.userId) !== String(reqUser.id)) {
    throw ApiError.forbidden('You do not have permission to view this Check-In record');
  }
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const permitted = getLeaderCollectionIds(reqUser);
    const cid = String(record.collectionId?._id || record.collectionId || '');
    if (!permitted.includes(cid)) {
      throw ApiError.forbidden('You do not have permission to view this Check-In record');
    }
  }
  return record;
}

module.exports = {
  checkIn,
  checkOut,
  listCheckIns,
  getCheckInById,
};

