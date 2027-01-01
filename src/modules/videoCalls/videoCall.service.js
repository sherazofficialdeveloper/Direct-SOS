const crypto = require('crypto');
const mongoose = require('mongoose');
const VideoCall = require('./videoCall.model');
const { VIDEO_CALL_STATUS, ATTEMPT_STATUS } = require('./videoCall.model');
const agoraTokenService = require('./agoraToken.service');
const Organization = require('../organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../organizations/organization.model');
const Collection = require('../collections/collection.model');
const User = require('../users/user.model');
const Sos = require('../sos/sos.model');
const PushToken = require('../notifications/pushToken.model');
const Notification = require('../notifications/notification.model');
const pushProvider = require('../../services/push/push.provider');
const wsHub = require('../../services/realtime/wsHub');
const schedulerService = require('../scheduler/scheduler.service');
const auditService = require('../audit/audit.service');
const ApiError = require('../../utils/ApiError');
const logger = require('../../config/logger');
const { ROLES } = require('../../constants/roles');
const { USER_STATUS } = require('../../constants/sosConstants');
const { resolveTenantScope, buildOrganizationFilter, assertOrganizationFeature } = require('../../utils/tenantScope');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');

const JOB_TYPE_RING_TIMEOUT = 'video_call_ring_timeout';
const RING_TIMEOUT_MS = 45 * 1000;
const inFlightInitiations = new Map();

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

function userBelongsToGroup(userDoc, groupId) {
  const gid = String(groupId);
  if (String(userDoc.collectionId || '') === gid) return true;
  return Array.isArray(userDoc.groupMemberships)
    && userDoc.groupMemberships.some((m) => String(m?.collectionId?._id || m?.collectionId || '') === gid);
}

/**
 * Single centralized source of truth for effective video calling permission.
 */
