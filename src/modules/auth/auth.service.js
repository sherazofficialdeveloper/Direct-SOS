const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../users/user.model');
const PasswordResetToken = require('./passwordResetToken.model');
const Collection = require('../collections/collection.model');
const Organization = require('../organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../organizations/organization.model');
const ApiError = require('../../utils/ApiError');
const env = require('../../config/env');
const { generateToken, verifyToken } = require('../../utils/jwt');
const {
  generateTotpSecret,
  buildOtpAuthUrl,
  verifyTotpCodeWithStep,
  encryptSecret,
  decryptSecret,
  hashRecoveryCode,
  generateRecoveryCodes,
} = require('../../utils/totp');
const { USER_STATUS } = require('../../constants/sosConstants');
const { ROLES } = require('../../constants/roles');
const { formatUserRecord } = require('../users/user.service');
const deviceService = require('../devices/device.service');
const auditService = require('../audit/audit.service');
const consentService = require('../consents/consent.service');
const emailService = require('../emails/email.service');
const emailProvider = require('../../services/email/email.provider');
const { passwordResetTemplate } = require('../emails/email.templates');
const { EMAIL_CATEGORIES } = require('../emails/emailLog.model');
const wsHub = require('../../services/realtime/wsHub');

const MFA_EMAIL_OTP_TTL_MS = 10 * 60 * 1000;
const MFA_EMAIL_RESEND_COOLDOWN_MS = 60 * 1000;
const MFA_EMAIL_MAX_ATTEMPTS = 5;

function hashEmailOtp(otp) {
  return crypto.createHash('sha256').update(String(otp || '').trim()).digest('hex');
}

function generateSixDigitOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

