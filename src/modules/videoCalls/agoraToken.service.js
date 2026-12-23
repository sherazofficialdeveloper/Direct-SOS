const crypto = require('crypto');
const { RtcTokenBuilder, RtcRole } = require('agora-token');
const env = require('../../config/env');
const ApiError = require('../../utils/ApiError');

function isPlaceholder(value) {
  return !value || /YOUR_|CHANGE_ME|placeholder|example/i.test(String(value));
}

function isConfigured() {
  return (
    !isPlaceholder(env.agora.appId)
    && !isPlaceholder(env.agora.appCertificate)
    && String(env.agora.appId).trim().length >= 8
    && String(env.agora.appCertificate).trim().length >= 8
  );
}

function getPublicConfig() {
  const configured = isConfigured();
  return {
    configured,
    appId: configured ? String(env.agora.appId).trim() : null,
    tokenTtlSeconds: env.agora.tokenTtlSeconds,
  };
}

function deriveAgoraUid(userId) {
  const hash = crypto.createHash('sha256').update(String(userId)).digest();
  // Positive 31-bit integer in [1, 2147483647]
  return (hash.readUInt32BE(0) % 2147483646) + 1;
}

function buildRtcToken({ channelName, uid, role = RtcRole.PUBLISHER, ttlSeconds }) {
  if (!isConfigured()) {
    throw ApiError.serviceUnavailable(
      'Agora video calling is not configured on the server (AGORA_APP_ID / AGORA_APP_CERTIFICATE missing).'
    );
  }
  const safeChannel = String(channelName || '').trim();
  if (!safeChannel) {
    throw ApiError.badRequest('Channel name is required for Agora token generation');
  }
  const numericUid = Number(uid);
  if (!Number.isInteger(numericUid) || numericUid <= 0) {
    throw ApiError.badRequest('Valid numeric UID is required for Agora token generation');
  }

  const effectiveTtl = Math.min(900, Math.max(60, Number(ttlSeconds) || env.agora.tokenTtlSeconds || 300));
  const nowSeconds = Math.floor(Date.now() / 1000);
  const privilegeExpireTs = nowSeconds + effectiveTtl;

  const token = RtcTokenBuilder.buildTokenWithUid(
    String(env.agora.appId).trim(),
    String(env.agora.appCertificate).trim(),
    safeChannel,
    numericUid,
    role,
    privilegeExpireTs,
    privilegeExpireTs
  );

  return {
    token,
    appId: String(env.agora.appId).trim(),
    channelName: safeChannel,
    uid: numericUid,
    expiresAt: new Date(privilegeExpireTs * 1000).toISOString(),
    ttlSeconds: effectiveTtl,
  };
}

module.exports = {
  isConfigured,
  getPublicConfig,
  deriveAgoraUid,
  buildRtcToken,
  RtcRole,
};