function computeEffectiveVideoCallPermission({ org, group, user }) {
  const orgEnabled = Boolean(org && org.status === ORGANIZATION_STATUS.ACTIVE && org.features?.videoCalling?.enabled === true);
  if (!orgEnabled) {
    return {
      effectiveEnabled: false,
      orgEnabled: false,
      leaderApproved: false,
      userPreferenceEnabled: user?.videoCallPreferenceEnabled !== false,
      reason: 'ORGANIZATION_DISABLED',
    };
  }

  const allowAll = Boolean(group?.videoCallSettings?.allowAllUsers);
  const approvedSet = new Set((group?.videoCallSettings?.approvedUserIds || []).map((id) => String(id)));
  const isLeaderOrAdmin = [ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(user?.role);
  const leaderApproved = isLeaderOrAdmin || allowAll || approvedSet.has(String(user?._id || user?.id || ''));

  if (!leaderApproved) {
    return {
      effectiveEnabled: false,
      orgEnabled: true,
      leaderApproved: false,
      userPreferenceEnabled: user?.videoCallPreferenceEnabled !== false,
      reason: 'LEADER_DISABLED',
    };
  }

  const userPreferenceEnabled = user?.videoCallPreferenceEnabled !== false;
  if (!userPreferenceEnabled) {
    return {
      effectiveEnabled: false,
      orgEnabled: true,
      leaderApproved: true,
      userPreferenceEnabled: false,
      reason: 'USER_DISABLED',
    };
  }

  return {
    effectiveEnabled: true,
    orgEnabled: true,
    leaderApproved: true,
    userPreferenceEnabled: true,
    reason: null,
  };
}

function buildUniqueChannelName(sosId, attemptIndex) {
  const suffix = crypto.randomBytes(4).toString('hex');
  return `dsos_${String(sosId).slice(-10)}_a${attemptIndex}_${suffix}`;
}

async function notifyIncomingCall({ videoCall, caller, recipient, group, attemptIndex, channelName }) {
  const payload = {
    videoCallId: String(videoCall._id),
    sosId: String(videoCall.sosId),
    organizationId: String(videoCall.organizationId),
    groupId: String(videoCall.groupId),
    groupName: group?.name || 'Group',
    callerId: String(caller._id),
    callerName: caller.username || 'User',
    recipientId: String(recipient._id),
    attemptIndex,
    channelName,
    status: VIDEO_CALL_STATUS.RINGING,
  };

  wsHub.broadcastEvent({
    eventType: 'video_call.incoming',
    eventId: `vc_in:${videoCall._id}:${attemptIndex}`,
    organizationId: String(videoCall.organizationId),
    targetUserIds: [String(recipient._id)],
    payload,
  });

  try {
    await Notification.create({
      recipientUserId: recipient._id,
      organizationId: videoCall.organizationId,
      sosId: videoCall.sosId,
      category: 'sos',
      title: `Incoming SOS Video Call — ${caller.username || 'User'}`,
      body: `${caller.username || 'A team member'} triggered SOS in ${group?.name || 'your group'}. Tap to answer.`,
    });
  } catch (err) {
    logger.warn('Failed to persist incoming video call notification', { error: err.message });
  }

  try {
    const tokens = await PushToken.find({ userId: recipient._id, active: true }).lean();
    for (const t of tokens) {
      // eslint-disable-next-line no-await-in-loop
      await pushProvider.sendToToken({
        token: t.token,
        title: `Incoming SOS Video Call — ${caller.username || 'User'}`,
        body: `SOS triggered in ${group?.name || 'your group'}. Tap to answer.`,
        data: {
          type: 'VIDEO_CALL_INCOMING',
          videoCallId: String(videoCall._id),
          sosId: String(videoCall.sosId),
          attemptIndex: String(attemptIndex),
        },
        androidChannelId: 'directsos_sos',
      });
    }
  } catch (err) {
    logger.warn('Failed to send incoming video call push', { error: err.message });
  }
}

async function resolveValidForwardingRecipients({ orgId, caller, group }) {
  const overrideIds = Array.isArray(caller.videoCallRecipientOverrideIds)
    ? caller.videoCallRecipientOverrideIds.map((id) => String(id))
    : [];
  const groupOrdered = Array.isArray(group?.videoCallSettings?.forwardingRecipients)
    ? [...group.videoCallSettings.forwardingRecipients]
        .sort((a, b) => (a.priority || 0) - (b.priority || 0))
        .map((r) => String(r.userId))
    : [];

  const candidateIds = overrideIds.length > 0 ? overrideIds : groupOrdered;
  const dedupedIds = [...new Set(candidateIds)].filter((id) => id !== String(caller._id));
  if (dedupedIds.length === 0) return [];

  const validUsers = await User.find({
    _id: { $in: dedupedIds },
    organizationId: orgId,
    role: { $in: [ROLES.PEOPLE_LEADER, ROLES.ADMIN] },
    status: USER_STATUS.ACTIVE,
    deletedAt: null,
    pendingDeletion: { $ne: true },
  })
    .select('_id username role organizationId')
    .lean();

  const byId = new Map(validUsers.map((u) => [String(u._id), u]));
  return dedupedIds.map((id) => byId.get(id)).filter(Boolean);
}

async function isRecipientBusy(recipientId, excludeCallId = null) {
  const active = await VideoCall.findOne({
    ...(excludeCallId ? { _id: { $ne: excludeCallId } } : {}),
    status: { $in: [VIDEO_CALL_STATUS.RINGING, VIDEO_CALL_STATUS.ACCEPTED] },
    $or: [{ callerId: recipientId }, { currentRecipientId: recipientId }],
  })
    .select('_id')
    .lean();
  return Boolean(active);
}

async function startAttemptOnCall({ videoCall, caller, group, recipients, startIndex }) {
  const attempts = [...(videoCall.attempts || [])];
  for (let idx = startIndex; idx < recipients.length; idx += 1) {
    const candidate = recipients[idx];
    // eslint-disable-next-line no-await-in-loop
    const busy = await isRecipientBusy(candidate._id, videoCall._id);
    const channelName = buildUniqueChannelName(videoCall.sosId, idx);
    const callerUid = agoraTokenService.deriveAgoraUid(caller._id);
    const recipientUid = agoraTokenService.deriveAgoraUid(candidate._id);

    if (busy) {
      attempts.push({
        attemptIndex: idx,
        recipientId: candidate._id,
        channelName,
        status: ATTEMPT_STATUS.BUSY,
        startedAt: new Date(),
        endedAt: new Date(),
        reason: 'Recipient busy on another call',
        callerUid,
        recipientUid,
      });
      wsHub.broadcastEvent({
        eventType: 'video_call.busy',
        eventId: `vc_busy:${videoCall._id}:${idx}`,
        organizationId: String(videoCall.organizationId),
        targetUserIds: [String(caller._id)],
        payload: {
          videoCallId: String(videoCall._id),
          attemptIndex: idx,
          recipientId: String(candidate._id),
          recipientName: candidate.username,
        },
      });
      continue;
    }

    attempts.push({
      attemptIndex: idx,
      recipientId: candidate._id,
      channelName,
      status: ATTEMPT_STATUS.RINGING,
      startedAt: new Date(),
      callerUid,
      recipientUid,
    });

    videoCall.currentRecipientId = candidate._id;
    videoCall.currentAttemptIndex = idx;
    videoCall.channelName = channelName;
    videoCall.status = VIDEO_CALL_STATUS.RINGING;
    videoCall.ringingAt = new Date();
    videoCall.attempts = attempts;
    await videoCall.save();

    await schedulerService.scheduleJob(
      JOB_TYPE_RING_TIMEOUT,
      { videoCallId: String(videoCall._id), attemptIndex: idx },
      new Date(Date.now() + RING_TIMEOUT_MS)
    );

    await notifyIncomingCall({
      videoCall,
      caller,
      recipient: candidate,
      group,
      attemptIndex: idx,
      channelName,
    });

    const callerRtc = agoraTokenService.isConfigured()
      ? agoraTokenService.buildRtcToken({ channelName, uid: callerUid })
      : null;

    wsHub.broadcastEvent({
      eventType: startIndex === 0 ? 'video_call.ringing' : 'video_call.forwarded',
      eventId: `vc_ring:${videoCall._id}:${idx}`,
      organizationId: String(videoCall.organizationId),
      targetUserIds: [String(caller._id)],
      payload: {
        videoCallId: String(videoCall._id),
        sosId: String(videoCall.sosId),
        attemptIndex: idx,
        recipientId: String(candidate._id),
        recipientName: candidate.username,
        channelName,
        rtc: callerRtc,
      },
    });

    return { videoCall, activeAttemptIndex: idx, callerRtc };
  }

  // All recipients exhausted -> Option C SIM fallback offered
  videoCall.attempts = attempts;
  videoCall.currentRecipientId = null;
  videoCall.status = VIDEO_CALL_STATUS.SIM_FALLBACK_OFFERED;
  videoCall.endedAt = new Date();
  videoCall.terminationReason = 'ALL_RECIPIENTS_UNAVAILABLE';
  videoCall.simFallbackOffered = true;
  videoCall.simFallbackNumber = group?.emergencyCallNumber || '';
  await videoCall.save();

  wsHub.broadcastEvent({
    eventType: 'video_call.failed',
    eventId: `vc_fail:${videoCall._id}`,
    organizationId: String(videoCall.organizationId),
    targetUserIds: [String(caller._id)],
    payload: {
      videoCallId: String(videoCall._id),
      sosId: String(videoCall.sosId),
      status: VIDEO_CALL_STATUS.SIM_FALLBACK_OFFERED,
      simFallbackOffered: true,
      emergencyCallNumber: videoCall.simFallbackNumber,
      reason: 'No assigned video-call recipient was available',
    },
  });

  return { videoCall, activeAttemptIndex: null, callerRtc: null };
}

async function initiateSosVideoCallRouting(sosOrId) {
  const sosIdKey = typeof sosOrId === 'object' && sosOrId?._id ? String(sosOrId._id) : String(sosOrId || '');
  if (sosIdKey && inFlightInitiations.has(sosIdKey)) {
    return inFlightInitiations.get(sosIdKey);
  }
  const runPromise = (async () => {
    const sos = typeof sosOrId === 'object' && sosOrId?._id
      ? sosOrId
      : await Sos.findById(sosOrId).lean();
    if (!sos) throw ApiError.notFound('SOS incident not found');
    if (sos.incidentType === 'assistant') {
      return { skipped: true, reason: 'ASSISTANT_SOS_EXCLUDED' };
    }

    const existing = await VideoCall.findOne({ sosId: sos._id });
    if (existing) {
      let callerRtc = null;
      if (
        [VIDEO_CALL_STATUS.RINGING, VIDEO_CALL_STATUS.ACCEPTED].includes(existing.status)
        && agoraTokenService.isConfigured()
      ) {
        const uid = agoraTokenService.deriveAgoraUid(existing.callerId);
        callerRtc = agoraTokenService.buildRtcToken({ channelName: existing.channelName, uid });
      }
      return { videoCall: existing.toJSON(), alreadyExisted: true, rtc: callerRtc };
    }

    const [org, group, caller] = await Promise.all([
      sos.organizationId ? Organization.findById(sos.organizationId).lean() : null,
      sos.collectionId ? Collection.findById(sos.collectionId).lean() : null,
      User.findById(sos.userId).lean(),
    ]);

    if (!org || !group || !caller) {
      return { skipped: true, reason: 'MISSING_ORG_GROUP_OR_CALLER' };
    }

    const perm = computeEffectiveVideoCallPermission({ org, group, user: caller });
    if (!perm.effectiveEnabled) {
      return { skipped: true, reason: perm.reason };
    }

    const recipients = await resolveValidForwardingRecipients({
      orgId: org._id,
      caller,
      group,
    });

    const baseChannel = buildUniqueChannelName(sos._id, 0);
    if (!agoraTokenService.isConfigured() || recipients.length === 0) {
      const reason = !agoraTokenService.isConfigured() ? 'AGORA_UNCONFIGURED' : 'NO_RECIPIENTS_CONFIGURED';
      const fallbackCall = await VideoCall.create({
        organizationId: org._id,
        sosId: sos._id,
        groupId: group._id,
        callerId: caller._id,
        assignedRecipientIds: recipients.map((r) => r._id),
        channelName: baseChannel,
        status: VIDEO_CALL_STATUS.SIM_FALLBACK_OFFERED,
        terminationReason: reason,
        simFallbackOffered: true,
        simFallbackNumber: group.emergencyCallNumber || '',
        endedAt: new Date(),
      });
      wsHub.broadcastEvent({
        eventType: 'video_call.failed',
        eventId: `vc_fail:${fallbackCall._id}`,
        organizationId: String(org._id),
        targetUserIds: [String(caller._id)],
        payload: {
          videoCallId: String(fallbackCall._id),
          sosId: String(sos._id),
          status: VIDEO_CALL_STATUS.SIM_FALLBACK_OFFERED,
          simFallbackOffered: true,
          emergencyCallNumber: group.emergencyCallNumber || '',
          reason,
        },
      });
      return { videoCall: fallbackCall.toJSON(), alreadyExisted: false, rtc: null };
    }

    let videoCall;
    try {
      videoCall = await VideoCall.create({
        organizationId: org._id,
        sosId: sos._id,
        groupId: group._id,
        callerId: caller._id,
        assignedRecipientIds: recipients.map((r) => r._id),
        channelName: baseChannel,
        status: VIDEO_CALL_STATUS.RINGING,
      });
    } catch (err) {
      if (err.code === 11000) {
        const raced = await VideoCall.findOne({ sosId: sos._id });
        if (raced) {
          const callerRtc = [VIDEO_CALL_STATUS.RINGING, VIDEO_CALL_STATUS.ACCEPTED].includes(raced.status) && agoraTokenService.isConfigured()
            ? agoraTokenService.buildRtcToken({ channelName: raced.channelName, uid: agoraTokenService.deriveAgoraUid(raced.callerId) })
            : null;
          return { videoCall: raced.toJSON(), alreadyExisted: true, rtc: callerRtc };
        }
      }
      throw err;
    }

    const started = await startAttemptOnCall({
      videoCall,
      caller,
      group,
      recipients,
      startIndex: 0,
    });

    await auditService.recordAuditEvent({
      actorId: caller._id,
      actorRole: caller.role,
      organizationId: org._id,
      action: 'video_call.initiate',
      targetResource: 'VideoCall',
      targetId: videoCall._id,
      outcome: 'success',
      metadata: { sosId: String(sos._id), recipientCount: recipients.length },
    });

    return {
      videoCall: started.videoCall.toJSON(),
      alreadyExisted: false,
      rtc: started.callerRtc,
    };
  })();

  if (sosIdKey) {
    inFlightInitiations.set(sosIdKey, runPromise);
  }
  try {
    return await runPromise;
  } finally {
    if (sosIdKey) {
      inFlightInitiations.delete(sosIdKey);
    }
  }
}


async function advanceCallForwarding({ videoCallId, attemptIndex, reason = 'timeout' }) {
  const claimed = await VideoCall.findOneAndUpdate(
    {
      _id: videoCallId,
      status: VIDEO_CALL_STATUS.RINGING,
      currentAttemptIndex: Number(attemptIndex),
    },
    {
      $set: {
        [`attempts.${Number(attemptIndex)}.status`]: reason === 'rejected' ? ATTEMPT_STATUS.REJECTED : ATTEMPT_STATUS.MISSED,
        [`attempts.${Number(attemptIndex)}.endedAt`]: new Date(),
        [`attempts.${Number(attemptIndex)}.reason`]: reason,
        forwardingReason: reason,
      },
    },
    { returnDocument: 'after' }
  );

  if (!claimed) {
    return null;
  }

  const prevRecipientId = claimed.currentRecipientId;
  if (prevRecipientId) {
    wsHub.broadcastEvent({
      eventType: reason === 'rejected' ? 'video_call.rejected' : 'video_call.missed',
      eventId: `vc_adv:${claimed._id}:${attemptIndex}`,
      organizationId: String(claimed.organizationId),
      targetUserIds: [String(prevRecipientId)],
      payload: {
        videoCallId: String(claimed._id),
        attemptIndex: Number(attemptIndex),
        reason,
      },
    });
  }

  const [caller, group, users] = await Promise.all([
    User.findById(claimed.callerId).lean(),
    Collection.findById(claimed.groupId).lean(),
    User.find({
      _id: { $in: claimed.assignedRecipientIds },
      status: USER_STATUS.ACTIVE,
      deletedAt: null,
    })
      .select('_id username role organizationId')
      .lean(),
  ]);

  const byId = new Map(users.map((u) => [String(u._id), u]));
  const orderedRecipients = (claimed.assignedRecipientIds || []).map((id) => byId.get(String(id))).filter(Boolean);

  return startAttemptOnCall({
    videoCall: claimed,
    caller,
    group,
    recipients: orderedRecipients,
    startIndex: Number(attemptIndex) + 1,
  });
}

schedulerService.registerHandler(JOB_TYPE_RING_TIMEOUT, async ({ videoCallId, attemptIndex }) => {
  await advanceCallForwarding({ videoCallId, attemptIndex, reason: '45s_timeout' });
});

async function acceptVideoCall(videoCallId, reqUser, { attemptIndex } = {}) {
  if (!mongoose.Types.ObjectId.isValid(videoCallId)) {
    throw ApiError.badRequest('Invalid video call ID');
  }
  const existing = await VideoCall.findById(videoCallId).lean();
  if (!existing) throw ApiError.notFound('Video call not found');

  if (String(existing.organizationId) !== String(reqUser.organizationId || '') && reqUser.role !== ROLES.ADMIN) {
    throw ApiError.forbidden('Cross-organization call access denied');
  }
  if (String(existing.currentRecipientId || '') !== String(reqUser._id)) {
    throw ApiError.forbidden('You are not the active recipient for this call attempt');
  }
  if (attemptIndex !== undefined && Number(attemptIndex) !== existing.currentAttemptIndex) {
    throw ApiError.conflict('This call attempt has expired or been forwarded');
  }

  await assertOrganizationFeature(existing.organizationId, 'videoCalling');
  if (!agoraTokenService.isConfigured()) {
    throw ApiError.serviceUnavailable('Agora video calling is not configured on the server');
  }

  const idx = existing.currentAttemptIndex;
  const recipientUid = agoraTokenService.deriveAgoraUid(reqUser._id);

  const accepted = await VideoCall.findOneAndUpdate(
    {
      _id: videoCallId,
      status: VIDEO_CALL_STATUS.RINGING,
      currentRecipientId: reqUser._id,
      currentAttemptIndex: idx,
    },
    {
      $set: {
        status: VIDEO_CALL_STATUS.ACCEPTED,
        answeredAt: new Date(),
        [`attempts.${idx}.status`]: ATTEMPT_STATUS.ACCEPTED,
        [`attempts.${idx}.recipientUid`]: recipientUid,
      },
    },
    { returnDocument: 'after' }
  );

  if (!accepted) {
    throw ApiError.conflict('Call is no longer ringing or was already accepted/ended');
  }

  const recipientRtc = agoraTokenService.buildRtcToken({
    channelName: accepted.channelName,
    uid: recipientUid,
  });
  const callerRtc = agoraTokenService.buildRtcToken({
    channelName: accepted.channelName,
    uid: agoraTokenService.deriveAgoraUid(accepted.callerId),
  });

  wsHub.broadcastEvent({
    eventType: 'video_call.accepted',
    eventId: `vc_acc:${accepted._id}:${idx}`,
    organizationId: String(accepted.organizationId),
    targetUserIds: [String(accepted.callerId)],
    payload: {
      videoCallId: String(accepted._id),
      sosId: String(accepted.sosId),
      channelName: accepted.channelName,
      recipientId: String(reqUser._id),
      recipientName: reqUser.username,
      rtc: callerRtc,
    },
  });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: accepted.organizationId,
    action: 'video_call.accept',
    targetResource: 'VideoCall',
    targetId: accepted._id,
    outcome: 'success',
    metadata: { attemptIndex: idx },
  });

  return { videoCall: accepted.toJSON(), rtc: recipientRtc };
}

