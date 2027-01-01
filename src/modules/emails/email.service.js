const crypto = require('crypto');
const mongoose = require('mongoose');
const EmailLog = require('./emailLog.model');
const { EMAIL_CATEGORIES, EMAIL_STATUSES } = require('./emailLog.model');
const EmailBroadcast = require('./emailBroadcast.model');
const { BROADCAST_STATUSES } = require('./emailBroadcast.model');
const { announcementTemplate, stripCrLf } = require('./email.templates');
const Organization = require('../organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../organizations/organization.model');
const Collection = require('../collections/collection.model');
const User = require('../users/user.model');
const auditService = require('../audit/audit.service');
const emailProvider = require('../../services/email/email.provider');
const ApiError = require('../../utils/ApiError');
const env = require('../../config/env');
const { ROLES } = require('../../constants/roles');
const { USER_STATUS } = require('../../constants/sosConstants');
const { resolveTenantScope, buildOrganizationFilter } = require('../../utils/tenantScope');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const escapeRegex = require('../../utils/escapeRegex');

const DEFAULT_MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 30_000;
const BROADCAST_BATCH_SIZE = 25;

function getLeaderGroupIds(reqUser) {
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

function computeBackoffMs(attemptCount) {
  const exponent = Math.max(0, attemptCount - 1);
  return BASE_BACKOFF_MS * Math.pow(2, exponent);
}

/**
 * Central tracked send entrypoint used by Invitations, Monthly Reports, Broadcasts,
 * and future transactional emails.
 *
 * IMPORTANT: Provider acceptance marks status as `sent`, NEVER `delivered`.
 * `delivered` is reserved strictly for confirmed provider webhook events.
 */
async function sendTrackedEmail({
  organizationId = null,
  category = EMAIL_CATEGORIES.TRANSACTIONAL,
  broadcastId = null,
  recipientUserId = null,
  recipientEmail,
  subject,
  body,
  html,
  attachments,
  createdBy = null,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  existingLog = null,
}) {
  const normalizedEmail = stripCrLf(recipientEmail).toLowerCase();
  const safeSubject = stripCrLf(subject).slice(0, 240);
  const providerName = String(env.email.provider || 'smtp').toLowerCase();

  let log = existingLog;
  if (!log) {
    log = await EmailLog.create({
      organizationId: organizationId || null,
      category,
      broadcastId: broadcastId || null,
      recipientUserId: recipientUserId || null,
      recipientEmail: normalizedEmail,
      subject: safeSubject,
      provider: providerName,
      status: EMAIL_STATUSES.QUEUED,
      attemptCount: 0,
      maxAttempts,
      createdBy: createdBy || null,
    });
  }

  // Atomic claim to prevent duplicate concurrent sends for the same log
  const claimed = await EmailLog.findOneAndUpdate(
    {
      _id: log._id,
      status: { $in: [EMAIL_STATUSES.QUEUED, EMAIL_STATUSES.FAILED, EMAIL_STATUSES.RETRYING] },
    },
    {
      $set: { status: EMAIL_STATUSES.SENDING, provider: providerName },
      $inc: { attemptCount: 1 },
    },
    { returnDocument: 'after' }
  );

  if (!claimed) {
    return { log, status: log.status, duplicatePrevented: true };
  }

  try {
    const res = await emailProvider.send({
      to: normalizedEmail,
      subject: safeSubject,
      body,
      html,
      attachments,
    });

    if (res?.status === 'sent') {
      claimed.status = EMAIL_STATUSES.SENT;
      claimed.sentAt = new Date();
      claimed.providerMessageId = res.providerMessageId || null;
      claimed.failureReason = null;
      claimed.nextRetryAt = null;
      await claimed.save();
      return { log: claimed, status: EMAIL_STATUSES.SENT, providerMessageId: claimed.providerMessageId };
    }

    claimed.status = EMAIL_STATUSES.UNSUPPORTED;
    claimed.failureReason = res?.error || 'Email provider is not configured';
    await claimed.save();
    return { log: claimed, status: EMAIL_STATUSES.UNSUPPORTED, error: claimed.failureReason };
  } catch (err) {
    const canRetry = claimed.attemptCount < (claimed.maxAttempts || DEFAULT_MAX_ATTEMPTS);
    claimed.status = canRetry ? EMAIL_STATUSES.RETRYING : EMAIL_STATUSES.FAILED;
    claimed.failureReason = err.message || 'Email delivery failed';
    claimed.nextRetryAt = canRetry ? new Date(Date.now() + computeBackoffMs(claimed.attemptCount)) : null;
    await claimed.save();
    return { log: claimed, status: claimed.status, error: claimed.failureReason };
  }
}

async function resolveBroadcastRecipients(payload, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can send email broadcasts');
  }

  let targetOrgId = null;
  let scope = 'organization';
  let recipientRoles = Array.isArray(payload.recipientRoles) && payload.recipientRoles.length > 0
    ? [...new Set(payload.recipientRoles.map((r) => String(r).toLowerCase()))]
    : [ROLES.USER];
  let groupIds = Array.isArray(payload.groupIds)
    ? [...new Set(payload.groupIds.map((g) => String(g)).filter(Boolean))]
    : [];

  if (reqUser.role === ROLES.ADMIN) {
    if (payload.allOrganizations === true || !payload.organizationId) {
      scope = 'all_organizations';
      targetOrgId = null;
    } else {
      const org = await Organization.findById(payload.organizationId).lean();
      if (!org || org.status !== ORGANIZATION_STATUS.ACTIVE) {
        throw ApiError.badRequest('Target organization not found or inactive');
      }
      targetOrgId = org._id;
      scope = groupIds.length > 0 ? 'groups' : 'organization';
    }
  } else {
    // People Leader: strictly scoped to own org, permitted groups, and USER role only.
    if (payload.allOrganizations === true) {
      throw ApiError.forbidden('People Leaders cannot send platform-wide broadcasts');
    }
    if (payload.organizationId && String(payload.organizationId) !== String(reqUser.organizationId)) {
      throw ApiError.forbidden('People Leaders cannot send broadcasts to another organization');
    }
    if (recipientRoles.some((r) => r !== ROLES.USER)) {
      throw ApiError.forbidden('People Leaders can only send broadcasts to Users in their authorized groups');
    }
    targetOrgId = reqUser.organizationId;
    const permittedGroups = getLeaderGroupIds(reqUser);
    if (permittedGroups.length === 0) {
      scope = 'organization';
      groupIds = [];
    } else if (groupIds.length > 0) {
      const unauthorizedGroup = groupIds.some((gid) => !permittedGroups.includes(gid));
      if (unauthorizedGroup) {
        throw ApiError.forbidden('Selected group is outside your People Leader scope');
      }
      scope = 'groups';
    } else {
      groupIds = permittedGroups;
      scope = 'groups';
    }
  }

  const userFilter = {
    ...(targetOrgId ? { organizationId: targetOrgId } : {}),
    role: { $in: recipientRoles },
    status: USER_STATUS.ACTIVE,
    deletedAt: null,
    pendingDeletion: { $ne: true },
    email: { $exists: true, $nin: [null, ''] },
  };

  if (groupIds.length > 0) {
    if (targetOrgId) {
      const validGroups = await Collection.countDocuments({
        _id: { $in: groupIds },
        organizationId: targetOrgId,
        pendingDeletion: { $ne: true },
      });
      if (validGroups !== groupIds.length) {
        throw ApiError.badRequest('One or more groupIds do not belong to the target organization');
      }
    }
    userFilter.$or = [
      { collectionId: { $in: groupIds } },
      { 'groupMemberships.collectionId': { $in: groupIds } },
    ];
  }

  const users = await User.find(userFilter)
    .select('_id username email role organizationId')
    .lean();

  // Deduplicate by normalized lowercase email so no recipient receives duplicates
  const deduped = [];
  const seenEmails = new Set();
  for (const u of users) {
    const email = stripCrLf(u.email).toLowerCase();
    if (!email || !emailProvider.isValidRecipientEmail(email) || seenEmails.has(email)) {
      continue;
    }
    seenEmails.add(email);
    deduped.push({
      userId: u._id,
      email,
      username: u.username,
      organizationId: u.organizationId || targetOrgId || null,
    });
  }

  const orgDoc = targetOrgId ? await Organization.findById(targetOrgId).select('name').lean() : null;

  return {
    scope,
    organizationId: targetOrgId,
    organizationName: orgDoc?.name || (scope === 'all_organizations' ? 'All dot SOS Organizations' : 'dot SOS'),
    recipientRoles,
    groupIds,
    recipients: deduped,
  };
}