function verifyEmailOtpHash(inputOtp, storedHash) {
  if (!inputOtp || !storedHash) return false;
  const candidate = Buffer.from(hashEmailOtp(inputOtp), 'hex');
  const expected = Buffer.from(String(storedHash), 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

async function deliverEmailOtpOrThrow({ user, subject, heading, code, note }) {
  if (!user?.email) {
    throw ApiError.badRequest('A verified email address is required for Email OTP MFA.');
  }
  const delivery = await emailProvider.send({
    to: user.email,
    subject,
    text: `${heading}\n\nYour verification code is: ${code}\n\n${note}`,
    html: `<p>${heading}</p><p style="font-size:22px;font-weight:bold;letter-spacing:3px;">${code}</p><p>${note}</p>`,
  });
  if (delivery?.status === 'failed' || (process.env.NODE_ENV !== 'test' && delivery?.status === 'skipped')) {
    throw new ApiError(503, 'Unable to send verification email. Please check email configuration.');
  }
}

/**
 * Authenticates a user by username OR email + password.
 *
 * `selectedRole` is the requested portal, not an authorization claim. The database role is authoritative.
 *
 * Ordering is deliberate for security:
 *   1. Look up the user (by username or email).
 *   2. Verify the password.
 *   3. Check account status.
 *   4. Compare the requested portal with the actual database role.
 *   5. Issue a token with the actual database role.
 *
 * This means a caller without a valid password never learns whether an account
 * exists or whether it's active/inactive — both cases return the same generic
 * "Invalid credentials" error.
 */
async function login(identifier, plainPassword, selectedRole, deviceInfo = null, organizationScope = {}) {
  const normalizedIdentifier = identifier.trim();
  const emailIdentifier = normalizedIdentifier.toLowerCase();

  const user = await User.findOne({
    $or: [{ username: normalizedIdentifier }, { email: emailIdentifier }],
  })
    .select('+passwordHash')
    .populate('organizationId', 'name code status features');

  if (!user) {
    throw ApiError.unauthorized('Invalid credentials');
  }

  const isPasswordValid = await user.comparePassword(plainPassword);
  if (!isPasswordValid) {
    void auditService.recordAuditEvent({
      actorId: user._id,
      actorRole: user.role,
      organizationId: user.organizationId?._id || user.organizationId || null,
      action: 'auth.login.failed',
      targetResource: 'User',
      targetId: user._id,
      outcome: 'failure',
      metadata: { reason: 'invalid_password' },
    });
    throw ApiError.unauthorized('Invalid credentials');
  }

  if (user.status !== USER_STATUS.ACTIVE) {
    const actorMsg = user.deactivatedByRole
      ? `Your account was deactivated by ${user.deactivatedByRole}. Contact your administrator.`
      : 'This account is inactive. Contact your administrator.';
    throw ApiError.forbidden(actorMsg);
  }

  if (selectedRole) {
    const normalizedRequestedRole = String(selectedRole).trim().toLowerCase() === 'officer'
      ? ROLES.USER
      : String(selectedRole).trim().toLowerCase();
    if (user.role !== normalizedRequestedRole) {
      const actualLabel = user.role === ROLES.ADMIN
        ? 'Admin'
        : user.role === ROLES.PEOPLE_LEADER
          ? 'People Leader'
          : 'User';
      const selectedLabel = normalizedRequestedRole === ROLES.ADMIN
        ? 'Admin'
        : normalizedRequestedRole === ROLES.PEOPLE_LEADER
          ? 'People Leader'
          : 'User';
      throw ApiError.forbidden(
        `Role mismatch for the selected sign-in mode: this account is registered as ${actualLabel}, not ${selectedLabel}. Please switch to the ${actualLabel} tab.`
      );
    }
  }

  let orgDoc = user.organizationId && typeof user.organizationId === 'object' ? user.organizationId : null;
  let userOrgId = orgDoc?._id ? orgDoc._id.toString() : (user.organizationId ? user.organizationId.toString() : null);

  if (user.role === ROLES.ADMIN) {
    const reqOrgId = organizationScope?.organizationId ? String(organizationScope.organizationId).trim() : null;
    const reqOrgCode = organizationScope?.organizationCode ? String(organizationScope.organizationCode).trim().toUpperCase() : null;
    if (reqOrgId || reqOrgCode) {
      const requestedOrg = reqOrgId && mongoose.Types.ObjectId.isValid(reqOrgId)
        ? await Organization.findById(reqOrgId).select('code isReservedAdmin').lean()
        : reqOrgCode
          ? await Organization.findOne({ code: reqOrgCode }).select('code isReservedAdmin').lean()
          : null;
      const isEnforix = Boolean(
        requestedOrg && (requestedOrg.isReservedAdmin || String(requestedOrg.code || '').toUpperCase() === 'ENFORIX')
      );
      if (!isEnforix) {
        throw ApiError.forbidden('Admin accounts can only sign in through the reserved Enforix organization.');
      }
    }

    const { ensureEnforixOrganization } = require('../organizations/organization.service');
    const enforix = await ensureEnforixOrganization();
    if (enforix && (!userOrgId || userOrgId !== String(enforix._id))) {
      await User.updateOne({ _id: user._id }, { $set: { organizationId: enforix._id } });
      orgDoc = enforix;
      userOrgId = String(enforix._id);
    }
  } else {
    if (orgDoc && orgDoc.status !== ORGANIZATION_STATUS.ACTIVE) {
      throw ApiError.forbidden('This organization is currently inactive.');
    }

    const reqOrgId = organizationScope?.organizationId ? String(organizationScope.organizationId).trim() : null;
    const reqOrgCode = organizationScope?.organizationCode ? String(organizationScope.organizationCode).trim().toUpperCase() : null;

    if (reqOrgId || reqOrgCode) {
      const requestedOrg = reqOrgId
        ? await Organization.findById(reqOrgId).select('status code isReservedAdmin').lean()
        : await Organization.findOne({ code: reqOrgCode }).select('status code isReservedAdmin').lean();

      if (!requestedOrg || requestedOrg.status !== ORGANIZATION_STATUS.ACTIVE || requestedOrg.isReservedAdmin || String(requestedOrg.code || '').toUpperCase() === 'ENFORIX') {
        throw ApiError.forbidden('You are not authorized for the selected organization.');
      }
      if (!userOrgId || String(requestedOrg._id) !== userOrgId) {
        throw ApiError.forbidden('You are not authorized for the selected organization.');
      }
    }
  }

  if (user.mfa?.enabled) {
    const mfaMethod = user.mfa?.method || 'email';
    if (mfaMethod === 'email') {
      const otp = generateSixDigitOtp();
      const otpHash = hashEmailOtp(otp);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + MFA_EMAIL_OTP_TTL_MS);
      await deliverEmailOtpOrThrow({
        user,
        subject: 'dot SOS Sign-In Verification Code',
        heading: 'Use this one-time verification code to complete your dot SOS sign-in:',
        code: otp,
        note: 'This code expires in 10 minutes and can only be used once.',
      });
      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            'mfa.emailOtpHash': otpHash,
            'mfa.emailOtpExpiresAt': expiresAt,
            'mfa.emailOtpAttempts': 0,
            'mfa.emailOtpLastSentAt': now,
          },
        }
      );
    }
    const mfaChallengeToken = generateToken(
      {
        sub: user._id.toString(),
        purpose: 'mfa_challenge',
        mfaMethod,
        tokenVersion: typeof user.tokenVersion === 'number' ? user.tokenVersion : 0,
        ...(userOrgId ? { organizationId: userOrgId } : {}),
      },
      { expiresIn: '5m' }
    );
    void auditService.recordAuditEvent({
      actorId: user._id,
      actorRole: user.role,
      organizationId: userOrgId || null,
      action: 'auth.mfa.challenge',
      targetResource: 'User',
      targetId: user._id,
      outcome: 'success',
      metadata: { method: mfaMethod },
    });
    return { mfaRequired: true, mfaChallengeToken, mfaMethod };
  }

  return completeAuthenticatedSession(user, orgDoc, userOrgId, deviceInfo);
}