async function rejectVideoCall(videoCallId, reqUser, { reason = 'rejected', attemptIndex } = {}) {
  if (!mongoose.Types.ObjectId.isValid(videoCallId)) {
    throw ApiError.badRequest('Invalid video call ID');
  }
  const existing = await VideoCall.findById(videoCallId).lean();
  if (!existing) throw ApiError.notFound('Video call not found');

  if (String(existing.currentRecipientId || '') !== String(reqUser._id)) {
    throw ApiError.forbidden('You are not the active recipient for this call attempt');
  }
  if (attemptIndex !== undefined && Number(attemptIndex) !== existing.currentAttemptIndex) {
    throw ApiError.conflict('This call attempt has already expired or been forwarded');
  }

  const result = await advanceCallForwarding({
    videoCallId,
    attemptIndex: existing.currentAttemptIndex,
    reason: reason || 'rejected',
  });

  if (!result) {
    throw ApiError.conflict('Call is no longer in ringing state');
  }

  return { videoCall: result.videoCall.toJSON() };
}

async function endVideoCall(videoCallId, reqUser, { reason = 'completed' } = {}) {
  if (!mongoose.Types.ObjectId.isValid(videoCallId)) {
    throw ApiError.badRequest('Invalid video call ID');
  }
  const existing = await VideoCall.findById(videoCallId);
  if (!existing) throw ApiError.notFound('Video call not found');

  const isParticipant =
    String(existing.callerId) === String(reqUser._id)
    || String(existing.currentRecipientId || '') === String(reqUser._id)
    || reqUser.role === ROLES.ADMIN;
  if (!isParticipant) {
    throw ApiError.forbidden('Only call participants can end this video call');
  }
  if (![VIDEO_CALL_STATUS.RINGING, VIDEO_CALL_STATUS.ACCEPTED].includes(existing.status)) {
    return { videoCall: existing.toJSON() };
  }

  const now = new Date();
  const nextStatus = existing.status === VIDEO_CALL_STATUS.RINGING
    ? VIDEO_CALL_STATUS.CANCELLED
    : VIDEO_CALL_STATUS.ENDED;
  const durationSeconds = existing.answeredAt
    ? Math.max(0, Math.round((now.getTime() - new Date(existing.answeredAt).getTime()) / 1000))
    : 0;

  existing.status = nextStatus;
  existing.endedAt = now;
  existing.durationSeconds = durationSeconds;
  existing.terminationReason = reason;
  if (existing.attempts[existing.currentAttemptIndex]?.status === ATTEMPT_STATUS.RINGING) {
    existing.attempts[existing.currentAttemptIndex].status = ATTEMPT_STATUS.CANCELLED;
    existing.attempts[existing.currentAttemptIndex].endedAt = now;
  }
  await existing.save();

  const targets = [String(existing.callerId)];
  if (existing.currentRecipientId) targets.push(String(existing.currentRecipientId));
  wsHub.broadcastEvent({
    eventType: 'video_call.ended',
    eventId: `vc_end:${existing._id}`,
    organizationId: String(existing.organizationId),
    targetUserIds: targets,
    payload: {
      videoCallId: String(existing._id),
      status: nextStatus,
      durationSeconds,
      reason,
    },
  });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: existing.organizationId,
    action: 'video_call.end',
    targetResource: 'VideoCall',
    targetId: existing._id,
    outcome: 'success',
    metadata: { status: nextStatus, durationSeconds, reason },
  });

  return { videoCall: existing.toJSON() };
}