async function previewBroadcast(payload, reqUser) {
  const resolved = await resolveBroadcastRecipients(payload, reqUser);
  const template = announcementTemplate({
    organizationName: resolved.organizationName,
    title: payload.subject,
    messageBody: payload.message,
    senderName: reqUser.username,
    senderRole: reqUser.role === ROLES.ADMIN ? 'Super Admin' : 'People Leader',
  });

  return {
    scope: resolved.scope,
    organizationId: resolved.organizationId ? String(resolved.organizationId) : null,
    organizationName: resolved.organizationName,
    recipientRoles: resolved.recipientRoles,
    recipientCount: resolved.recipients.length,
    previewSubject: template.subject,
    previewText: template.body,
    previewHtml: template.html,
  };
}

async function sendBroadcast(payload, reqUser) {
  const resolved = await resolveBroadcastRecipients(payload, reqUser);
  if (resolved.recipients.length === 0) {
    throw ApiError.badRequest('No eligible recipients with valid email addresses matched the selected scope');
  }

  const scheduledFor = payload.scheduledFor ? new Date(payload.scheduledFor) : null;
  const isScheduledFuture = scheduledFor && scheduledFor.getTime() > Date.now() + 5000;

  const template = announcementTemplate({
    organizationName: resolved.organizationName,
    title: payload.subject,
    messageBody: payload.message,
    senderName: reqUser.username,
    senderRole: reqUser.role === ROLES.ADMIN ? 'Super Admin' : 'People Leader',
  });

  const broadcast = await EmailBroadcast.create({
    organizationId: resolved.organizationId,
    scope: resolved.scope,
    recipientRoles: resolved.recipientRoles,
    groupIds: resolved.groupIds,
    subject: template.subject,
    bodyPreview: String(payload.message || '').trim().slice(0, 400),
    recipientCount: resolved.recipients.length,
    status: isScheduledFuture ? BROADCAST_STATUSES.SCHEDULED : BROADCAST_STATUSES.SENDING,
    scheduledFor: isScheduledFuture ? scheduledFor : null,
    createdBy: reqUser._id,
  });

  if (isScheduledFuture) {
    await auditService.recordAuditEvent({
      actorId: reqUser._id,
      actorRole: reqUser.role,
      organizationId: resolved.organizationId,
      action: 'email.broadcast.schedule',
      targetResource: 'EmailBroadcast',
      targetId: broadcast._id,
      outcome: 'success',
      metadata: {
        scope: resolved.scope,
        recipientCount: resolved.recipients.length,
        scheduledFor: scheduledFor.toISOString(),
      },
    });
    return { broadcast: broadcast.toJSON(), sentCount: 0, failedCount: 0 };
  }

  let sentCount = 0;
  let failedCount = 0;

  for (let i = 0; i < resolved.recipients.length; i += BROADCAST_BATCH_SIZE) {
    const batch = resolved.recipients.slice(i, i + BROADCAST_BATCH_SIZE);
    // Send individually per recipient so recipient email addresses are NEVER exposed to other recipients.
    // eslint-disable-next-line no-await-in-loop
    const batchResults = await Promise.all(
      batch.map((recipient) =>
        sendTrackedEmail({
          organizationId: recipient.organizationId || resolved.organizationId,
          category: EMAIL_CATEGORIES.BROADCAST,
          broadcastId: broadcast._id,
          recipientUserId: recipient.userId,
          recipientEmail: recipient.email,
          subject: template.subject,
          body: template.body,
          html: template.html,
          createdBy: reqUser._id,
        })
      )
    );
    for (const r of batchResults) {
      if (r.status === EMAIL_STATUSES.SENT) sentCount += 1;
      else failedCount += 1;
    }
  }

  broadcast.sentCount = sentCount;
  broadcast.failedCount = failedCount;
  broadcast.status = sentCount > 0 || failedCount === 0 ? BROADCAST_STATUSES.COMPLETED : BROADCAST_STATUSES.FAILED;
  await broadcast.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: resolved.organizationId,
    action: 'email.broadcast.send',
    targetResource: 'EmailBroadcast',
    targetId: broadcast._id,
    outcome: sentCount > 0 ? 'success' : 'failure',
    metadata: {
      scope: resolved.scope,
      recipientCount: resolved.recipients.length,
      sentCount,
      failedCount,
    },
  });

  return { broadcast: broadcast.toJSON(), sentCount, failedCount };
}