async function completeAuthenticatedSession(user, orgDoc, userOrgId, deviceInfo = null) {
  const device = await deviceService.handleLoginDevice({ user, deviceInfo });

  const token = generateToken({
    sub: user._id.toString(),
    role: user.role, // sourced from the DB record, never from the request
    tokenVersion: typeof user.tokenVersion === 'number' ? user.tokenVersion : 0,
    ...(userOrgId ? { organizationId: userOrgId } : {}),
    ...(device?.deviceId ? { deviceId: device.deviceId, deviceIssuedAtMs: Date.now() } : {}),
  });

  void auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: userOrgId || null,
    action: 'auth.login',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
    metadata: { deviceId: device?.deviceId || null },
  });

  const populatedUser = await User.findById(user._id)
    .populate('organizationId', 'name code status features')
    .populate('collectionId', 'name type emergencyCallNumber organizationId')
    .populate('groupMemberships.collectionId', 'name type emergencyCallNumber organizationId');

  const userObj = formatUserRecord(populatedUser);
  if (userObj && userObj.collectionId && typeof userObj.collectionId === 'object') {
    userObj.collectionId = userObj.collectionId._id ? userObj.collectionId._id.toString() : userObj.collectionId.toString();
  }
  if (userObj && userOrgId) {
    userObj.organizationId = userOrgId;
  }

  const collection = user.collectionId
    ? (typeof user.collectionId === 'object' ? user.collectionId : await Collection.findById(user.collectionId).select('name type emergencyCallNumber organizationId'))
    : null;

  const organizationFeatures = orgDoc
    ? {
        videoCalling: Boolean(orgDoc.features?.videoCalling?.enabled),
        locationTracking: orgDoc.features?.locationTracking?.enabled !== false,
      }
    : { videoCalling: false, locationTracking: true };

  const organization = orgDoc
    ? {
        id: orgDoc._id.toString(),
        name: orgDoc.name,
        code: orgDoc.code,
        status: orgDoc.status,
        features: organizationFeatures,
      }
    : null;

  const consentStatus = user.role === ROLES.ADMIN
    ? null
    : await consentService.getUserConsentStatus(user._id, userOrgId || null);

  return { token, user: userObj, collection, organization, organizationFeatures, consentStatus };
}

async function enrollMfa(reqUser) {
  const user = await User.findById(reqUser.id).select('+mfa.secretEncrypted +mfa.pendingSecretEncrypted');
  if (!user) throw ApiError.notFound('User not found');

  const secret = generateTotpSecret();
  const encrypted = encryptSecret(secret, env.credentialEncryptionKey);
  await User.updateOne(
    { _id: user._id },
    { $set: { 'mfa.pendingSecretEncrypted': encrypted } }
  );

  await auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: user.organizationId || null,
    action: 'auth.mfa.enroll_initiated',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
  });

  const label = user.email || user.username;
  return {
    secret,
    otpauthUrl: buildOtpAuthUrl({ label, secret }),
  };
}