async function refreshVideoCallToken(videoCallId, reqUser) {
  if (!mongoose.Types.ObjectId.isValid(videoCallId)) {
    throw ApiError.badRequest('Invalid video call ID');
  }
  const existing = await VideoCall.findById(videoCallId).lean();
  if (!existing) throw ApiError.notFound('Video call not found');

  if (![VIDEO_CALL_STATUS.RINGING, VIDEO_CALL_STATUS.ACCEPTED].includes(existing.status)) {
    throw ApiError.badRequest('Cannot refresh token for an inactive call');
  }
  const isParticipant =
    String(existing.callerId) === String(reqUser._id)
    || String(existing.currentRecipientId || '') === String(reqUser._id);
  if (!isParticipant) {
    throw ApiError.forbidden('Only active call participants can refresh RTC tokens');
  }

  await assertOrganizationFeature(existing.organizationId, 'videoCalling');
  const uid = agoraTokenService.deriveAgoraUid(reqUser._id);
  const rtc = agoraTokenService.buildRtcToken({ channelName: existing.channelName, uid });
  return { rtc };
}

async function confirmSimFallback(videoCallId, reqUser, { confirmed }) {
  if (!mongoose.Types.ObjectId.isValid(videoCallId)) {
    throw ApiError.badRequest('Invalid video call ID');
  }
  const existing = await VideoCall.findById(videoCallId);
  if (!existing) throw ApiError.notFound('Video call not found');
  if (String(existing.callerId) !== String(reqUser._id)) {
    throw ApiError.forbidden('Only the SOS caller can confirm SIM dialer fallback');
  }

  existing.simFallbackConfirmed = Boolean(confirmed);
  if (confirmed) {
    existing.status = VIDEO_CALL_STATUS.SIM_FALLBACK_CONFIRMED;
    existing.simFallbackConfirmedAt = new Date();
  }
  await existing.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: existing.organizationId,
    action: 'video_call.sim_fallback',
    targetResource: 'VideoCall',
    targetId: existing._id,
    outcome: 'success',
    metadata: { confirmed: Boolean(confirmed), number: existing.simFallbackNumber },
  });

  return { videoCall: existing.toJSON() };
}