async function listBroadcasts(query = {}, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can view broadcasts');
  }
  const scope = resolveTenantScope(reqUser, query.organizationId);
  const filter = { ...buildOrganizationFilter(scope) };
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    filter.createdBy = reqUser._id;
  }
  const { page, limit, skip } = parsePagination(query, { defaultLimit: 25, maxLimit: 100 });
  const [items, total] = await Promise.all([
    EmailBroadcast.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    EmailBroadcast.countDocuments(filter),
  ]);
  return {
    broadcasts: items.map((b) => ({ ...b, id: String(b._id) })),
    meta: buildPaginationMeta(total, page, limit),
  };
}

async function cancelBroadcast(broadcastId, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can cancel broadcasts');
  }
  if (!mongoose.Types.ObjectId.isValid(broadcastId)) {
    throw ApiError.badRequest('Invalid broadcast ID');
  }
  const broadcast = await EmailBroadcast.findById(broadcastId);
  if (!broadcast) throw ApiError.notFound('Broadcast not found');

  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (String(broadcast.organizationId || '') !== String(reqUser.organizationId || '')) {
      throw ApiError.forbidden('Cross-organization broadcast access denied');
    }
    if (String(broadcast.createdBy) !== String(reqUser._id)) {
      throw ApiError.forbidden('You can only cancel your own scheduled broadcasts');
    }
  }

  if (broadcast.status !== BROADCAST_STATUSES.SCHEDULED) {
    throw ApiError.badRequest('Only scheduled broadcasts can be cancelled');
  }

  broadcast.status = BROADCAST_STATUSES.CANCELLED;
  broadcast.cancelledAt = new Date();
  broadcast.cancelledBy = reqUser._id;
  await broadcast.save();

  return broadcast.toJSON();
}