async function verifyMfaEnrollment(reqUser, code) {
  const user = await User.findById(reqUser.id).select('+mfa.pendingSecretEncrypted +mfa.secretEncrypted +mfa.recoveryCodeHashes +mfa.lastTotpStep');
  if (!user) throw ApiError.notFound('User not found');

  const pendingSecret = decryptSecret(user.mfa?.pendingSecretEncrypted, env.credentialEncryptionKey);
  if (!pendingSecret) {
    throw ApiError.badRequest('No pending MFA enrollment found');
  }
  const totpCheck = verifyTotpCodeWithStep(pendingSecret, code, 2, Date.now(), null);
  if (!totpCheck.valid) {
    throw ApiError.unauthorized('Invalid verification code');
  }

  const { plain, hashes } = generateRecoveryCodes(8);
  const updated = await User.findOneAndUpdate(
    {
      _id: user._id,
      'mfa.pendingSecretEncrypted': user.mfa.pendingSecretEncrypted,
    },
    {
      $set: {
        'mfa.enabled': true,
        'mfa.method': 'totp',
        'mfa.secretEncrypted': user.mfa.pendingSecretEncrypted,
        'mfa.pendingSecretEncrypted': null,
        'mfa.recoveryCodeHashes': hashes,
        'mfa.lastTotpStep': totpCheck.step,
        'mfa.enabledAt': new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  if (!updated) {
    throw ApiError.badRequest('No pending MFA enrollment found');
  }

  await auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: user.organizationId || null,
    action: 'auth.mfa.enabled',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
  });

  return { enabled: true, recoveryCodes: plain };
}

async function enableEmailMfa(reqUser) {
  const user = await User.findById(reqUser.id).select('+mfa.recoveryCodeHashes');
  if (!user) throw ApiError.notFound('User not found');
  if (!user.email) {
    throw ApiError.badRequest('A verified email address is required to enable Email OTP MFA.');
  }

  const delivery = await emailProvider.send({
    to: user.email,
    subject: 'dot SOS Email Two-Factor Authentication Enabled',
    text: 'Email OTP two-factor authentication has been enabled on your dot SOS account. Every sign-in will now require a one-time code sent to this email address.',
    html: '<p>Email OTP two-factor authentication has been enabled on your dot SOS account.</p><p>Every sign-in will now require a one-time code sent to this email address.</p>',
  });
  if (delivery?.status === 'failed' || (process.env.NODE_ENV !== 'test' && delivery?.status === 'skipped')) {
    throw new ApiError(503, 'Unable to verify email delivery. Two-factor authentication was not enabled.');
  }

  const { plain, hashes } = generateRecoveryCodes(8);
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        'mfa.enabled': true,
        'mfa.method': 'email',
        'mfa.secretEncrypted': null,
        'mfa.pendingSecretEncrypted': null,
        'mfa.recoveryCodeHashes': hashes,
        'mfa.emailOtpHash': null,
        'mfa.emailOtpExpiresAt': null,
        'mfa.emailOtpAttempts': 0,
        'mfa.enabledAt': new Date(),
      },
    }
  );

  await auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: user.organizationId || null,
    action: 'auth.mfa.enabled',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
    metadata: { method: 'email' },
  });

  return { enabled: true, method: 'email', recoveryCodes: plain };
}

async function resendMfaOtp(mfaChallengeToken) {
  let payload;
  try {
    payload = verifyToken(mfaChallengeToken);
  } catch (_) {
    throw ApiError.unauthorized('Invalid or expired MFA challenge');
  }
  if (payload?.purpose !== 'mfa_challenge' || !payload?.sub) {
    throw ApiError.unauthorized('Invalid MFA challenge token');
  }

  const user = await User.findById(payload.sub).select('+mfa.emailOtpLastSentAt');
  if (!user || user.status !== USER_STATUS.ACTIVE || !user.mfa?.enabled) {
    throw ApiError.unauthorized('MFA resend failed');
  }
  if ((user.mfa?.method || 'email') !== 'email') {
    throw ApiError.badRequest('Resend OTP is only supported for Email MFA');
  }
  const dbTokenVersion = typeof user.tokenVersion === 'number' ? user.tokenVersion : 0;
  if ((typeof payload.tokenVersion === 'number' ? payload.tokenVersion : 0) !== dbTokenVersion) {
    throw ApiError.unauthorized('MFA challenge has been revoked');
  }

  const lastSent = user.mfa?.emailOtpLastSentAt ? new Date(user.mfa.emailOtpLastSentAt).getTime() : 0;
  const elapsed = Date.now() - lastSent;
  if (lastSent && elapsed < MFA_EMAIL_RESEND_COOLDOWN_MS) {
    const waitSec = Math.ceil((MFA_EMAIL_RESEND_COOLDOWN_MS - elapsed) / 1000);
    throw new ApiError(429, `Please wait ${waitSec}s before requesting another code.`);
  }

  const otp = generateSixDigitOtp();
  const now = new Date();
  await deliverEmailOtpOrThrow({
    user,
    subject: 'dot SOS Sign-In Verification Code',
    heading: 'Use this new one-time verification code to complete your dot SOS sign-in:',
    code: otp,
    note: 'This code expires in 10 minutes and can only be used once.',
  });
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        'mfa.emailOtpHash': hashEmailOtp(otp),
        'mfa.emailOtpExpiresAt': new Date(now.getTime() + MFA_EMAIL_OTP_TTL_MS),
        'mfa.emailOtpAttempts': 0,
        'mfa.emailOtpLastSentAt': now,
      },
    }
  );

  await auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: user.organizationId || null,
    action: 'auth.mfa.otp_resent',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
  });

  return { resent: true, cooldownSeconds: Math.round(MFA_EMAIL_RESEND_COOLDOWN_MS / 1000) };
}