async function assertGroupManagePermission(groupId, reqUser) {
  if (!mongoose.Types.ObjectId.isValid(groupId)) {
    throw ApiError.badRequest('Invalid group ID');
  }
  const group = await Collection.findById(groupId);
  if (!group || group.pendingDeletion) {
    throw ApiError.notFound('Group not found');
  }
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or authorized People Leaders can manage video-call settings');
  }
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (String(group.organizationId) !== String(reqUser.organizationId)) {
      throw ApiError.forbidden('Cross-organization group access denied');
    }
  }
  await assertOrganizationFeature(group.organizationId, 'videoCalling');
  return group;
}

async function getVideoCallConfig(query = {}, reqUser) {
  const scopeOrgId = resolveTenantScope(reqUser, query.organizationId);
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    // User role: return only their own effective permission, preference & eligible recipients
    const [org, group, user, leadersInOrg] = await Promise.all([
      reqUser.organizationId ? Organization.findById(reqUser.organizationId).lean() : null,
      reqUser.collectionId ? Collection.findById(reqUser.collectionId).lean() : null,
      User.findById(reqUser._id).lean(),
      reqUser.organizationId
        ? User.find({
            organizationId: reqUser.organizationId,
            deletedAt: null,
            pendingDeletion: { $ne: true },
            status: USER_STATUS.ACTIVE,
            role: { $in: [ROLES.PEOPLE_LEADER, ROLES.ADMIN] },
          })
            .select('_id username email role status')
            .sort({ username: 1 })
            .lean()
        : Promise.resolve([]),
    ]);
    return {
      agora: agoraTokenService.getPublicConfig(),
      permission: computeEffectiveVideoCallPermission({ org, group, user }),
      selectedRecipientIds: (user?.videoCallRecipientOverrideIds || []).map((id) => String(id)),
      eligibleRecipients: leadersInOrg.map((l) => ({
        id: String(l._id),
        username: l.username,
        email: l.email,
        role: l.role,
      })),
    };
  }

  const orgFilter = buildOrganizationFilter(scopeOrgId);
  const groupFilter = {
    ...orgFilter,
    pendingDeletion: { $ne: true },
  };

  const [groups, orgs] = await Promise.all([
    Collection.find(groupFilter).sort({ name: 1 }).lean(),
    Organization.find(scopeOrgId ? { _id: scopeOrgId } : {}).select('name code features status').lean(),
  ]);

  const selectedGroupId = query.groupId && groups.some((g) => String(g._id) === String(query.groupId))
    ? String(query.groupId)
    : groups[0]
      ? String(groups[0]._id)
      : null;

  let groupUsers = [];
  let eligibleRecipients = [];
  if (selectedGroupId) {
    const selectedGroup = groups.find((g) => String(g._id) === selectedGroupId);
    const [usersInGroup, leadersInOrg] = await Promise.all([
      User.find({
        organizationId: selectedGroup.organizationId,
        deletedAt: null,
        pendingDeletion: { $ne: true },
        role: ROLES.USER,
        $or: [{ collectionId: selectedGroup._id }, { 'groupMemberships.collectionId': selectedGroup._id }],
      })
        .select('_id username email role status videoCallPreferenceEnabled collectionId groupMemberships')
        .sort({ username: 1 })
        .lean(),
      User.find({
        organizationId: selectedGroup.organizationId,
        deletedAt: null,
        pendingDeletion: { $ne: true },
        status: USER_STATUS.ACTIVE,
        role: { $in: [ROLES.PEOPLE_LEADER, ROLES.ADMIN] },
      })
        .select('_id username email role status')
        .sort({ username: 1 })
        .lean(),
    ]);

    const orgDoc = orgs.find((o) => String(o._id) === String(selectedGroup.organizationId));
    groupUsers = usersInGroup.map((u) => ({
      id: String(u._id),
      username: u.username,
      email: u.email,
      status: u.status,
      permission: computeEffectiveVideoCallPermission({ org: orgDoc, group: selectedGroup, user: u }),
    }));
    const approvedSet = new Set((selectedGroup.videoCallSettings?.approvedUserIds || []).map((id) => String(id)));
    groupUsers = usersInGroup.map((u) => {
      const effectivePermission = computeEffectiveVideoCallPermission({ org: orgDoc, group: selectedGroup, user: u });
      return {
        id: String(u._id),
        username: u.username,
        email: u.email,
        status: u.status,
        individuallyApproved: approvedSet.has(String(u._id)),
        effectivePermission,
        permission: effectivePermission,
      };
    });
    eligibleRecipients = leadersInOrg.map((l) => ({
      id: String(l._id),
      username: l.username,
      email: l.email,
      role: l.role,
    }));
  }

  const businessOrgs = scopeOrgId
    ? orgs
    : orgs.filter((o) => !/^enforix$/i.test(String(o.name || '')) && !/^enforix$/i.test(String(o.code || '')));
  const enabledCount = businessOrgs.filter((o) => Boolean(o.features?.videoCalling?.enabled)).length;
  const disabledCount = businessOrgs.length - enabledCount;
  const organizationFeature = {
    totalOrgs: businessOrgs.length,
    enabledCount,
    disabledCount,
    mixed: enabledCount > 0 && disabledCount > 0,
    enabled: businessOrgs.length > 0 && enabledCount === businessOrgs.length,
    allOrganizations: !scopeOrgId,
  };

  return {
    agora: agoraTokenService.getPublicConfig(),
    organizationFeature,
    organizations: businessOrgs.map((o) => ({
      id: String(o._id),
      name: o.name,
      code: o.code,
      videoCallingEnabled: Boolean(o.features?.videoCalling?.enabled),
    })),
    groups: groups.map((g) => ({
      id: String(g._id),
      name: g.name,
      organizationId: String(g.organizationId || ''),
      emergencyCallNumber: g.emergencyCallNumber,
      videoCallSettings: {
        allowAllUsers: Boolean(g.videoCallSettings?.allowAllUsers),
        approvedUserIds: (g.videoCallSettings?.approvedUserIds || []).map((id) => String(id)),
        forwardingRecipients: (g.videoCallSettings?.forwardingRecipients || [])
          .sort((a, b) => (a.priority || 0) - (b.priority || 0))
          .map((r) => ({ userId: String(r.userId), priority: r.priority })),
      },
    })),
    selectedGroupId,
    groupUsers,
    eligibleRecipients,
  };
}