async function listEmailLogs(query = {}, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can view email logs');
  }
  const scope = resolveTenantScope(reqUser, query.organizationId);
  const filter = { ...buildOrganizationFilter(scope) };

  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    // People Leaders can never access platform-wide logs or other organizations' logs.
    filter.organizationId = reqUser.organizationId;
  }

  if (query.category && Object.values(EMAIL_CATEGORIES).includes(query.category)) {
    filter.category = query.category;
  }
  if (query.status && Object.values(EMAIL_STATUSES).includes(query.status)) {
    filter.status = query.status;
  }
  if (query.search && String(query.search).trim()) {
    const rx = new RegExp(escapeRegex(String(query.search).trim()), 'i');
    filter.$or = [{ recipientEmail: rx }, { subject: rx }, { failureReason: rx }];
  }
  if (query.fromDate || query.toDate) {
    const range = {};
    if (query.fromDate) range.$gte = new Date(query.fromDate);
    if (query.toDate) range.$lte = new Date(query.toDate);
    filter.createdAt = range;
  }

  const { page, limit, skip } = parsePagination(query, { defaultLimit: 30, maxLimit: 100 });
  const [items, total] = await Promise.all([
    EmailLog.find(filter)
      .populate('organizationId', 'name code')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    EmailLog.countDocuments(filter),
  ]);

  return {
    logs: items.map((l) => ({
      ...l,
      id: String(l._id),
      organizationName: l.organizationId?.name || (l.organizationId ? '' : 'Platform'),
    })),
    meta: buildPaginationMeta(total, page, limit),
  };
}

