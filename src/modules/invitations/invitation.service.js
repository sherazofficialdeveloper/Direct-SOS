const crypto = require('crypto');
const mongoose = require('mongoose');
const Invitation = require('./invitation.model');
const { INVITATION_STATUS } = require('./invitation.model');
const Organization = require('../organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../organizations/organization.model');
const Collection = require('../collections/collection.model');
const User = require('../users/user.model');
const auditService = require('../audit/audit.service');
const emailProvider = require('../../services/email/email.provider');
const emailService = require('../emails/email.service');
const {
  userInvitationTemplate,
  peopleLeaderInvitationTemplate,
} = require('../emails/email.templates');
const { EMAIL_CATEGORIES } = require('../emails/emailLog.model');
const ApiError = require('../../utils/ApiError');
const env = require('../../config/env');
const { ROLES } = require('../../constants/roles');
const { USER_STATUS } = require('../../constants/sosConstants');
const { hashPassword } = require('../../utils/password');
const { resolveTenantScope, buildOrganizationFilter } = require('../../utils/tenantScope');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const escapeRegex = require('../../utils/escapeRegex');

const INVITATION_TTL_MS = 24 * 60 * 60 * 1000;

function generateRawToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '').trim()).digest('hex');
}

function getLeaderPermittedGroupIds(reqUser) {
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

function buildInvitationEmailContent({ organizationName, intendedRole, rawToken, expiresAt, fullName }) {
  const universalUrl = `${String(env.appLinks.universalBaseUrl).replace(/\/$/, '')}/invite?token=${encodeURIComponent(rawToken)}`;
  const deepLinkUrl = `directsos://invite?token=${encodeURIComponent(rawToken)}`;

  if (intendedRole === ROLES.PEOPLE_LEADER) {
    return peopleLeaderInvitationTemplate({
      organizationName,
      fullName,
      universalUrl,
      deepLinkUrl,
      webPortalUrl: env.appLinks.webPortalUrl,
      expiresAt,
    });
  }

  return userInvitationTemplate({
    organizationName,
    fullName,
    universalUrl,
    deepLinkUrl,
    playStoreUrl: env.appLinks.playStoreUrl,
    appStoreUrl: env.appLinks.appStoreUrl,
    expiresAt,
  });
}

async function sendInvitationEmail({ invitation, organizationName, rawToken }) {
  const { subject, body, html } = buildInvitationEmailContent({
    organizationName,
    intendedRole: invitation.intendedRole,
    rawToken,
    expiresAt: invitation.expiresAt,
    fullName: invitation.fullName,
  });

  const tracked = await emailService.sendTrackedEmail({
    organizationId: invitation.organizationId,
    category: EMAIL_CATEGORIES.INVITATION,
    recipientEmail: invitation.email,
    subject,
    body,
    html,
    createdBy: invitation.createdBy,
  });

  if (tracked.status === 'sent') {
    invitation.deliveryStatus = 'sent';
    invitation.deliveryError = null;
  } else if (tracked.status === 'unsupported') {
    invitation.deliveryStatus = 'unsupported';
    invitation.deliveryError = tracked.error || 'Email provider is not configured';
  } else {
    invitation.deliveryStatus = 'failed';
    invitation.deliveryError = tracked.error || 'Failed to send invitation email';
  }
  invitation.lastSentAt = new Date();
  await invitation.save();
  return invitation;
}

async function resolveScopeAndValidateInvitationInput(payload, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can create invitations');
  }

  const intendedRole = String(payload.intendedRole || ROLES.USER).trim().toLowerCase();
  if (intendedRole === ROLES.ADMIN) {
    throw ApiError.forbidden('Invitations cannot be used to create Super Admin accounts');
  }
  if (![ROLES.USER, ROLES.PEOPLE_LEADER].includes(intendedRole)) {
    throw ApiError.badRequest('intendedRole must be "user" or "people leader"');
  }

  if (reqUser.role === ROLES.PEOPLE_LEADER && intendedRole !== ROLES.USER) {
    throw ApiError.forbidden('People Leaders can only invite Users within their authorized scope');
  }

  let organizationId;
  if (reqUser.role === ROLES.ADMIN) {
    organizationId = payload.organizationId || reqUser.organizationId;
    if (!organizationId || !mongoose.Types.ObjectId.isValid(organizationId)) {
      throw ApiError.badRequest('Valid organizationId is required');
    }
  } else {
    organizationId = reqUser.organizationId;
    if (payload.organizationId && String(payload.organizationId) !== String(organizationId)) {
      throw ApiError.forbidden('People Leaders cannot invite users into another organization');
    }
  }

  const org = await Organization.findById(organizationId).lean();
  if (!org) {
    throw ApiError.notFound('Organization not found');
  }
  if (org.status !== ORGANIZATION_STATUS.ACTIVE) {
    throw ApiError.badRequest('Cannot create invitations for an inactive organization');
  }

  const requestedGroupIds = Array.isArray(payload.groupIds)
    ? [...new Set(payload.groupIds.map((id) => String(id)).filter(Boolean))]
    : [];

  if (requestedGroupIds.length > 0) {
    const groups = await Collection.find({
      _id: { $in: requestedGroupIds },
      organizationId: org._id,
      pendingDeletion: { $ne: true },
    }).lean();
    if (groups.length !== requestedGroupIds.length) {
      throw ApiError.badRequest('One or more groupIds do not belong to the target organization');
    }
  }

  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const permittedGroupIds = getLeaderPermittedGroupIds(reqUser);
    if (requestedGroupIds.length === 0) {
      if (permittedGroupIds.length > 0) {
        requestedGroupIds.push(permittedGroupIds[0]);
      }
    } else {
      const unauthorized = requestedGroupIds.some((gid) => !permittedGroupIds.includes(gid));
      if (unauthorized) {
        throw ApiError.forbidden('People Leaders can only assign users to their authorized groups');
      }
    }
  }

  return { org, intendedRole, groupIds: requestedGroupIds };
}