async function sendDisableMfaOtp(reqUser) {
  const user = await User.findById(reqUser.id).select('+mfa.emailOtpLastSentAt');
  if (!user) throw ApiError.notFound('User not found');
  if (!user.mfa?.enabled) throw ApiError.badRequest('MFA is not enabled');
  const lastSent = user.mfa?.emailOtpLastSentAt ? new Date(user.mfa.emailOtpLastSentAt).getTime() : 0;
  const elapsed = Date.now() - lastSent;
  if (lastSent && elapsed < MFA_EMAIL_RESEND_COOLDOWN_MS) {
    const waitSec = Math.ceil((MFA_EMAIL_RESEND_COOLDOWN_MS - elapsed) / 1000);
    throw new ApiError(429, `Please wait ${waitSec}s before requesting another code.`);
  }
  const otp = generateSixDigitOtp();
  const now = new Date();
  await deliverEmailOtpOrThrow({
    user,
    subject: 'dot SOS Disable Two-Factor Authentication Code',
    heading: 'Use this one-time code to confirm disabling Two-Factor Authentication:',
    code: otp,
    note: 'If you did not request this change, secure your account immediately.',
  });
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        'mfa.emailOtpHash': hashEmailOtp(otp),
        'mfa.emailOtpExpiresAt': new Date(now.getTime() + MFA_EMAIL_OTP_TTL_MS),
        'mfa.emailOtpAttempts': 0,
        'mfa.emailOtpLastSentAt': now,
      },
    }
  );
  return { sent: true };
}