async function updateGroupVideoCallSettings(groupId, payload, reqUser) {
  const group = await assertGroupManagePermission(groupId, reqUser);
  const current = group.videoCallSettings || {};
  const nextSettings = {
    allowAllUsers: payload.allowAllUsers !== undefined ? Boolean(payload.allowAllUsers) : Boolean(current.allowAllUsers),
    // Explicitly preserve approvedUserIds when allowAllUsers is toggled OFF!
    approvedUserIds: current.approvedUserIds || [],
    forwardingRecipients: current.forwardingRecipients || [],
  };

  if (payload.approvedUserIds !== undefined) {
    const dedupedApproved = [...new Set(payload.approvedUserIds.map((id) => String(id)))];
    if (dedupedApproved.length > 0) {
      const validUsers = await User.find({
        _id: { $in: dedupedApproved },
        organizationId: group.organizationId,
        deletedAt: null,
        pendingDeletion: { $ne: true },
      }).lean();
      if (validUsers.length !== dedupedApproved.length) {
        throw ApiError.badRequest('One or more approvedUserIds do not belong to this organization');
      }
    }
    nextSettings.approvedUserIds = dedupedApproved;
  }

  if (payload.forwardingRecipients !== undefined) {
    const seen = new Set();
    const normalized = [];
    for (let i = 0; i < payload.forwardingRecipients.length; i += 1) {
      const item = payload.forwardingRecipients[i];
      const uid = String(item?.userId || '').trim();
      if (!uid) throw ApiError.badRequest('Forwarding recipient userId is required');
      if (seen.has(uid)) {
        throw ApiError.badRequest('Duplicate recipients are not allowed in the same forwarding sequence');
      }
      seen.add(uid);
      normalized.push({ userId: uid, priority: item.priority || i + 1 });
    }
    if (normalized.length > 0) {
      const recipients = await User.find({
        _id: { $in: normalized.map((n) => n.userId) },
        organizationId: group.organizationId,
        role: { $in: [ROLES.PEOPLE_LEADER, ROLES.ADMIN] },
        status: USER_STATUS.ACTIVE,
        deletedAt: null,
        pendingDeletion: { $ne: true },
      }).lean();
      if (recipients.length !== normalized.length) {
        throw ApiError.badRequest(
          'All forwarding recipients must be active, authorized People Leaders or Admins in the same organization'
        );
      }
    }
    nextSettings.forwardingRecipients = normalized
      .sort((a, b) => a.priority - b.priority)
      .map((item, idx) => ({ userId: item.userId, priority: idx + 1 }));
  }

  group.videoCallSettings = nextSettings;
  await group.save();

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: group.organizationId,
    action: 'video_call.group_settings.update',
    targetResource: 'Collection',
    targetId: group._id,
    outcome: 'success',
    metadata: {
      allowAllUsers: nextSettings.allowAllUsers,
      approvedCount: nextSettings.approvedUserIds.length,
      forwardingCount: nextSettings.forwardingRecipients.length,
    },
  });

  return group.toJSON();
}

