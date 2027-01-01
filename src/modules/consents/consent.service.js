const crypto = require('crypto');
const mongoose = require('mongoose');
const Agreement = require('./agreement.model');
const ConsentRecord = require('./consentRecord.model');
const AppAccessException = require('./appAccessException.model');
const { EXCEPTION_STATUS } = require('./appAccessException.model');
const User = require('../users/user.model');
const Organization = require('../organizations/organization.model');
const AuditLog = require('../audit/auditLog.model');
const auditService = require('../audit/audit.service');
const storageProvider = require('../../services/storage/storage.provider');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { USER_STATUS } = require('../../constants/sosConstants');
const { resolveTenantScope, buildOrganizationFilter, assertSameOrganization, assertOrganizationFeature } = require('../../utils/tenantScope');

const MAX_SIGNATURE_BYTES = 256 * 1024;

function getLeaderGroupIds(reqUser) {
  const ids = new Set();
  if (reqUser.collectionId) {
    ids.add(String(reqUser.collectionId._id || reqUser.collectionId));
  }
  for (const m of reqUser.groupMemberships || []) {
    const cid = m?.collectionId?._id || m?.collectionId;
    if (cid) ids.add(String(cid));
  }
  return Array.from(ids);
}

function getUserGroupIds(user) {
  const ids = new Set();
  if (user.collectionId) {
    ids.add(String(user.collectionId._id || user.collectionId));
  }
  for (const m of user.groupMemberships || []) {
    const cid = m?.collectionId?._id || m?.collectionId;
    if (cid) ids.add(String(cid));
  }
  return Array.from(ids);
}

function sanitizeSvgPath(d) {
  const raw = String(d || '').trim();
  if (!raw || raw.length > 20000) return '';
  if (!/^[MLCQSTAZmlcqstaz0-9.,\s-]+$/.test(raw)) {
    throw ApiError.badRequest('Signature path contains invalid characters');
  }
  return raw;
}