async function createInvitation(payload, reqUser, { skipEmail = false } = {}) {
  const { org, intendedRole, groupIds } = await resolveScopeAndValidateInvitationInput(payload, reqUser);
  const email = String(payload.email || '').trim().toLowerCase();
  const username = String(payload.username || '').trim();

  const existingUser = await User.findOne({ email, deletedAt: null }).lean();
  if (existingUser) {
    throw ApiError.conflict(`An active or existing account already exists for ${email}`);
  }
  if (username) {
    const existingUsernameUser = await User.findOne({ username, deletedAt: null }).lean();
    if (existingUsernameUser) {
      throw ApiError.conflict(`Username "${username}" is already taken`);
    }
  }

  const now = new Date();
  const existingPending = await Invitation.findOne({
    organizationId: org._id,
    email,
    status: INVITATION_STATUS.PENDING,
    expiresAt: { $gt: now },
  }).lean();
  if (existingPending) {
    throw ApiError.conflict(`A pending invitation already exists for ${email}. Use Resend or Revoke in Invitation Management.`);
  }

  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

  const invitation = await Invitation.create({
    organizationId: org._id,
    email,
    fullName: String(payload.fullName || '').trim(),
    username,
    mobileNumber: String(payload.mobileNumber || '').trim(),
    intendedRole,
    groupIds,
    tokenHash,
    expiresAt,
    status: INVITATION_STATUS.PENDING,
    createdBy: reqUser._id,
  });

  if (!skipEmail) {
    await sendInvitationEmail({ invitation, organizationName: org.name, rawToken });
  }

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: org._id,
    action: 'invitation.create',
    targetResource: 'Invitation',
    targetId: invitation._id,
    outcome: 'success',
    metadata: {
      email: invitation.email,
      intendedRole: invitation.intendedRole,
      groupCount: groupIds.length,
      deliveryStatus: invitation.deliveryStatus,
    },
  });

  const safeObj = invitation.toJSON();
  return { invitation: safeObj, organizationName: org.name };
}