async function updateIndividualUserPermissions(groupId, { userIds, enabled }, reqUser) {
  const group = await assertGroupManagePermission(groupId, reqUser);
  const targetUsers = await User.find({
    _id: { $in: userIds },
    organizationId: group.organizationId,
    deletedAt: null,
    pendingDeletion: { $ne: true },
  }).lean();

  const validTargets = targetUsers.filter((u) => userBelongsToGroup(u, group._id));
  if (validTargets.length !== userIds.length) {
    throw ApiError.badRequest('All selected users must belong to this organization and group');
  }

  const currentSet = new Set((group.videoCallSettings?.approvedUserIds || []).map((id) => String(id)));
  for (const uid of userIds) {
    if (enabled) currentSet.add(String(uid));
    else currentSet.delete(String(uid));
  }

  group.videoCallSettings = {
    allowAllUsers: Boolean(group.videoCallSettings?.allowAllUsers),
    approvedUserIds: Array.from(currentSet),
    forwardingRecipients: group.videoCallSettings?.forwardingRecipients || [],
  };
  await group.save();

  return group.toJSON();
}

async function updateMyVideoCallPreference(payloadOrEnabled, reqUser) {
  const user = await User.findById(reqUser._id);
  if (!user) throw ApiError.notFound('User not found');

  const isObj = payloadOrEnabled && typeof payloadOrEnabled === 'object';
  const enabled = isObj ? payloadOrEnabled.enabled : payloadOrEnabled;
  const recipientIds = isObj && Array.isArray(payloadOrEnabled.recipientIds)
    ? [...new Set(payloadOrEnabled.recipientIds.map(String).filter(Boolean))]
    : undefined;

  if (enabled === undefined && recipientIds === undefined) {
    throw ApiError.badRequest('enabled or recipientIds is required');
  }

  if (enabled === true) {
    const [org, group] = await Promise.all([
      user.organizationId ? Organization.findById(user.organizationId).lean() : null,
      user.collectionId ? Collection.findById(user.collectionId).lean() : null,
    ]);
    const check = computeEffectiveVideoCallPermission({
      org,
      group,
      user: { ...user.toObject(), videoCallPreferenceEnabled: true },
    });
    if (!check.effectiveEnabled) {
      throw ApiError.forbidden('Video calling cannot be enabled until your Organisation and People Leader grant access');
    }
  }

  if (recipientIds !== undefined) {
    if (recipientIds.length > 0) {
      const validRecipients = await User.find({
        _id: { $in: recipientIds },
        organizationId: user.organizationId,
        role: { $in: [ROLES.PEOPLE_LEADER, ROLES.ADMIN] },
        status: USER_STATUS.ACTIVE,
        deletedAt: null,
        pendingDeletion: { $ne: true },
      })
        .select('_id')
        .lean();
      if (validRecipients.length !== recipientIds.length) {
        throw ApiError.badRequest('All selected recipients must be active People Leaders in your organisation');
      }
    }
    user.videoCallRecipientOverrideIds = recipientIds;
  }

  if (typeof enabled === 'boolean') {
    user.videoCallPreferenceEnabled = enabled;
  }
  await user.save();

  return {
    videoCallPreferenceEnabled: user.videoCallPreferenceEnabled,
    selectedRecipientIds: (user.videoCallRecipientOverrideIds || []).map((id) => String(id)),
  };
}