async function verifyMfaChallenge(mfaChallengeToken, code, deviceInfo = null) {
  let payload;
  try {
    payload = verifyToken(mfaChallengeToken);
  } catch (_) {
    throw ApiError.unauthorized('Invalid or expired MFA challenge');
  }
  if (payload?.purpose !== 'mfa_challenge' || !payload?.sub) {
    throw ApiError.unauthorized('Invalid MFA challenge token');
  }

  const user = await User.findById(payload.sub)
    .select('+mfa.secretEncrypted +mfa.recoveryCodeHashes +mfa.emailOtpHash +mfa.emailOtpExpiresAt +mfa.emailOtpAttempts +mfa.lastTotpStep')
    .populate('organizationId', 'name code status features');
  if (!user || user.status !== USER_STATUS.ACTIVE || !user.mfa?.enabled) {
    throw ApiError.unauthorized('MFA verification failed');
  }
  const dbTokenVersion = typeof user.tokenVersion === 'number' ? user.tokenVersion : 0;
  if ((typeof payload.tokenVersion === 'number' ? payload.tokenVersion : 0) !== dbTokenVersion) {
    throw ApiError.unauthorized('MFA challenge has been revoked');
  }

  const mfaMethod = user.mfa?.method || 'email';
  let codeValid = false;
  if (mfaMethod === 'email') {
    if ((user.mfa?.emailOtpAttempts || 0) >= MFA_EMAIL_MAX_ATTEMPTS) {
      await User.updateOne(
        { _id: user._id },
        { $set: { 'mfa.emailOtpHash': null, 'mfa.emailOtpExpiresAt': null } }
      );
      throw new ApiError(429, 'Too many invalid verification attempts. Please sign in again.');
    }
    const notExpired = Boolean(user.mfa?.emailOtpExpiresAt && new Date(user.mfa.emailOtpExpiresAt).getTime() > Date.now());
    if (notExpired && verifyEmailOtpHash(code, user.mfa?.emailOtpHash)) {
      codeValid = true;
      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            'mfa.emailOtpHash': null,
            'mfa.emailOtpExpiresAt': null,
            'mfa.emailOtpAttempts': 0,
          },
        }
      );
    }
  } else {
    const secret = decryptSecret(user.mfa?.secretEncrypted, env.credentialEncryptionKey);
    const minStep = typeof user.mfa?.lastTotpStep === 'number' ? user.mfa.lastTotpStep : null;
    const totpCheck = secret ? verifyTotpCodeWithStep(secret, code, 2, Date.now(), minStep) : { valid: false, step: null };
    if (totpCheck.valid) {
      const claimed = await User.findOneAndUpdate(
        {
          _id: user._id,
          'mfa.enabled': true,
          $or: [
            { 'mfa.lastTotpStep': null },
            { 'mfa.lastTotpStep': { $exists: false } },
            { 'mfa.lastTotpStep': { $lt: totpCheck.step } },
          ],
        },
        { $set: { 'mfa.lastTotpStep': totpCheck.step } },
        { returnDocument: 'after' }
      );
      codeValid = Boolean(claimed);
    }
  }

  let usedRecovery = false;
  if (!codeValid) {
    const codeHash = hashRecoveryCode(code);
    const idx = (user.mfa?.recoveryCodeHashes || []).indexOf(codeHash);
    if (idx === -1) {
      if (mfaMethod === 'email') {
        await User.updateOne({ _id: user._id }, { $inc: { 'mfa.emailOtpAttempts': 1 } });
      }
      await auditService.recordAuditEvent({
        actorId: user._id,
        actorRole: user.role,
        organizationId: user.organizationId?._id || user.organizationId || null,
        action: 'auth.mfa.failed',
        targetResource: 'User',
        targetId: user._id,
        outcome: 'failure',
      });
      throw ApiError.unauthorized('Invalid or expired MFA verification code');
    }
    usedRecovery = true;
    const updatedHashes = [...user.mfa.recoveryCodeHashes];
    updatedHashes.splice(idx, 1);
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          'mfa.recoveryCodeHashes': updatedHashes,
          'mfa.emailOtpHash': null,
          'mfa.emailOtpExpiresAt': null,
          'mfa.emailOtpAttempts': 0,
        },
      }
    );
  }

  await auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: user.organizationId?._id || user.organizationId || null,
    action: usedRecovery ? 'auth.mfa.recovery_used' : 'auth.mfa.verify',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
    metadata: { method: mfaMethod },
  });

  const orgDoc = user.organizationId && typeof user.organizationId === 'object' ? user.organizationId : null;
  const userOrgId = orgDoc?._id ? orgDoc._id.toString() : (user.organizationId ? user.organizationId.toString() : null);
  return completeAuthenticatedSession(user, orgDoc, userOrgId, deviceInfo);
}

async function disableMfa(reqUser, password, code) {
  const user = await User.findById(reqUser.id).select('+passwordHash +mfa.secretEncrypted +mfa.recoveryCodeHashes +mfa.emailOtpHash +mfa.emailOtpExpiresAt +mfa.lastTotpStep');
  if (!user) throw ApiError.notFound('User not found');

  const pwValid = await user.comparePassword(password);
  if (!pwValid) throw ApiError.unauthorized('Invalid credentials');
  if (!user.mfa?.enabled) throw ApiError.badRequest('MFA is not enabled');

  const mfaMethod = user.mfa?.method || 'email';
  let codeValid = false;
  if (mfaMethod === 'email') {
    const notExpired = Boolean(user.mfa?.emailOtpExpiresAt && new Date(user.mfa.emailOtpExpiresAt).getTime() > Date.now());
    codeValid = notExpired && verifyEmailOtpHash(code, user.mfa?.emailOtpHash);
  } else {
    const secret = decryptSecret(user.mfa?.secretEncrypted, env.credentialEncryptionKey);
    const minStep = typeof user.mfa?.lastTotpStep === 'number' ? user.mfa.lastTotpStep : null;
    const totpCheck = secret ? verifyTotpCodeWithStep(secret, code, 2, Date.now(), minStep) : { valid: false, step: null };
    if (totpCheck.valid) {
      const claimed = await User.findOneAndUpdate(
        {
          _id: user._id,
          'mfa.enabled': true,
          $or: [
            { 'mfa.lastTotpStep': null },
            { 'mfa.lastTotpStep': { $exists: false } },
            { 'mfa.lastTotpStep': { $lt: totpCheck.step } },
          ],
        },
        { $set: { 'mfa.lastTotpStep': totpCheck.step } },
        { returnDocument: 'after' }
      );
      codeValid = Boolean(claimed);
    }
  }
  const codeHash = hashRecoveryCode(code);
  const recoveryValid = (user.mfa?.recoveryCodeHashes || []).includes(codeHash);
  if (!codeValid && !recoveryValid) {
    throw ApiError.unauthorized('Invalid MFA verification code');
  }

  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        'mfa.enabled': false,
        'mfa.secretEncrypted': null,
        'mfa.pendingSecretEncrypted': null,
        'mfa.recoveryCodeHashes': [],
        'mfa.emailOtpHash': null,
        'mfa.emailOtpExpiresAt': null,
        'mfa.emailOtpAttempts': 0,
        'mfa.lastTotpStep': null,
        'mfa.enabledAt': null,
      },
    }
  );

  if (user.email) {
    void emailProvider.send({
      to: user.email,
      subject: 'dot SOS Two-Factor Authentication Disabled',
      text: 'Two-factor authentication has been disabled on your dot SOS account. If you did not authorize this change, reset your password immediately.',
      html: '<p>Two-factor authentication has been disabled on your dot SOS account.</p><p>If you did not authorize this change, reset your password immediately.</p>',
    }).catch(() => {});
  }

  await auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: user.organizationId || null,
    action: 'auth.mfa.disabled',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
  });

  return { enabled: false };
}