async function listInvitations(query = {}, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can view invitations');
  }

  const scope = resolveTenantScope(reqUser, query.organizationId);
  const filter = { ...buildOrganizationFilter(scope) };

  if (query.status && Object.values(INVITATION_STATUS).includes(query.status)) {
    filter.status = query.status;
  }
  if (query.search && String(query.search).trim()) {
    const rx = new RegExp(escapeRegex(String(query.search).trim()), 'i');
    filter.$or = [{ email: rx }, { fullName: rx }];
  }
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const permittedGroupIds = getLeaderPermittedGroupIds(reqUser);
    filter.intendedRole = ROLES.USER;
    filter.$and = [
      {
        $or: [
          { createdBy: reqUser._id },
          ...(permittedGroupIds.length > 0 ? [{ groupIds: { $in: permittedGroupIds } }] : []),
        ],
      },
    ];
  }

  // Opportunistically mark expired pending invitations in scope
  await Invitation.updateMany(
    { ...filter, status: INVITATION_STATUS.PENDING, expiresAt: { $lte: new Date() } },
    { $set: { status: INVITATION_STATUS.EXPIRED } }
  );

  const { page, limit, skip } = parsePagination(query, { defaultLimit: 50, maxLimit: 100 });
  const [items, total] = await Promise.all([
    Invitation.find(filter)
      .populate('organizationId', 'name code')
      .populate('groupIds', 'name type')
      .populate('createdBy', 'username email role')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Invitation.countDocuments(filter),
  ]);

  return {
    invitations: items.map((item) => ({
      ...item,
      id: String(item._id),
      organizationName: item.organizationId?.name || '',
    })),
    meta: buildPaginationMeta(total, page, limit),
  };
}

async function getAuthorizedInvitation(invitationId, reqUser) {
  if (!mongoose.Types.ObjectId.isValid(invitationId)) {
    throw ApiError.badRequest('Invalid invitation ID');
  }
  const invitation = await Invitation.findById(invitationId);
  if (!invitation) {
    throw ApiError.notFound('Invitation not found');
  }

  if (reqUser.role === ROLES.ADMIN) {
    return invitation;
  }
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (String(invitation.organizationId) !== String(reqUser.organizationId)) {
      throw ApiError.forbidden('Cross-organization invitation access denied');
    }
    if (invitation.intendedRole !== ROLES.USER) {
      throw ApiError.forbidden('People Leaders cannot manage People Leader invitations');
    }
    const permittedGroupIds = getLeaderPermittedGroupIds(reqUser);
    const invGroupIds = (invitation.groupIds || []).map((g) => String(g));
    const sharesGroup = invGroupIds.some((gid) => permittedGroupIds.includes(gid));
    if (String(invitation.createdBy) !== String(reqUser._id) && !sharesGroup) {
      throw ApiError.forbidden('Invitation is outside your authorized group scope');
    }
    return invitation;
  }
  throw ApiError.forbidden('Not authorized to manage invitations');
}

async function resendInvitation(invitationId, reqUser) {
  const invitation = await getAuthorizedInvitation(invitationId, reqUser);
  if (invitation.status === INVITATION_STATUS.ACCEPTED) {
    throw ApiError.conflict('Accepted invitations cannot be resent');
  }
  if (invitation.status === INVITATION_STATUS.REVOKED) {
    throw ApiError.badRequest('Revoked invitations cannot be resent; create a new invitation');
  }

  const org = await Organization.findById(invitation.organizationId).lean();
  if (!org || org.status !== ORGANIZATION_STATUS.ACTIVE) {
    throw ApiError.badRequest('Organization is missing or inactive');
  }

  // Generate new token & overwrite tokenHash so the previous token is immediately invalidated.
  const rawToken = generateRawToken();
  invitation.tokenHash = hashToken(rawToken);
  invitation.expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  invitation.status = INVITATION_STATUS.PENDING;
  invitation.resendCount = (invitation.resendCount || 0) + 1;
  await invitation.save();

  await sendInvitationEmail({ invitation, organizationName: org.name, rawToken });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: invitation.organizationId,
    action: 'invitation.resend',
    targetResource: 'Invitation',
    targetId: invitation._id,
    outcome: 'success',
    metadata: { email: invitation.email, resendCount: invitation.resendCount, deliveryStatus: invitation.deliveryStatus },
  });

  return invitation.toJSON();
}