async function retryEmailLog(logId, reqUser, { bypassBackoff = false } = {}) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can retry emails');
  }
  if (!mongoose.Types.ObjectId.isValid(logId)) {
    throw ApiError.badRequest('Invalid email log ID');
  }
  const log = await EmailLog.findById(logId);
  if (!log) throw ApiError.notFound('Email log not found');

  if (reqUser.role === ROLES.PEOPLE_LEADER && String(log.organizationId || '') !== String(reqUser.organizationId || '')) {
    throw ApiError.forbidden('Cross-organization email retry denied');
  }

  if (log.category === EMAIL_CATEGORIES.INVITATION) {
    throw ApiError.badRequest(
      'Invitation emails cannot be replayed from logs; use Invitation Resend so the previous token is invalidated.'
    );
  }

  if ([EMAIL_STATUSES.SENT, EMAIL_STATUSES.DELIVERED].includes(log.status)) {
    throw ApiError.conflict('Email has already been sent or delivered');
  }

  if (log.attemptCount >= (log.maxAttempts || DEFAULT_MAX_ATTEMPTS)) {
    throw ApiError.badRequest(`Maximum retry attempts (${log.maxAttempts || DEFAULT_MAX_ATTEMPTS}) reached`);
  }

  if (!bypassBackoff && log.nextRetryAt && log.nextRetryAt.getTime() > Date.now()) {
    throw ApiError.badRequest(`Retry backoff active until ${log.nextRetryAt.toISOString()}`);
  }

  const result = await sendTrackedEmail({
    existingLog: log,
    organizationId: log.organizationId,
    category: log.category,
    recipientUserId: log.recipientUserId,
    recipientEmail: log.recipientEmail,
    subject: log.subject,
    body: `Retry delivery for: ${log.subject}`,
    createdBy: reqUser._id,
  });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: log.organizationId,
    action: 'email.retry',
    targetResource: 'EmailLog',
    targetId: log._id,
    outcome: result.status === EMAIL_STATUSES.SENT ? 'success' : 'failure',
    metadata: { category: log.category, attemptCount: result.log.attemptCount, status: result.status },
  });

  return result.log.toJSON();
}

function verifyWebhookSecret(headers = {}) {
  const configuredSecret = env.email.resendWebhookSecret;
  if (!configuredSecret) {
    return true;
  }
  const provided = String(headers['x-resend-webhook-secret'] || headers['svix-signature'] || '').trim();
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(String(configuredSecret));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleResendWebhook(payload = {}, headers = {}) {
  if (!verifyWebhookSecret(headers)) {
    throw ApiError.unauthorized('Invalid webhook signature');
  }

  const eventType = String(payload.type || '').toLowerCase();
  const messageId = payload?.data?.email_id || payload?.data?.id || null;
  if (!messageId) {
    return { updated: false, reason: 'No provider message ID in webhook payload' };
  }

  const log = await EmailLog.findOne({ providerMessageId: String(messageId) });
  if (!log) {
    return { updated: false, reason: 'Matching email log not found' };
  }

  if (eventType === 'email.delivered') {
    log.status = EMAIL_STATUSES.DELIVERED;
    log.deliveredAt = new Date();
    log.failureReason = null;
    await log.save();
    return { updated: true, status: EMAIL_STATUSES.DELIVERED, logId: String(log._id) };
  }

  if (['email.bounced', 'email.complained', 'email.failed'].includes(eventType)) {
    log.status = EMAIL_STATUSES.FAILED;
    log.failureReason = payload?.data?.reason || eventType;
    await log.save();
    return { updated: true, status: EMAIL_STATUSES.FAILED, logId: String(log._id) };
  }

  return { updated: false, reason: `Ignored event type ${eventType}` };
}

function getProviderHealth(reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Provider health details are restricted to Super Admin and People Leaders');
  }
  return emailProvider.getHealthStatus();
}

