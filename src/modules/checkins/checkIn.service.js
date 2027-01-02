const CheckIn = require('./checkIn.model');
const { CHECKIN_STATUS } = require('./checkIn.model');
const User = require('../users/user.model');
const Notification = require('../notifications/notification.model');
const pushProvider = require('../../services/push/push.provider');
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

async function findAuthorizedGroupLeaders(organizationId, collectionIds, excludingUserId) {
  const normalizedIds = Array.from(new Set((collectionIds || []).map(String).filter(Boolean)));
  if (!organizationId || normalizedIds.length === 0) return [];
  return User.find({
    organizationId,
    deletedAt: null,
    isDeleted: { $ne: true },
    pendingDeletion: { $ne: true },
    status: 'active',
    _id: { $ne: excludingUserId },
    $and: [
      {
        $or: [
          { role: ROLES.PEOPLE_LEADER },
          { 'groupMemberships.role': { $in: ['boss', 'people leader'] } },
        ],
      },
      {
        $or: [
          { collectionId: { $in: normalizedIds } },
          { 'groupMemberships.collectionId': { $in: normalizedIds } },
        ],
      },
    ],
  }).select('_id pushTokens').lean();
}

async function checkIn(reqUser, body = {}) {
  if (reqUser.role !== ROLES.USER) {
    throw ApiError.forbidden('Only User accounts can perform direct Check-In');
  }
  const user = await User.findById(reqUser.id).select('username collectionId organizationId groupMemberships');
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

  const now = new Date();
  let effectiveCheckInAt = now;
  if (body.checkInAt) {
    const parsed = new Date(body.checkInAt);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() <= now.getTime() + 60_000) {
      effectiveCheckInAt = parsed;
    }
  }

  let created;
  try {
    created = await CheckIn.create({
      userId: user._id,
      collectionId: primaryCollectionId,
      organizationId: user.organizationId || null,
      status: CHECKIN_STATUS.CHECKED_IN,
      checkInAt: effectiveCheckInAt,
      checkInLocation: normalizeCheckInLocation(body.location),
      idempotencyKey: body.idempotencyKey || undefined,
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    if (body.idempotencyKey) {
      const existingByKey = await CheckIn.findOne({ userId: user._id, idempotencyKey: body.idempotencyKey });
      if (existingByKey) return { checkIn: existingByKey, alreadyExisted: true };
    }
    throw ApiError.conflict('You already have an active Check-In session. Please Check Out first.');
  }

  if (created.organizationId) {
    const userGroupIds = Array.from(new Set([
      ...(primaryCollectionId ? [String(primaryCollectionId)] : []),
      ...((user.groupMemberships || []).map((m) => String(m?.collectionId?._id || m?.collectionId || '')).filter(Boolean)),
    ]));
    const leaders = await findAuthorizedGroupLeaders(
      created.organizationId,
      userGroupIds,
      user._id,
    ).catch(() => []);
    if (leaders.length) {
      const title = 'Member Checked In';
      const bodyText = `${user.username || 'Member'} checked in at ${created.checkInLocation.address || 'their recorded location'}.`;
      await Notification.insertMany(
        leaders.map((leader) => ({
          recipientUserId: leader._id,
          organizationId: created.organizationId,
          category: 'check_in',
          title,
          body: bodyText,
          deliveryStatus: 'pending',
          metadata: { checkInId: String(created._id), event: 'check_in' },
        })),
        { ordered: false },
      ).catch(() => {});
      const tokens = leaders.flatMap((leader) => (leader.pushTokens || []).map((item) => item.token).filter(Boolean));
      if (tokens.length) {
        await Promise.allSettled(tokens.map((token) =>
          pushProvider.sendToToken({token, title, body: bodyText, data: {category: 'check_in', checkInId: String(created._id)}}),
        ));
      }
    }
  }

  return { checkIn: created, alreadyExisted: false };
}

async function checkOut(reqUser, body = {}) {
  if (reqUser.role !== ROLES.USER) {
    throw ApiError.forbidden('Only User accounts can perform direct Check-Out');
  }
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

  let checkedOut;
  try {
    checkedOut = await CheckIn.findOneAndUpdate(
      { _id: active._id, userId: reqUser.id, status: CHECKIN_STATUS.CHECKED_IN },
      {
        $set: {
          status: CHECKIN_STATUS.CHECKED_OUT,
          checkOutAt: effectiveCheckOutAt,
          durationMinutes,
          durationLabel: formatDuration(durationMinutes),
          checkOutLocation: normalizeCheckInLocation(body.location),
          ...(body.idempotencyKey ? { checkOutIdempotencyKey: body.idempotencyKey } : {}),
        },
      },
      { returnDocument: 'after', runValidators: true }
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
    if (body.idempotencyKey) {
      const existingByKey = await CheckIn.findOne({ userId: reqUser.id, checkOutIdempotencyKey: body.idempotencyKey });
      if (existingByKey) return existingByKey;
    }
    throw ApiError.conflict('This Check-In session was already checked out.');
  }
  if (!checkedOut) {
    if (body.idempotencyKey) {
      const existingByKey = await CheckIn.findOne({ userId: reqUser.id, checkOutIdempotencyKey: body.idempotencyKey });
      if (existingByKey) return existingByKey;
    }
    throw ApiError.conflict('This Check-In session was already checked out.');
  }
  // Notify authorized People Leaders in the organization/group (non-blocking)
  if (checkedOut.organizationId) {
    const checkoutUser = await User.findById(reqUser.id).select('collectionId groupMemberships').lean().catch(() => null);
    const checkoutGroupIds = Array.from(new Set([
      ...(checkedOut.collectionId ? [String(checkedOut.collectionId)] : []),
      ...(checkoutUser?.collectionId ? [String(checkoutUser.collectionId)] : []),
      ...((checkoutUser?.groupMemberships || []).map((m) => String(m?.collectionId?._id || m?.collectionId || '')).filter(Boolean)),
    ]));
    const leaders = await findAuthorizedGroupLeaders(
      checkedOut.organizationId,
      checkoutGroupIds,
      reqUser.id,
    ).catch(() => []);
    if (leaders.length > 0) {
      await Notification.insertMany(
        leaders.map((l) => ({
          recipientUserId: l._id,
          organizationId: checkedOut.organizationId,
          category: 'check_in',
          title: 'Member Checked Out',
          body: `${reqUser.username || 'Member'} checked out (${checkedOut.durationLabel}).`,
          deliveryStatus: 'pending',
          metadata: { checkInId: String(checkedOut._id), durationMinutes },
        })),
        { ordered: false }
      ).catch(() => {});
    }
  }

  return checkedOut;
}

async function alertTeam(reqUser, body = {}) {
  if (reqUser.role !== ROLES.USER) {
    throw ApiError.forbidden('Only User accounts can send a team alert');
  }
  const user = await User.findById(reqUser.id).select('username collectionId organizationId groupMemberships pushTokens');
  if (!user) throw ApiError.unauthorized('User no longer exists');
  if (!user.organizationId) throw ApiError.forbidden('Your organization could not be resolved');

  const collectionIds = new Set();
  if (user.collectionId) collectionIds.add(String(user.collectionId._id || user.collectionId));
  for (const membership of user.groupMemberships || []) {
    const collectionId = membership?.collectionId?._id || membership?.collectionId;
    if (collectionId) collectionIds.add(String(collectionId));
  }
  if (!collectionIds.size) throw ApiError.forbidden('Your group could not be resolved');

  const leaders = await findAuthorizedGroupLeaders(
    user.organizationId,
    Array.from(collectionIds),
    user._id,
  );

  const location = normalizeCheckInLocation(body.location);
  const title = 'Team Alert';
  const bodyText = `${user.username || 'Member'} requested a team alert${location.address ? ` at ${location.address}` : ''}.`;
  const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  if (!idempotencyKey) throw ApiError.badRequest('An idempotency key is required');

  const existing = await Notification.findOne({
    recipientUserId: { $in: leaders.map((leader) => leader._id) },
    'metadata.idempotencyKey': idempotencyKey,
  }).lean();
  if (existing) {
    return { recipientCount: leaders.length, alreadyExisted: true };
  }

  if (leaders.length) {
    const teamAlertKey = idempotencyKey;
    const operations = leaders.map((leader) => ({
      updateOne: {
        filter: {
          recipientUserId: leader._id,
          category: 'check_in',
          'metadata.teamAlertKey': teamAlertKey,
        },
        update: {
          $setOnInsert: {
            recipientUserId: leader._id,
            organizationId: user.organizationId,
            category: 'check_in',
            title,
            body: bodyText,
            deliveryStatus: 'pending',
            metadata: {event: 'team_alert', idempotencyKey, teamAlertKey, location},
          },
        },
        upsert: true,
      },
    }));
    const result = await Notification.bulkWrite(operations, {ordered: false});
    const insertedIndexes = new Set(Object.keys(result.upsertedIds || {}).map(Number));
    const insertedLeaders = leaders.filter((_, index) => insertedIndexes.has(index));
    const tokens = insertedLeaders.flatMap((leader) => (leader.pushTokens || []).map((item) => item.token).filter(Boolean));
    await Promise.allSettled(tokens.map((token) =>
      pushProvider.sendToToken({token, title, body: bodyText, data: {category: 'team_alert', idempotencyKey}})
    ));
  }

  return { recipientCount: leaders.length, alreadyExisted: false };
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

  if (reqUser.role === ROLES.ADMIN || reqUser.role === ROLES.PEOPLE_LEADER) {
    if (query.userId) filter.userId = query.userId;
    if (query.groupId) filter.collectionId = query.groupId;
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

  if (query.search && String(query.search).trim()) {
    const regex = new RegExp(String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const orgScope = buildOrganizationFilter(resolveTenantScope(reqUser, query.organizationId));
    const [matchingUsers, matchingGroups] = await Promise.all([
      User.find({ ...orgScope, $or: [{ username: regex }, { email: regex }] }).select('_id').lean(),
      require('../collections/collection.model').find({ ...orgScope, name: regex }).select('_id').lean(),
    ]);
    filter.$or = [
      { userId: { $in: matchingUsers.map((u) => u._id) } },
      { collectionId: { $in: matchingGroups.map((g) => g._id) } },
      { 'checkInLocation.address': regex },
      { 'checkOutLocation.address': regex },
    ];
  }

  const [items, total] = await Promise.all([
    CheckIn.find(filter)
      .populate('userId', 'username email mobileNumber')
      .populate('collectionId', 'name type')
      .populate('organizationId', 'name type code')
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
    .populate('collectionId', 'name type')
    .populate('organizationId', 'name type code');
  if (!record) throw ApiError.notFound('Check-In record not found');
  assertSameOrganization(reqUser, record.organizationId);

  if (reqUser.role === ROLES.USER && String(record.userId?._id || record.userId) !== String(reqUser.id)) {
    throw ApiError.forbidden('You do not have permission to view this Check-In record');
  }
  return record;
}

module.exports = {
  checkIn,
  checkOut,
  alertTeam,
  listCheckIns,
  getCheckInById,
};