async function resendAllPendingInvitations(query = {}, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can resend invitations');
  }
  const scope = resolveTenantScope(reqUser, query.organizationId);
  const filter = {
    ...buildOrganizationFilter(scope),
    status: { $in: [INVITATION_STATUS.PENDING, INVITATION_STATUS.EXPIRED] },
  };
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    filter.intendedRole = ROLES.USER;
    filter.createdBy = reqUser._id;
  }

  const eligible = await Invitation.find(filter).limit(100);
  const results = { total: eligible.length, resent: 0, skipped: 0, failed: 0 };
  for (const inv of eligible) {
    try {
      const existingActive = await User.findOne({
        email: inv.email,
        status: USER_STATUS.ACTIVE,
        deletedAt: null,
      }).lean();
      if (existingActive) {
        results.skipped += 1;
        continue;
      }
      await resendInvitation(inv._id, reqUser);
      results.resent += 1;
    } catch {
      results.failed += 1;
    }
  }
  return results;
}

async function revokeInvitation(invitationId, reqUser) {
  const invitation = await getAuthorizedInvitation(invitationId, reqUser);
  if (invitation.status === INVITATION_STATUS.ACCEPTED) {
    throw ApiError.conflict('Accepted invitations cannot be revoked');
  }

  invitation.status = INVITATION_STATUS.REVOKED;
  invitation.revokedAt = new Date();
  invitation.revokedBy = reqUser._id;
  await invitation.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: invitation.organizationId,
    action: 'invitation.revoke',
    targetResource: 'Invitation',
    targetId: invitation._id,
    outcome: 'success',
    metadata: { email: invitation.email },
  });

  return invitation.toJSON();
}

async function verifyInvitationToken(rawToken) {
  const tokenHash = hashToken(rawToken);
  const invitation = await Invitation.findOne({ tokenHash })
    .populate('organizationId', 'name code status')
    .populate('groupIds', 'name type');

  if (!invitation) {
    throw ApiError.notFound('Invalid invitation link or token');
  }
  if (invitation.status === INVITATION_STATUS.REVOKED) {
    throw ApiError.badRequest('This invitation has been revoked');
  }
  if (invitation.status === INVITATION_STATUS.ACCEPTED) {
    throw ApiError.conflict('This invitation has already been accepted');
  }
  if (invitation.expiresAt <= new Date() || invitation.status === INVITATION_STATUS.EXPIRED) {
    if (invitation.status !== INVITATION_STATUS.EXPIRED) {
      invitation.status = INVITATION_STATUS.EXPIRED;
      await invitation.save();
    }
    throw ApiError.badRequest('This invitation has expired');
  }
  if (!invitation.organizationId || invitation.organizationId.status !== ORGANIZATION_STATUS.ACTIVE) {
    throw ApiError.badRequest('The invited organization is inactive');
  }

  return {
    id: String(invitation._id),
    email: invitation.email,
    fullName: invitation.fullName,
    mobileNumber: invitation.mobileNumber,
    intendedRole: invitation.intendedRole,
    organizationId: String(invitation.organizationId._id),
    organizationName: invitation.organizationId.name,
    groups: (invitation.groupIds || []).map((g) => ({ id: String(g._id), name: g.name, type: g.type })),
    expiresAt: invitation.expiresAt,
    mobileOnly: invitation.intendedRole === ROLES.USER,
    appInstallUrls: {
      android: env.appLinks.playStoreUrl,
      ios: env.appLinks.appStoreUrl,
    },
  };
}

