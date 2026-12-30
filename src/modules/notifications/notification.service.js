const Notification = require('./notification.model');
const User = require('../users/user.model');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { USER_STATUS, SOS_STATUS, SOS_TYPES } = require('../../constants/sosConstants');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');

/**
 * Recipients for an SOS's notifications/dispatch: every active admin,
 * plus every other active member of the same collection, EXCLUDING the
 * SOS's own creator. This is the single, dedicated place recipient
 * selection lives — notification.service.createForSos, and
 * dispatch.service's SMS/email fan-out, all call this same function, so
 * the business rule can change here without touching any controller or
 * the dispatch/notification infrastructure around it.
 *
 * WHY THE CREATOR IS EXCLUDED: a Notification record represents someone
 * else being alerted about an emergency. The triggering user's own SOS
 * status (pending/active/cancelled/etc., including full component
 * detail) is already fully visible to them via GET /api/sos/:id and
 * GET /api/sos — that is their "own in-app SOS status" per spec, served
 * by the SOS module directly rather than by a self-addressed
 * notification. This was re-checked against the original collection-based
 * notification requirement (every recipient gets only the SOS they're
 * meant to see; the creator already has direct, complete access to their
 * own record) and kept as-is.
 *
 * ASSUMPTION STILL OPEN FOR APPROVAL: the approved schema has no
 * separate "emergency contact" concept distinct from collection
 * membership, so "admins + the rest of the collection" remains the most
 * direct grounded reading of the notification requirements against what
 * Phase 3 actually built.
 */
async function getRecipientsForSos(sos) {
  const triggerUser = sos.userId
    ? await User.findById(sos.userId).select('collectionId groupMemberships')
    : null;

  const groupIds = Array.from(new Set([
    ...(sos.collectionId ? [String(sos.collectionId)] : []),
    ...(triggerUser?.collectionId ? [String(triggerUser.collectionId)] : []),
    ...((triggerUser?.groupMemberships || []).map(m => String(m.collectionId?._id || m.collectionId)).filter(Boolean)),
  ]));

  const orgFilter = sos.organizationId ? { organizationId: sos.organizationId } : {};

  // Assistant SOS notifies assigned People Leader(s) ONLY — never other Users.
  if (sos.incidentType === SOS_TYPES.ASSISTANT) {
    return User.find({
      deletedAt: null,
      status: USER_STATUS.ACTIVE,
      ...orgFilter,
      _id: { $ne: sos.userId },
      $or: [
        { role: ROLES.PEOPLE_LEADER },
        ...(groupIds.length > 0
          ? [{ groupMemberships: { $elemMatch: { collectionId: { $in: groupIds }, role: { $in: ['boss', 'people leader'] } } } }]
          : []),
      ],
      ...(groupIds.length > 0
        ? {
            $and: [
              {
                $or: [
                  { collectionId: { $in: groupIds } },
                  { 'groupMemberships.collectionId': { $in: groupIds } },
                ],
              },
            ],
          }
        : { collectionId: sos.collectionId }),
    });
  }

  const userGroupCondition = groupIds.length > 0
    ? {
        role: { $in: [ROLES.USER, ROLES.PEOPLE_LEADER] },
        ...orgFilter,
        _id: { $ne: sos.userId },
        $or: [
          { collectionId: { $in: groupIds } },
          { 'groupMemberships.collectionId': { $in: groupIds } },
        ],
      }
    : { role: { $in: [ROLES.USER, ROLES.PEOPLE_LEADER] }, ...orgFilter, collectionId: sos.collectionId, _id: { $ne: sos.userId } };

  return User.find({
    deletedAt: null,
    status: USER_STATUS.ACTIVE,
    $or: [
      { role: ROLES.ADMIN },
      { role: ROLES.USER, ...orgFilter, collectionId: sos.collectionId, _id: { $ne: sos.userId } },
      userGroupCondition,
    ],
  });
}

/**
 * Creates one Notification row per recipient for a newly-activated SOS.
 * Does NOT send the actual push — that's dispatch.service's job, using
 * the push provider abstraction; this only builds the queryable
 * notification-history data model described in the spec.
 */