function buildSignatureSvgBuffer(signatureData) {
  const width = Math.min(1200, Math.max(100, Number(signatureData?.width) || 320));
  const height = Math.min(800, Math.max(60, Number(signatureData?.height) || 140));
  const rawPaths = Array.isArray(signatureData?.paths) ? signatureData.paths : [];
  const cleanPaths = rawPaths.map(sanitizeSvgPath).filter(Boolean);
  if (cleanPaths.length === 0) {
    throw ApiError.badRequest('A valid finger-drawn signature is required');
  }
  const pathTags = cleanPaths
    .map((d) => `<path d="${d}" fill="none" stroke="#111827" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />`)
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${pathTags}</svg>`;
  const buffer = Buffer.from(svg, 'utf8');
  if (buffer.length > MAX_SIGNATURE_BYTES) {
    throw ApiError.badRequest('Signature payload exceeds maximum allowed size');
  }
  return buffer;
}

async function publishAgreement({ key, title, content, organizationId = null, mandatory = true, effectiveAt }, reqUser) {
  const normalizedKey = String(key || '').trim().toLowerCase();
  const orgId = organizationId || null;

  const latest = await Agreement.findOne({ key: normalizedKey, organizationId: orgId })
    .sort({ version: -1 })
    .lean();

  const nextVersion = latest ? latest.version + 1 : 1;
  const contentHash = crypto.createHash('sha256').update(String(content), 'utf8').digest('hex');

  await Agreement.updateMany(
    { key: normalizedKey, organizationId: orgId, isActive: true },
    { $set: { isActive: false } }
  );

  const agreement = await Agreement.create({
    organizationId: orgId,
    key: normalizedKey,
    title: title.trim(),
    version: nextVersion,
    content: content.trim(),
    contentHash,
    effectiveAt: effectiveAt ? new Date(effectiveAt) : new Date(),
    mandatory: mandatory !== false,
    isActive: true,
    createdBy: reqUser._id,
  });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: orgId,
    action: 'consent.agreement.publish',
    targetResource: 'Agreement',
    targetId: agreement._id,
    outcome: 'success',
    metadata: {
      key: agreement.key,
      version: agreement.version,
      contentHash: agreement.contentHash,
      mandatory: agreement.mandatory,
    },
  });

  return agreement;
}

async function getApplicableAgreements(organizationId = null) {
  const now = new Date();
  const query = {
    isActive: true,
    effectiveAt: { $lte: now },
    $or: organizationId ? [{ organizationId }, { organizationId: null }] : [{ organizationId: null }],
  };
  const all = await Agreement.find(query).sort({ version: -1 }).lean();

  // Org-specific agreement takes precedence over platform-wide default for the same key
  const byKey = new Map();
  for (const ag of all) {
    const existing = byKey.get(ag.key);
    if (!existing) {
      byKey.set(ag.key, ag);
    } else if (!existing.organizationId && ag.organizationId) {
      byKey.set(ag.key, ag);
    }
  }
  return Array.from(byKey.values()).map((ag) => ({
    ...ag,
    id: String(ag._id),
  }));
}

async function stopActiveNormalTrackingForUser(userId, reqUser, reason) {
  const NormalTrackingSession = mongoose.models.NormalTrackingSession;
  if (!NormalTrackingSession) return;
  const activeSessions = await NormalTrackingSession.find({ userId, status: 'active' });
  for (const s of activeSessions) {
    s.status = 'stopped_by_user';
    s.stoppedAt = new Date();
    s.stoppedByUserId = reqUser._id || userId;
    s.stoppedByName = reqUser.username || 'User';
    s.stoppedByRole = reqUser.role || 'user';
    s.stopReason = reason;
    s.stopSource = 'consent_revoked';
    await s.save();
  }
}

async function getUserConsentStatus(userId, organizationId = null) {
  const agreements = await getApplicableAgreements(organizationId);
  const mandatoryAgreements = agreements.filter((a) => a.mandatory);

  const [records, activeException] = await Promise.all([
    ConsentRecord.find({ userId }).sort({ updatedAt: -1, acceptedAt: -1 }).lean(),
    AppAccessException.findOne({ userId, status: EXCEPTION_STATUS.ACTIVE }).sort({ grantedAt: -1 }).lean(),
  ]);

  const latestByKeyVersion = new Map();
  for (const r of records) {
    const kv = `${r.agreementKey}:${r.agreementVersion}`;
    if (!latestByKeyVersion.has(kv)) latestByKeyVersion.set(kv, r);
  }
  const acceptedByKeyVersion = new Set(
    Array.from(latestByKeyVersion.entries())
      .filter(([, r]) => (r.decision || 'accepted') === 'accepted')
      .map(([kv]) => kv)
  );
  const pendingAgreements = mandatoryAgreements.filter(
    (ag) => !acceptedByKeyVersion.has(`${ag.key}:${ag.version}`)
  );

  const locationAgreement = agreements.find((a) => a.key === 'location_tracking') || null;
  const locationRecord = locationAgreement
    ? latestByKeyVersion.get(`${locationAgreement.key}:${locationAgreement.version}`) || null
    : null;
  const locationTrackingConsented = locationAgreement
    ? Boolean(locationRecord && (locationRecord.decision || 'accepted') === 'accepted')
    : true;

  return {
    agreements,
    pendingAgreements,
    acceptedRecords: records
      .filter((r) => (r.decision || 'accepted') === 'accepted')
      .map((r) => ({ ...r, id: String(r._id) })),
    rejectedRecords: records
      .filter((r) => r.decision === 'rejected' || r.decision === 'withdrawn')
      .map((r) => ({ ...r, id: String(r._id) })),
    activeException: activeException ? { ...activeException, id: String(activeException._id) } : null,
    hasActiveAppAccessException: Boolean(activeException),
    requiresConsentGate: pendingAgreements.length > 0 && !activeException,
    locationTrackingConsented,
    locationDecision: locationRecord?.decision || (locationTrackingConsented ? 'accepted' : 'pending'),
  };
}

async function acceptConsent({ agreementId, acceptedCheckbox, signatureData }, reqUser) {
  if (acceptedCheckbox !== true) {
    throw ApiError.badRequest('You must tick the acceptance checkbox');
  }

  const agreement = await Agreement.findById(agreementId);
  if (!agreement || !agreement.isActive) {
    throw ApiError.notFound('Active agreement not found');
  }

  const userOrgId = reqUser.organizationId ? String(reqUser.organizationId) : null;
  if (agreement.organizationId && String(agreement.organizationId) !== userOrgId) {
    throw ApiError.forbidden('This agreement does not belong to your organization');
  }

  const existing = await ConsentRecord.findOne({
    userId: reqUser._id,
    agreementKey: agreement.key,
    agreementVersion: agreement.version,
  });
  if (existing && (existing.decision || 'accepted') === 'accepted') {
    throw ApiError.conflict('You have already accepted this agreement version');
  }

  const buffer = buildSignatureSvgBuffer(signatureData);
  const signatureHash = crypto.createHash('sha256').update(buffer).digest('hex');
  const orgSegment = userOrgId || 'unassigned';
  const storageRef = await storageProvider.store({
    buffer,
    folder: `organizations/${orgSegment}/consents/${String(reqUser._id)}/${String(agreement._id)}`,
    originalFilename: 'signature.svg',
    contentType: 'image/svg+xml',
  });

  let record;
  if (existing) {
    existing.decision = 'accepted';
    existing.decisionReason = '';
    existing.acceptedCheckbox = true;
    existing.agreementTextSnapshot = agreement.content;
    existing.agreementContentHash = agreement.contentHash;
    existing.signatureStorageRef = storageRef;
    existing.signatureMimeType = 'image/svg+xml';
    existing.signatureHash = signatureHash;
    existing.signatureByteLength = buffer.length;
    existing.acceptedAt = new Date();
    existing.rejectedAt = null;
    existing.withdrawnAt = null;
    record = await existing.save();
  } else {
    try {
      record = await ConsentRecord.create({
        userId: reqUser._id,
        organizationId: reqUser.organizationId || null,
        agreementId: agreement._id,
        agreementKey: agreement.key,
        agreementVersion: agreement.version,
        agreementContentHash: agreement.contentHash,
        agreementTextSnapshot: agreement.content,
        decision: 'accepted',
        acceptedCheckbox: true,
        signatureStorageRef: storageRef,
        signatureMimeType: 'image/svg+xml',
        signatureHash,
        signatureByteLength: buffer.length,
        acceptedAt: new Date(),
      });
    } catch (err) {
      if (err && err.code === 11000) {
        throw ApiError.conflict('You have already accepted this agreement version');
      }
      throw err;
    }
  }

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: reqUser.organizationId || null,
    action: 'consent.accepted',
    targetResource: 'ConsentRecord',
    targetId: record._id,
    outcome: 'success',
    metadata: {
      agreementId: String(agreement._id),
      agreementKey: agreement.key,
      agreementVersion: agreement.version,
      agreementContentHash: agreement.contentHash,
      signatureHash,
    },
  });

  return record;
}

async function rejectConsent({ agreementId, reason = '' }, reqUser) {
  const agreement = await Agreement.findById(agreementId);
  if (!agreement || !agreement.isActive) {
    throw ApiError.notFound('Active agreement not found');
  }
  const userOrgId = reqUser.organizationId ? String(reqUser.organizationId) : null;
  if (agreement.organizationId && String(agreement.organizationId) !== userOrgId) {
    throw ApiError.forbidden('This agreement does not belong to your organization');
  }

  const now = new Date();
  let record = await ConsentRecord.findOne({
    userId: reqUser._id,
    agreementKey: agreement.key,
    agreementVersion: agreement.version,
  });

  if (record) {
    record.decision = 'rejected';
    record.decisionReason = String(reason || '').trim();
    record.acceptedCheckbox = false;
    record.agreementTextSnapshot = agreement.content;
    record.rejectedAt = now;
    await record.save();
  } else {
    record = await ConsentRecord.create({
      userId: reqUser._id,
      organizationId: reqUser.organizationId || null,
      agreementId: agreement._id,
      agreementKey: agreement.key,
      agreementVersion: agreement.version,
      agreementContentHash: agreement.contentHash,
      agreementTextSnapshot: agreement.content,
      decision: 'rejected',
      decisionReason: String(reason || '').trim(),
      acceptedCheckbox: false,
      signatureStorageRef: '',
      signatureHash: '',
      signatureByteLength: 0,
      acceptedAt: now,
      rejectedAt: now,
    });
  }

  await stopActiveNormalTrackingForUser(reqUser._id, reqUser, 'Location Tracking agreement rejected');

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: reqUser.organizationId || null,
    action: 'consent.rejected',
    targetResource: 'ConsentRecord',
    targetId: record._id,
    outcome: 'success',
    metadata: {
      agreementId: String(agreement._id),
      agreementKey: agreement.key,
      agreementVersion: agreement.version,
      reason: String(reason || '').trim(),
    },
  });

  return record;
}

async function withdrawConsent({ agreementKey = 'location_tracking', reason = '' }, reqUser) {
  const key = String(agreementKey || 'location_tracking').trim().toLowerCase();
  const record = await ConsentRecord.findOne({
    userId: reqUser._id,
    agreementKey: key,
  }).sort({ agreementVersion: -1, updatedAt: -1 });

  if (!record || (record.decision || 'accepted') !== 'accepted') {
    throw ApiError.notFound('No active accepted consent record found to withdraw');
  }

  record.decision = 'withdrawn';
  record.decisionReason = String(reason || '').trim();
  record.acceptedCheckbox = false;
  record.withdrawnAt = new Date();
  await record.save();

  await stopActiveNormalTrackingForUser(reqUser._id, reqUser, 'Location Tracking consent withdrawn');

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: reqUser.organizationId || null,
    action: 'consent.withdrawn',
    targetResource: 'ConsentRecord',
    targetId: record._id,
    outcome: 'success',
    metadata: {
      agreementKey: key,
      agreementVersion: record.agreementVersion,
      reason: String(reason || '').trim(),
    },
  });

  return record;
}

async function assertLocationTrackingConsent(userId, organizationId = null) {
  const agreements = await getApplicableAgreements(organizationId);
  const locationAgreement = agreements.find((a) => a.key === 'location_tracking' && a.mandatory);
  if (!locationAgreement) {
    return { required: false, consented: true };
  }

  const record = await ConsentRecord.findOne({
    userId,
    agreementKey: 'location_tracking',
    agreementVersion: locationAgreement.version,
  }).lean();

  if (
    !record ||
    (record.decision || 'accepted') !== 'accepted' ||
    record.acceptedCheckbox !== true ||
    !record.signatureStorageRef
  ) {
    throw ApiError.forbidden(
      'Location Tracking requires your personal acceptance and digital signature on the current Location Tracking agreement.'
    );
  }

  return { required: true, consented: true, version: locationAgreement.version };
}

function assertLeaderCanManageUser(reqUser, targetUser) {
  assertSameOrganization(reqUser, targetUser.organizationId);
  if (reqUser.role === ROLES.ADMIN) return;
  if (reqUser.role !== ROLES.PEOPLE_LEADER) {
    throw ApiError.forbidden('Only Super Admin or People Leader can manage access exceptions');
  }
  if (targetUser.role === ROLES.ADMIN) {
    throw ApiError.forbidden('People Leaders cannot manage exceptions for Super Admin accounts');
  }
  const leaderGroups = getLeaderGroupIds(reqUser);
  const userGroups = getUserGroupIds(targetUser);
  const overlaps = userGroups.some((g) => leaderGroups.includes(g));
  if (!overlaps) {
    throw ApiError.forbidden('You can only manage access exceptions for users in your assigned groups');
  }
}

async function grantAppAccessException({ userId, reason, agreementKey = 'location_tracking' }, reqUser) {
  const targetUser = await User.findOne({ _id: userId, deletedAt: null, pendingDeletion: { $ne: true } });
  if (!targetUser) {
    throw ApiError.notFound('Target user not found');
  }

  assertLeaderCanManageUser(reqUser, targetUser);

  if (targetUser.organizationId) {
    // Consent Management is always available as a separate view
  }

  if (targetUser.organizationId) {
    const org = await Organization.findById(targetUser.organizationId).select('features').lean();
    if (org && org.features?.locationTracking?.enabled === false) {
      throw ApiError.badRequest('Location Tracking is disabled for this organization. Enable Location Tracking before granting an exception.');
    }
  }

  const existingActive = await AppAccessException.findOne({
    userId: targetUser._id,
    status: EXCEPTION_STATUS.ACTIVE,
  });
  if (existingActive) {
    throw ApiError.conflict('User already has an active App Access Exception');
  }

  const exception = await AppAccessException.create({
    userId: targetUser._id,
    organizationId: targetUser.organizationId || null,
    agreementKey: String(agreementKey || 'location_tracking').trim().toLowerCase(),
    grantedBy: reqUser._id,
    grantedByName: reqUser.username || reqUser.email || '',
    reason: String(reason || '').trim(),
    status: EXCEPTION_STATUS.ACTIVE,
    grantedAt: new Date(),
  });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: targetUser.organizationId || null,
    action: 'consent.exception.grant',
    targetResource: 'AppAccessException',
    targetId: exception._id,
    outcome: 'success',
    metadata: {
      targetUserId: String(targetUser._id),
      agreementKey: exception.agreementKey,
      reason: exception.reason,
    },
  });

  return exception;
}

async function revokeAppAccessException(exceptionId, reason = '', reqUser) {
  const exception = await AppAccessException.findById(exceptionId);
  if (!exception) {
    throw ApiError.notFound('App Access Exception not found');
  }

  const targetUser = await User.findById(exception.userId);
  if (targetUser) {
    assertLeaderCanManageUser(reqUser, targetUser);
  } else {
    assertSameOrganization(reqUser, exception.organizationId);
  }
  if (targetUser?.organizationId || exception.organizationId) {
    // Consent Management is always available as a separate view
  }

  if (exception.status === EXCEPTION_STATUS.REVOKED) {
    return exception;
  }

  exception.status = EXCEPTION_STATUS.REVOKED;
  exception.revokedBy = reqUser._id;
  exception.revokedByName = reqUser.username || reqUser.email || '';
  exception.revokedAt = new Date();
  exception.revokeReason = String(reason || '').trim();
  await exception.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: exception.organizationId || null,
    action: 'consent.exception.revoke',
    targetResource: 'AppAccessException',
    targetId: exception._id,
    outcome: 'success',
    metadata: {
      targetUserId: String(exception.userId),
      reason: exception.revokeReason,
    },
  });

  return exception;
}

async function listConsentManagement(query = {}, reqUser) {
  const orgScope = resolveTenantScope(reqUser, query.organizationId);
  const orgFilter = buildOrganizationFilter(orgScope);
  const agreementKey = String(query.agreementKey || 'location_tracking').trim().toLowerCase();

  const userFilter = {
    ...orgFilter,
    deletedAt: null,
    pendingDeletion: { $ne: true },
    status: USER_STATUS.ACTIVE,
    role: { $ne: ROLES.ADMIN },
  };

  const users = await User.find(userFilter)
    .select('username fullName email role organizationId collectionId groupMemberships')
    .populate('organizationId', 'name code')
    .populate('collectionId', 'name')
    .lean();

  const userIds = users.map((u) => u._id);
  const agreements = await getApplicableAgreements(orgScope === 'ALL' ? null : orgScope);
  const activeAgreement = agreements.find((a) => a.key === agreementKey) || null;

  const [records, exceptions, auditHistory] = await Promise.all([
    ConsentRecord.find({ userId: { $in: userIds }, agreementKey }).sort({ updatedAt: -1, acceptedAt: -1 }).lean(),
    AppAccessException.find({ userId: { $in: userIds } }).sort({ createdAt: -1 }).lean(),
    AuditLog.find({
      ...orgFilter,
      action: {
        $in: [
          'consent.accepted',
          'consent.rejected',
          'consent.withdrawn',
          'consent.exception.grant',
          'consent.exception.revoke',
          'consent.agreement.publish',
        ],
      },
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean(),
  ]);

  const latestRecordByUser = new Map();
  for (const r of records) {
    const uid = String(r.userId);
    if (!latestRecordByUser.has(uid)) latestRecordByUser.set(uid, r);
  }

  const activeExceptionByUser = new Map();
  for (const ex of exceptions) {
    const uid = String(ex.userId);
    if (ex.status === EXCEPTION_STATUS.ACTIVE && !activeExceptionByUser.has(uid)) {
      activeExceptionByUser.set(uid, ex);
    }
  }

  const accepted = [];
  const rejected = [];
  const pending = [];
  const exceptionUsers = [];

  for (const u of users) {
    const uid = String(u._id);
    const rec = latestRecordByUser.get(uid);
    const activeEx = activeExceptionByUser.get(uid);
    const decision = rec?.decision || (rec ? 'accepted' : null);
    const matchesVersion = activeAgreement
      ? Boolean(rec && rec.agreementVersion === activeAgreement.version)
      : Boolean(rec);

    const baseUser = {
      userId: uid,
      username: u.fullName || u.username,
      handle: u.username,
      email: u.email || '',
      role: u.role,
      organizationId: u.organizationId?._id ? String(u.organizationId._id) : (u.organizationId ? String(u.organizationId) : null),
      organizationName: u.organizationId?.name || '',
      groupName: u.collectionId?.name || '',
    };

    if (matchesVersion && rec && decision === 'accepted') {
      accepted.push({
        ...baseUser,
        recordId: String(rec._id),
        status: 'accepted',
        agreementVersion: rec.agreementVersion,
        agreementTitle: activeAgreement?.title || 'Location Tracking Agreement',
        agreementText: rec.agreementTextSnapshot || activeAgreement?.content || '',
        signatureUrl: `/api/consents/records/${String(rec._id)}/signature`,
        signatureHash: rec.signatureHash || '',
        acceptedAt: rec.acceptedAt,
      });
    } else if (matchesVersion && rec && (decision === 'rejected' || decision === 'withdrawn')) {
      rejected.push({
        ...baseUser,
        recordId: String(rec._id),
        status: decision,
        agreementVersion: rec.agreementVersion,
        agreementTitle: activeAgreement?.title || 'Location Tracking Agreement',
        agreementText: rec.agreementTextSnapshot || activeAgreement?.content || '',
        decisionReason: rec.decisionReason || '',
        rejectedAt: rec.rejectedAt || rec.withdrawnAt || rec.updatedAt,
      });
    } else if (activeEx) {
      exceptionUsers.push({
        ...baseUser,
        exceptionId: String(activeEx._id),
        status: 'exception',
        reason: activeEx.reason,
        grantedByName: activeEx.grantedByName,
        grantedAt: activeEx.grantedAt,
        locationTrackingAllowed: false,
      });
    } else {
      pending.push({
        ...baseUser,
        status: 'pending',
        requiredVersion: activeAgreement?.version || null,
        agreementTitle: activeAgreement?.title || 'Location Tracking Agreement',
        agreementText: activeAgreement?.content || '',
      });
    }
  }

  return {
    agreement: activeAgreement,
    counts: {
      accepted: accepted.length,
      rejected: rejected.length,
      pending: pending.length,
      exceptions: exceptionUsers.length,
      total: users.length,
    },
    accepted,
    rejected,
    pending,
    exceptions: exceptionUsers,
    auditHistory: auditHistory.map((a) => ({ ...a, id: String(a._id) })),
  };
}

async function getSignatureStream(recordId, reqUser) {
  const record = await ConsentRecord.findById(recordId);
  if (!record) {
    throw ApiError.notFound('Consent record not found');
  }

  const isOwner = String(record.userId) === String(reqUser._id);
  if (!isOwner) {
    const targetUser = await User.findById(record.userId);
    if (targetUser) {
      assertLeaderCanManageUser(reqUser, targetUser);
    } else {
      assertSameOrganization(reqUser, record.organizationId);
      if (reqUser.role !== ROLES.ADMIN) {
        throw ApiError.forbidden('You do not have permission to view this signature');
      }
    }
  }

  return {
    stream: await storageProvider.readStream(record.signatureStorageRef),
    mimeType: record.signatureMimeType || 'image/svg+xml',
  };
}

module.exports = {
  publishAgreement,
  getApplicableAgreements,
  getUserConsentStatus,
  acceptConsent,
  rejectConsent,
  withdrawConsent,
  assertLocationTrackingConsent,
  grantAppAccessException,
  revokeAppAccessException,
  listConsentManagement,
  getSignatureStream,
};