async function listVideoCallHistory(query = {}, reqUser) {
  const scopeOrgId = resolveTenantScope(reqUser, query.organizationId);
  const filter = { ...buildOrganizationFilter(scopeOrgId) };

  if (reqUser.role === ROLES.USER) {
    filter.callerId = reqUser._id;
  } else if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const permitted = getLeaderGroupIds(reqUser);
    filter.$or = [
      { groupId: { $in: permitted } },
      { currentRecipientId: reqUser._id },
      { assignedRecipientIds: reqUser._id },
    ];
  } else if (query.groupId) {
    filter.groupId = query.groupId;
  }

  const { page, limit, skip } = parsePagination(query, { defaultLimit: 30, maxLimit: 100 });
  const [items, total] = await Promise.all([
    VideoCall.find(filter)
      .populate('callerId', 'username role')
      .populate('currentRecipientId', 'username role')
      .populate('groupId', 'name emergencyCallNumber')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    VideoCall.countDocuments(filter),
  ]);

  return {
    calls: items.map((c) => ({
      ...c,
      id: String(c._id),
      callerName: c.callerId?.username || 'User',
      recipientName: c.currentRecipientId?.username || '',
      groupName: c.groupId?.name || '',
    })),
    meta: buildPaginationMeta(total, page, limit),
  };
}

async function toggleOrganizationVideoCalling(payload = {}, reqUser) {
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Only Super Admin or People Leader can toggle organisation video calling');
  }
  if (typeof payload.enabled !== 'boolean') {
    throw ApiError.badRequest('enabled must be a boolean');
  }

  const enforixFilter = {
    name: { $not: /^enforix$/i },
    code: { $not: /^enforix$/i },
  };
  let targetFilter = { ...enforixFilter };
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (payload.allOrganizations) {
      throw ApiError.forbidden('People Leaders cannot toggle video calling across all organisations');
    }
    const targetOrgId = payload.organizationId || reqUser.organizationId;
    if (!targetOrgId || String(targetOrgId) !== String(reqUser.organizationId)) {
      throw ApiError.forbidden('Cross-organisation video calling toggle denied');
    }
    targetFilter._id = new mongoose.Types.ObjectId(String(reqUser.organizationId));
  } else if (!payload.allOrganizations) {
    if (!payload.organizationId || !mongoose.Types.ObjectId.isValid(payload.organizationId)) {
      throw ApiError.badRequest('Valid organizationId is required when allOrganizations is false');
    }
    targetFilter._id = new mongoose.Types.ObjectId(payload.organizationId);
  }

  const orgs = await Organization.find(targetFilter).select('_id name code status features').lean();
  if (!payload.allOrganizations && orgs.length === 0) {
    throw ApiError.notFound('Organization not found');
  }

  await Organization.updateMany(targetFilter, {
    $set: {
      'features.videoCalling.enabled': payload.enabled,
      updatedBy: reqUser._id,
    },
  });

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: payload.allOrganizations ? null : payload.organizationId,
    action: 'video_call.organization_toggle',
    targetResource: 'Organization',
    targetId: payload.allOrganizations ? null : payload.organizationId,
    outcome: 'success',
    metadata: {
      enabled: payload.enabled,
      allOrganizations: Boolean(payload.allOrganizations),
      affectedCount: orgs.length,
    },
  });

  return {
    enabled: payload.enabled,
    allOrganizations: Boolean(payload.allOrganizations),
    updatedCount: orgs.length,
  };
}

module.exports = {
  JOB_TYPE_RING_TIMEOUT,
  RING_TIMEOUT_MS,
  computeEffectiveVideoCallPermission,
  initiateSosVideoCallRouting,
  advanceCallForwarding,
  acceptVideoCall,
  rejectVideoCall,
  endVideoCall,
  refreshVideoCallToken,
  confirmSimFallback,
  getVideoCallConfig,
  toggleOrganizationVideoCalling,
  updateGroupVideoCallSettings,
  updateIndividualUserPermissions,
  updateMyVideoCallPreference,
  listVideoCallHistory,
};