async function acceptInvitation(payload, reqMeta = {}) {
  const tokenHash = hashToken(payload.token);
  const existing = await Invitation.findOne({ tokenHash }).populate('organizationId', 'name status');

  if (!existing) {
    throw ApiError.notFound('Invalid invitation token');
  }
  if (existing.status === INVITATION_STATUS.REVOKED) {
    throw ApiError.badRequest('This invitation has been revoked');
  }
  if (existing.status === INVITATION_STATUS.ACCEPTED) {
    throw ApiError.conflict('This invitation has already been accepted');
  }
  if (existing.expiresAt <= new Date() || existing.status === INVITATION_STATUS.EXPIRED) {
    if (existing.status !== INVITATION_STATUS.EXPIRED) {
      existing.status = INVITATION_STATUS.EXPIRED;
      await existing.save();
    }
    throw ApiError.badRequest('This invitation has expired');
  }
  if (!existing.organizationId || existing.organizationId.status !== ORGANIZATION_STATUS.ACTIVE) {
    throw ApiError.badRequest('The invited organization is inactive');
  }

  const clientPlatform = String(payload.clientPlatform || reqMeta.clientPlatform || '').trim().toLowerCase();
  if (existing.intendedRole === ROLES.USER && !['android', 'ios'].includes(clientPlatform)) {
    throw ApiError.forbidden('User accounts can only be activated inside the Dot SOS mobile application (Android or iOS)');
  }

  const duplicateEmailUser = await User.findOne({ email: existing.email, deletedAt: null }).lean();
  if (duplicateEmailUser) {
    throw ApiError.conflict('An account with this email already exists');
  }

  const baseUsername = String(
    payload.username || existing.username || existing.fullName || existing.email.split('@')[0]
  ).trim();
  let username = baseUsername || `user_${Date.now()}`;
  const usernameTaken = await User.findOne({ username }).lean();
  if (usernameTaken) {
    username = `${username}_${crypto.randomBytes(2).toString('hex')}`;
  }

  const mobileNumber = String(payload.mobileNumber || existing.mobileNumber || '').trim()
    || `04${crypto.randomInt(10000000, 99999999)}`;

  const mobileTaken = await User.findOne({ mobileNumber }).lean();
  if (mobileTaken) {
    throw ApiError.conflict('Mobile number is already registered to another account');
  }

  // Atomic single-use claim BEFORE creating user so concurrent replays fail cleanly.
  const claimed = await Invitation.findOneAndUpdate(
    {
      _id: existing._id,
      tokenHash,
      status: INVITATION_STATUS.PENDING,
      expiresAt: { $gt: new Date() },
    },
    {
      $set: {
        status: INVITATION_STATUS.ACCEPTED,
        acceptedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  if (!claimed) {
    throw ApiError.conflict('This invitation has already been accepted or invalidated');
  }

  const passwordHash = await hashPassword(payload.password);
  const groupIds = (existing.groupIds || []).map((g) => g);
  const membershipRole = existing.intendedRole === ROLES.PEOPLE_LEADER ? 'people leader' : 'user';

  const user = await User.create({
    fullName: existing.fullName || '',
    username,
    email: existing.email,
    mobileNumber,
    passwordHash,
    role: existing.intendedRole,
    status: USER_STATUS.ACTIVE,
    organizationId: existing.organizationId._id,
    collectionId: groupIds[0] || null,
    groupMemberships: groupIds.map((gid) => ({
      collectionId: gid,
      role: membershipRole,
    })),
    adminCreated: true,
  });

  claimed.acceptedUserId = user._id;
  await claimed.save();

  await auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: user.organizationId,
    action: 'invitation.accept',
    targetResource: 'Invitation',
    targetId: claimed._id,
    outcome: 'success',
    metadata: {
      email: existing.email,
      intendedRole: existing.intendedRole,
      clientPlatform: clientPlatform || 'unspecified',
    },
  });

  return {
    user: {
      id: String(user._id),
      username: user.username,
      email: user.email,
      role: user.role,
      organizationId: String(user.organizationId),
      collectionId: user.collectionId ? String(user.collectionId) : null,
    },
    organizationName: existing.organizationId.name,
  };
}

async function deleteInvitation(invitationId, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leaders can delete invitations');
  }
  const invitation = await Invitation.findById(invitationId);
  if (!invitation) {
    throw ApiError.notFound('Invitation not found');
  }
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (String(invitation.organizationId) !== String(reqUser.organizationId)) {
      throw ApiError.forbidden('Cannot delete an invitation from another organization');
    }
    if (invitation.intendedRole !== ROLES.USER) {
      throw ApiError.forbidden('People Leaders can only manage User invitations');
    }
  }
  if (![INVITATION_STATUS.REVOKED, INVITATION_STATUS.EXPIRED].includes(invitation.status)) {
    throw ApiError.badRequest('Only revoked or expired invitations can be deleted');
  }

  await Invitation.deleteOne({ _id: invitation._id });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: invitation.organizationId,
    action: 'invitation.delete',
    targetResource: 'Invitation',
    targetId: invitation._id,
    outcome: 'success',
    metadata: {
      email: invitation.email,
      status: invitation.status,
      intendedRole: invitation.intendedRole,
    },
  });

  return { deletedId: String(invitation._id) };
}

module.exports = {
  createInvitation,
  listInvitations,
  resendInvitation,
  resendAllPendingInvitations,
  revokeInvitation,
  deleteInvitation,
  verifyInvitationToken,
  acceptInvitation,
  hashToken,
};