async function createForSos(sos, { user, collection }) {
  const recipients = await getRecipientsForSos(sos);
  if (recipients.length === 0) return [];

  const existingRows = await Notification.find({ sosId: sos._id }).select('recipientUserId').lean();
  const existingRecipientIds = new Set(existingRows.map((r) => String(r.recipientUserId)));
  const pendingRecipients = recipients.filter((r) => !existingRecipientIds.has(String(r._id)));
  if (pendingRecipients.length === 0) return [];

  const title = `SOS Alert — ${user.username}`;
  const body = `Collection: ${collection.name}`;

  const docs = pendingRecipients.map((recipient) => ({
    sosId: sos._id,
    recipientUserId: recipient._id,
    organizationId: sos.organizationId || recipient.organizationId || null,
    title,
    body,
    deliveryStatus: 'pending',
  }));

  const created = await Notification.insertMany(docs);
  return created.map((doc, i) => ({ notification: doc, recipient: pendingRecipients[i] }));
}

/**
 * Lists a recipient's own notifications. `onlyActive` filters out
 * notifications whose SOS is no longer ACTIVE (i.e. deactivated) — per
 * spec, a deactivated SOS's notification should no longer appear as
 * active, without deleting the underlying notification or SOS history.
 */
async function listForUser(userId, query = {}) {
  const { page, limit, skip } = parsePagination(query);
  const filter = { recipientUserId: userId };
  if (String(query.unreadOnly) === 'true') filter.isRead = false;

  const onlyActive = String(query.onlyActive) === 'true';

  if (onlyActive) {
    // User-facing notification lists must exclude deactivated SOS records,
    // and their pagination/badge total must reflect that filtered set too.
    // Populate first, then paginate the active records so an inactive SOS
    // cannot leave a stale notification/count behind because it occupied a
    // page slot.
    const allItems = await Notification.find(filter)
      .populate({ path: 'sosId', select: 'status emergencyMessage components liveLocation location emergencyToken' })
      .sort({ createdAt: -1 });
    const activeItems = allItems.filter((n) => n.sosId && n.sosId.status === SOS_STATUS.ACTIVE);
    const pagedItems = activeItems.slice(skip, skip + limit);
    return {
      items: pagedItems,
      meta: buildPaginationMeta({ page, limit, total: activeItems.length }),
    };
  }

  const [items, total] = await Promise.all([
    Notification.find(filter)
      .populate({ path: 'sosId', select: 'status emergencyMessage components liveLocation location emergencyToken' })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Notification.countDocuments(filter),
  ]);
  const unreadCount = await Notification.countDocuments({
    recipientUserId: userId,
    isRead: false,
  });
  return {
    items,
    meta: {
      ...buildPaginationMeta({ page, limit, total }),
      unreadCount,
    },
  };
}

async function markAllRead(userId) {
  const now = new Date();
  await Notification.updateMany(
    { recipientUserId: userId, isRead: false, deliveryStatus: { $in: ['sent', 'delivered', 'pending', 'unknown'] } },
    { $set: { deliveryStatus: 'read', readAt: now } },
  );
  const result = await Notification.updateMany(
    { recipientUserId: userId, isRead: false },
    { $set: { isRead: true, readAt: now } },
  );
  return result.modifiedCount || 0;
}

async function markDelivered(notificationId, userId) {
  const notification = await Notification.findById(notificationId);
  if (!notification) {
    throw ApiError.notFound('Notification not found');
  }
  if (String(notification.recipientUserId) !== String(userId)) {
    throw ApiError.forbidden('You do not have permission to access this notification');
  }
  if (['sent', 'pending', 'unknown'].includes(notification.deliveryStatus)) {
    notification.deliveryStatus = 'delivered';
    notification.deliveredAt = notification.deliveredAt || new Date();
    await notification.save();
  }
  return notification;
}