async function logout(user, deviceId) {
  await deviceService.recordLogoutDevice({ deviceId, user });
  return { loggedOut: true };
}

const PASSWORD_RESET_TTL_MS = 10 * 60 * 1000;
const PASSWORD_RESET_MAX_ATTEMPTS = 5;

function hashResetToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '').trim()).digest('hex');
}

function hashResetOtp(email, otp) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanOtp = String(otp || '').replace(/\s+/g, '');
  return hashResetToken(`${cleanEmail}:${cleanOtp}`);
}

async function recordFailedPasswordResetAttempt(recordId, now = new Date()) {
  const nextAttempts = { $add: [{ $ifNull: ['$attempts', 0] }, 1] };
  const updated = await PasswordResetToken.findOneAndUpdate(
    {
      _id: recordId,
      usedAt: null,
      expiresAt: { $gt: now },
      $or: [
        { attempts: { $lt: PASSWORD_RESET_MAX_ATTEMPTS } },
        { attempts: { $exists: false } },
      ],
    },
    [{
      $set: {
        attempts: nextAttempts,
        usedAt: {
          $cond: [
            { $gte: [nextAttempts, PASSWORD_RESET_MAX_ATTEMPTS] },
            now,
            { $ifNull: ['$usedAt', null] },
          ],
        },
      },
    }],
    { returnDocument: 'after', updatePipeline: true },
  );

  return Boolean(updated);
}

async function requestPasswordReset(emailInput) {
  const email = String(emailInput || '').trim().toLowerCase();
  const user = await User.findOne({ email, deletedAt: null }).select('_id email fullName username status organizationId role');

  if (!user || user.status !== USER_STATUS.ACTIVE) {
    // Never reveal whether an email address exists in the system.
    return { requested: true };
  }

  await PasswordResetToken.updateMany(
    { userId: user._id, usedAt: null },
    { $set: { usedAt: new Date() } }
  );

  const otp = String(crypto.randomInt(100000, 1000000));
  const tokenHash = hashResetOtp(email, otp);
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);

  await PasswordResetToken.create({
    userId: user._id,
    email,
    tokenHash,
    attempts: 0,
    expiresAt,
  });

  const subject = 'dot SOS Password Reset OTP';
  const body = `Hello ${user.fullName || user.username || 'User'},\n\nYour dot SOS password reset verification code is: ${otp}\n\nThis code expires in 10 minutes. If you did not request a password reset, please ignore this email.`;
  const html = `<p>Hello ${user.fullName || user.username || 'User'},</p><p>Your dot SOS password reset verification code is:</p><h2 style="letter-spacing:4px;">${otp}</h2><p>This code expires in 10 minutes. If you did not request a password reset, please ignore this email.</p>`;

  await emailService.sendTrackedEmail({
    organizationId: user.organizationId || null,
    category: EMAIL_CATEGORIES.TRANSACTIONAL,
    recipientEmail: user.email,
    subject,
    body,
    html,
    createdBy: user._id,
  });

  await auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: user.organizationId || null,
    action: 'auth.password_reset_request',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
  });

  return { requested: true };
}