async function deleteEmailLog(logId, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can delete email delivery logs');
  }
  const log = await EmailLog.findById(logId);
  if (!log) {
    throw ApiError.notFound('Email log not found');
  }
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (!log.organizationId || String(log.organizationId) !== String(reqUser.organizationId)) {
      throw ApiError.forbidden('Cannot delete email logs from another organization');
    }
  }

  const snapshot = {
    id: String(log._id),
    category: log.category,
    recipientEmail: log.recipientEmail,
    status: log.status,
    organizationId: log.organizationId ? String(log.organizationId) : null,
  };

  await EmailLog.deleteOne({ _id: log._id });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: log.organizationId || null,
    action: 'email_log.delete',
    targetResource: 'EmailLog',
    targetId: log._id,
    outcome: 'success',
    metadata: snapshot,
  });

  return { deletedId: String(log._id) };
}

async function listEmailRecipients(query = {}, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can view email recipients');
  }

  let targetOrgId = null;
  if (reqUser.role === ROLES.ADMIN) {
    if (query.organizationId) {
      targetOrgId = query.organizationId;
    }
  } else {
    if (query.organizationId && String(query.organizationId) !== String(reqUser.organizationId)) {
      throw ApiError.forbidden('People Leaders cannot view recipients from another organization');
    }
    targetOrgId = reqUser.organizationId;
  }

  const filter = {
    ...(targetOrgId ? { organizationId: targetOrgId } : {}),
    role: { $in: [ROLES.USER, ROLES.PEOPLE_LEADER] },
    status: USER_STATUS.ACTIVE,
    deletedAt: null,
    pendingDeletion: { $ne: true },
    email: { $exists: true, $nin: [null, ''] },
  };

  if (query.search && String(query.search).trim()) {
    const regex = new RegExp(String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ username: regex }, { email: regex }];
  }

  const docs = await User.find(filter)
    .select('_id username email role organizationId')
    .populate('organizationId', 'name')
    .sort({ username: 1, email: 1 })
    .lean();

  const users = [];
  const peopleLeaders = [];
  for (const doc of docs) {
    const email = stripCrLf(doc.email || '').toLowerCase();
    if (!email || !emailProvider.isValidRecipientEmail(email)) continue;
    const item = {
      id: String(doc._id),
      username: doc.username || '',
      email,
      role: doc.role,
      organizationId: doc.organizationId?._id ? String(doc.organizationId._id) : (doc.organizationId ? String(doc.organizationId) : null),
      organizationName: doc.organizationId?.name || '',
    };
    if (doc.role === ROLES.PEOPLE_LEADER) {
      peopleLeaders.push(item);
    } else if (doc.role === ROLES.USER) {
      users.push(item);
    }
  }

  return {
    users,
    peopleLeaders,
    counts: {
      users: users.length,
      peopleLeaders: peopleLeaders.length,
    },
  };
}

module.exports = {
  sendTrackedEmail,
  previewBroadcast,
  sendBroadcast,
  listBroadcasts,
  cancelBroadcast,
  listEmailLogs,
  listEmailRecipients,
  retryEmailLog,
  deleteEmailLog,
  handleResendWebhook,
  getProviderHealth,
  computeBackoffMs,
};