async function markRead(notificationId, userId) {
  const existing = await Notification.findOne({
    _id: notificationId,
  }).select('_id recipientUserId isRead deliveryStatus').lean();
  if (!existing) {
    throw ApiError.notFound('Notification not found');
  }
  if (String(existing.recipientUserId) !== String(userId)) {
    throw ApiError.forbidden('You do not have permission to access this notification');
  }
  if (existing.isRead) {
    return Notification.findById(notificationId);
  }
  const notification = await Notification.findOneAndUpdate(
    {_id: notificationId, recipientUserId: userId, isRead: false},
    {
      $set: {
        isRead: true,
        readAt: new Date(),
        ...(existing.deliveryStatus === 'acknowledged' ? {} : {deliveryStatus: 'read'}),
      },
    },
    {returnDocument: 'after'},
  );
  if (!notification) {
    return Notification.findById(notificationId);
  }
  return notification;
}

async function acknowledge(notificationId, reqUser) {
  const notification = await Notification.findById(notificationId);
  if (!notification) {
    throw ApiError.notFound('Notification not found');
  }
  if (String(notification.recipientUserId) !== String(reqUser.id)) {
    throw ApiError.forbidden('You do not have permission to acknowledge this notification');
  }
  const now = new Date();
  notification.isRead = true;
  notification.readAt = notification.readAt || now;
  notification.deliveryStatus = 'acknowledged';
  notification.acknowledgedAt = notification.acknowledgedAt || now;
  notification.acknowledgedBy = reqUser.id;
  notification.metadata = {
    ...(notification.metadata || {}),
    acknowledgedRole: reqUser.role,
  };
  await notification.save();
  return notification;
}

async function getDeliverySummaryForSos(sosId, reqUser) {
  const Sos = require('../sos/sos.model');
  const sos = await Sos.findById(sosId).select('userId organizationId collectionId').lean();
  if (!sos) {
    throw ApiError.notFound('SOS not found');
  }
  if (reqUser.role !== ROLES.ADMIN) {
    if (reqUser.organizationId && sos.organizationId && String(sos.organizationId) !== String(reqUser.organizationId)) {
      throw ApiError.forbidden('You do not have permission to access this SOS');
    }
    const isCreator = String(sos.userId) === String(reqUser.id);
    if (!isCreator) {
      if (reqUser.role !== ROLES.PEOPLE_LEADER) {
        throw ApiError.forbidden('You do not have permission to view notification delivery summary');
      }
      const allowedGroups = new Set([
        ...(reqUser.collectionId ? [String(reqUser.collectionId)] : []),
        ...((reqUser.groupMemberships || []).map((m) => String(m.collectionId?._id || m.collectionId)).filter(Boolean)),
      ]);
      if (!allowedGroups.has(String(sos.collectionId))) {
        throw ApiError.forbidden('You do not have permission to view notification delivery summary for this group');
      }
    }
  }

  const rows = await Notification.find({ sosId })
    .populate('recipientUserId', 'username email role')
    .sort({ createdAt: 1 })
    .lean();

  const counts = {
    totalRecipients: rows.length,
    sent: 0,
    delivered: 0,
    read: 0,
    acknowledged: 0,
    failed: 0,
    pending: 0,
  };

  const recipients = rows.map((row) => {
    const status = row.deliveryStatus || 'pending';
    if (status === 'sent') counts.sent += 1;
    else if (status === 'delivered') counts.delivered += 1;
    else if (status === 'read') counts.read += 1;
    else if (status === 'acknowledged') counts.acknowledged += 1;
    else if (status === 'failed') counts.failed += 1;
    else counts.pending += 1;

    return {
      notificationId: String(row._id),
      recipientId: String(row.recipientUserId?._id || row.recipientUserId || ''),
      username: row.recipientUserId?.username || 'Member',
      role: row.recipientUserId?.role || null,
      deliveryStatus: status,
      isRead: Boolean(row.isRead),
      deliveredAt: row.deliveredAt || null,
      readAt: row.readAt || null,
      acknowledgedAt: row.acknowledgedAt || null,
    };
  });

  return { sosId: String(sosId), counts, recipients };
}

module.exports = {
  getRecipientsForSos,
  createForSos,
  listForUser,
  markDelivered,
  markRead,
  markAllRead,
  acknowledge,
  getDeliverySummaryForSos,
};