async function verifyPasswordResetOtp(emailInput, otpInput) {
  const email = String(emailInput || '').trim().toLowerCase();
  const cleanOtp = String(otpInput || '').replace(/\s+/g, '');
  const activeRecord = await PasswordResetToken.findOne({
    email,
    usedAt: null,
    expiresAt: { $gt: new Date() },
  })
    .select('+tokenHash')
    .sort({ createdAt: -1 });

  if (!activeRecord) {
    throw ApiError.badRequest('This OTP is invalid or has expired');
  }
  if ((activeRecord.attempts || 0) >= PASSWORD_RESET_MAX_ATTEMPTS) {
    await PasswordResetToken.updateOne({ _id: activeRecord._id }, { $set: { usedAt: new Date() } });
    throw new ApiError(429, 'Too many invalid OTP attempts. Please request a new code.');
  }

  const expectedHash = hashResetOtp(email, cleanOtp);
  if (activeRecord.tokenHash !== expectedHash) {
    await recordFailedPasswordResetAttempt(activeRecord._id);
    throw ApiError.badRequest('This OTP is invalid or has expired');
  }

  const verifiedAt = new Date();
  const verifiedRecord = await PasswordResetToken.findOneAndUpdate(
    {
      _id: activeRecord._id,
      usedAt: null,
      attempts: { $lt: PASSWORD_RESET_MAX_ATTEMPTS },
      expiresAt: { $gt: verifiedAt },
    },
    { $set: { verifiedAt } },
    { returnDocument: 'after' },
  );
  if (!verifiedRecord) {
    throw ApiError.badRequest('This OTP is invalid or has expired');
  }
  return { verified: true };
}

async function resetPassword({ email: emailInput, otp: otpInput, newPassword }) {
  const email = String(emailInput || '').trim().toLowerCase();
  const cleanOtp = String(otpInput || '').replace(/\s+/g, '');
  const tokenHash = hashResetOtp(email, cleanOtp);

  const record = await PasswordResetToken.findOne({
    email,
    usedAt: null,
    attempts: { $lt: PASSWORD_RESET_MAX_ATTEMPTS },
    expiresAt: { $gt: new Date() },
  }).select('+tokenHash').sort({ createdAt: -1 });

  if (!record) throw ApiError.badRequest('This OTP is invalid or has expired');
  if ((record.attempts || 0) >= PASSWORD_RESET_MAX_ATTEMPTS) {
    await PasswordResetToken.updateOne({ _id: record._id }, { $set: { usedAt: new Date() } });
    throw new ApiError(429, 'Too many invalid OTP attempts. Please request a new code.');
  }

  if (record.tokenHash !== tokenHash) {
    await recordFailedPasswordResetAttempt(record._id);
    throw ApiError.badRequest('This OTP is invalid or has expired');
  }
  const consumed = await PasswordResetToken.findOneAndUpdate(
    {
      _id: record._id,
      email,
      tokenHash,
      usedAt: null,
      attempts: { $lt: PASSWORD_RESET_MAX_ATTEMPTS },
      expiresAt: { $gt: new Date() },
    },
    {$set: {usedAt: new Date()}},
    {returnDocument: 'after'},
  );
  if (!consumed) throw ApiError.badRequest('This OTP is invalid or has expired');

  const user = await User.findById(consumed.userId);
  if (!user || user.deletedAt || user.status !== USER_STATUS.ACTIVE) {
    throw ApiError.badRequest('Account is unavailable for password reset');
  }

  await user.setPassword(newPassword);
  user.tokenVersion = (typeof user.tokenVersion === 'number' ? user.tokenVersion : 0) + 1;
  await user.save();
  wsHub.disconnectUserClients(user._id, 'Session revoked. Sign in again.');

  await auditService.recordAuditEvent({
    actorId: user._id,
    actorRole: user.role,
    organizationId: user.organizationId || null,
    action: 'auth.password_reset_complete',
    targetResource: 'User',
    targetId: user._id,
    outcome: 'success',
  });

  return { reset: true };
}

module.exports = {
  login,
  logout,
  requestPasswordReset,
  verifyPasswordResetOtp,
  resetPassword,
  enrollMfa,
  enableEmailMfa,
  resendMfaOtp,
  sendDisableMfaOtp,
  verifyMfaEnrollment,
  verifyMfaChallenge,
  disableMfa,
};
