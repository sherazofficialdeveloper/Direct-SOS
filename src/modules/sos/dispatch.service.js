const mongoose = require('mongoose');
const logger = require('../../config/logger');
const User = require('../users/user.model');
const Collection = require('../collections/collection.model');
const notificationService = require('../notifications/notification.service');
const pushTokenService = require('../notifications/pushToken.service');
const pushProvider = require('../../services/push/push.provider');
const emailProvider = require('../../services/email/email.provider');
const smsProvider = require('../../services/sms/sms.provider');
const Sos = require('./sos.model');
const { retryWithBackoff } = require('../../utils/retryWithBackoff');
const { setComponentStatus } = require('./component.util');
const { COMPONENT_STATUS, COMPONENT_NAMES, SOS_TYPES } = require('../../constants/sosConstants');
const { buildEmergencyLink } = require('./emergencyLink.service');

/**
 * Renders a safe, human-readable error message for storage — never a
 * stack trace or internal detail (per spec section 25/Phase 4 section 7).
 * Full technical detail still goes to the logger.
 */
function safeErrorMessage(err, fallback) {
  return (err && err.message) || fallback;
}

/**
 * Sends one recipient's push across ALL of their registered devices
 * (see pushToken.service — "multiple devices where appropriate"). A
 * token FCM reports as no longer valid is cleaned up immediately
 * (pushToken.service.removeTokenByValue) rather than left to accumulate
 * — this is the exact seam that lets a real FCM connection do token
 * cleanup without any change to this orchestration logic. Returns true
 * if at least one device received it.
 */
async function sendPushToRecipient(recipient, { title, body, data }) {
  const tokens = await pushTokenService.getTokensForUser(recipient._id);
  if (tokens.length === 0) return { sent: false, hadTokens: false };

  let anySucceeded = false;
  await Promise.all(
    tokens.map(async (deviceToken) => {
      try {
        const { result } = await retryWithBackoff(
          () => pushProvider.sendToToken({ token: deviceToken.token, title, body, data }),
          {
            maxRetries: 2,
            baseDelayMs: 100,
            maxDelayMs: 1000,
            isRetryable: (err) => err?.code !== pushProvider.INVALID_TOKEN_ERROR_CODE,
          }
        );
        if (result?.status === 'sent') anySucceeded = true;
      } catch (err) {
        if (err.code === pushProvider.INVALID_TOKEN_ERROR_CODE) {
          await pushTokenService.removeTokenByValue(deviceToken.token);
        }
        logger.warn('Push delivery to one device failed', {
          recipientId: String(recipient._id),
          error: err.message,
        });
      }
    })
  );
  return { sent: anySucceeded, hadTokens: true };
}

/**
 * One dispatch attempt per component, each fully isolated: a thrown
 * error in any one of these NEVER prevents the others from running, and
 * never touches the overall SOS status (SOS_STATUS only ever reflects
 * PENDING/ACTIVE/CANCELLED/DEACTIVATED, never a dispatch outcome).
 */

async function dispatchNotification(sos, user, collection) {
  await setComponentStatus(sos._id, COMPONENT_NAMES.PUSH, COMPONENT_STATUS.PROCESSING);
  logger.info('PUSH_NOTIFICATION_STARTED', { sosId: String(sos._id) });
  try {
    const created = await notificationService.createForSos(sos, { user, collection });
    if (created.length === 0) {
      await setComponentStatus(sos._id, COMPONENT_NAMES.PUSH, COMPONENT_STATUS.SKIPPED, {
        error: 'No recipients to notify',
      });
      return;
    }

    const isAssistant = sos.incidentType === SOS_TYPES.ASSISTANT;
    const title = isAssistant ? `Assistance (Non-emergency) — ${user.username}` : `SOS Alert — ${user.username}`;
    const body = `Collection: ${collection.name}`;
    const data = { sosId: sos._id.toString(), incidentType: sos.incidentType || SOS_TYPES.PRIMARY };

    const Notification = require('../notifications/notification.model');
    const results = await Promise.all(
      created.map(async ({ notification, recipient }) => {
        const outcome = await sendPushToRecipient(recipient, { title, body, data });
        const nextStatus = outcome.sent ? 'sent' : (outcome.hadTokens ? 'failed' : 'pending');
        await Notification.updateOne(
          { _id: notification._id, deliveryStatus: 'pending' },
          { $set: { deliveryStatus: nextStatus } }
        ).catch(() => {});
        return outcome.sent;
      })
    );
    const anyDeviceSucceeded = results.some(Boolean);

    if (anyDeviceSucceeded) {
      await setComponentStatus(sos._id, COMPONENT_NAMES.PUSH, COMPONENT_STATUS.SUCCESS);
      logger.info('PUSH_NOTIFICATION_SUCCESS', { sosId: String(sos._id), recipientCount: created.length });
    } else {
      // Notification rows exist regardless (the in-app notification tab
      // still works), but no device received the push notification.
      await setComponentStatus(sos._id, COMPONENT_NAMES.PUSH, COMPONENT_STATUS.FAILED, {
        error: 'No recipient device received the push notification',
      });
    }
  } catch (err) {
    logger.error('Push/notification dispatch failed', { sosId: sos._id.toString(), error: err.message });
    await setComponentStatus(sos._id, COMPONENT_NAMES.PUSH, COMPONENT_STATUS.FAILED, {
      error: safeErrorMessage(err, 'Notification delivery failed'),
    });
  }
}

async function dispatchSms(sos, recipients, renderedMessage) {
  await setComponentStatus(sos._id, COMPONENT_NAMES.SMS, COMPONENT_STATUS.PROCESSING);
  if (!smsProvider.isConfigured()) {
    await setComponentStatus(sos._id, COMPONENT_NAMES.SMS, COMPONENT_STATUS.UNSUPPORTED, {
      error: 'SMS provider credentials are not configured',
    });
    return;
  }
  const phoneNumbers = Array.from(new Set(
    (recipients || []).map(recipient => String(recipient.mobileNumber || '').trim()).filter(Boolean),
  ));
  if (phoneNumbers.length === 0) {
    await setComponentStatus(sos._id, COMPONENT_NAMES.SMS, COMPONENT_STATUS.SKIPPED, {
      error: 'No authorized SMS recipients',
    });
    return;
  }
  try {
    const results = await Promise.allSettled(phoneNumbers.map(phoneNumber =>
      retryWithBackoff(
        () => smsProvider.sendSms({to: phoneNumber, body: renderedMessage}),
        {maxRetries: 2, baseDelayMs: 200, maxDelayMs: 2000, isRetryable: () => true},
      ).then(result => ({phoneNumber, result: result.result || result})),
    ));
    const sentCount = results.filter(item =>
      item.status === 'fulfilled'
      && item.value?.result?.status === 'sent',
    ).length;
    if (sentCount === phoneNumbers.length) {
      await setComponentStatus(sos._id, COMPONENT_NAMES.SMS, COMPONENT_STATUS.SUCCESS, {
        sentCount,
        recipientCount: phoneNumbers.length,
      });
    } else if (sentCount > 0) {
      await setComponentStatus(sos._id, COMPONENT_NAMES.SMS, COMPONENT_STATUS.UNKNOWN, {
        sentCount,
        recipientCount: phoneNumbers.length,
        error: 'Some SMS recipients were not accepted',
      });
    } else {
      await setComponentStatus(sos._id, COMPONENT_NAMES.SMS, COMPONENT_STATUS.FAILED, {
        recipientCount: phoneNumbers.length,
        error: 'No SMS provider delivery was accepted',
      });
    }
  } catch (error) {
    await setComponentStatus(sos._id, COMPONENT_NAMES.SMS, COMPONENT_STATUS.FAILED, {
      error: 'SMS dispatch failed',
    });
  }
}

async function dispatchEmail(sos, recipients, subject, renderedMessage) {
  await setComponentStatus(sos._id, COMPONENT_NAMES.EMAIL, COMPONENT_STATUS.PROCESSING);
  try {
    // Email is optional — recipients without a configured email are
    // simply excluded, never treated as an error (per spec section 23 / Phase 4 section 16).
    const emailable = recipients.filter((r) => emailProvider.isValidRecipientEmail(r.email));
    if (emailable.length === 0) {
      await setComponentStatus(sos._id, COMPONENT_NAMES.EMAIL, COMPONENT_STATUS.SKIPPED, {
        error: 'No recipient has a valid email configured',
      });
      return;
    }
    const sendWithRetry = async (recipient) => {
      const { result } = await retryWithBackoff(
        () => emailProvider.send({ to: recipient.email, subject, body: renderedMessage }),
        {
          maxRetries: 2,
          baseDelayMs: 150,
          maxDelayMs: 1500,
          isRetryable: (err) => err?.code !== 'EMAIL_INVALID_RECIPIENT',
        }
      );
      return result;
    };

    const results = await Promise.allSettled(emailable.map(sendWithRetry));
    const providerStatuses = results
      .filter((r) => r.status === 'fulfilled')
      .map((r) => String(r.value?.status || '').toLowerCase());
    const anySucceeded = providerStatuses.includes('sent');
    const allUnsupported = results.length > 0
      && providerStatuses.length === results.length
      && providerStatuses.every((status) => status === 'unsupported');
    const hasUnknownOutcome = results.some((r) =>
      (r.status === 'rejected' && r.reason?.code === 'EMAIL_DELIVERY_UNKNOWN')
      || (r.status === 'fulfilled' && ['pending', 'processing', 'unknown'].includes(String(r.value?.status || '').toLowerCase()))
    );
    if (anySucceeded) {
      await setComponentStatus(sos._id, COMPONENT_NAMES.EMAIL, COMPONENT_STATUS.SUCCESS);
    } else if (allUnsupported) {
      await setComponentStatus(sos._id, COMPONENT_NAMES.EMAIL, COMPONENT_STATUS.UNSUPPORTED, {
        error: 'Email provider is not configured',
      });
    } else if (hasUnknownOutcome) {
      // A timeout or provider-side pending response means the SMTP server may
      // still deliver the message. Never present that as a permanent failure,
      // but do not leave the component in pending forever either.
      await setComponentStatus(sos._id, COMPONENT_NAMES.EMAIL, COMPONENT_STATUS.UNKNOWN, {
        error: 'Email delivery could not be confirmed',
      });
    } else {
      const firstFailure = results.find((r) => r.status === 'rejected');
      throw (firstFailure && firstFailure.reason) || new Error('All email deliveries failed');
    }
  } catch (err) {
    logger.error('Email dispatch failed', { sosId: sos._id.toString(), error: err.message });
    await setComponentStatus(sos._id, COMPONENT_NAMES.EMAIL, COMPONENT_STATUS.FAILED, {
      error: safeErrorMessage(err, 'Email delivery failed'),
    });
  }
}

/**
 * Entry point, called exactly once per SOS — only by the atomic
 * PENDING -> ACTIVE transition in sos.service (see scheduleActivation).
 * Never called for a cancelled SOS, and never re-entrant for the same
 * SOS, so there is no risk of duplicate dispatch.
 */
/**
 * Marks all four dispatch components FAILED with the same safe message.
 * Used only when the shared setup below (fetching user/collection/
 * recipients) itself fails — see dispatchSos for why this matters.
 */
async function markAllDispatchComponentsFailed(sos, error) {
  await Promise.all(
    [
      COMPONENT_NAMES.PUSH,
      COMPONENT_NAMES.SMS,
      COMPONENT_NAMES.PROFILE_SMS,
      COMPONENT_NAMES.LOCATION_SMS,
      COMPONENT_NAMES.TRACKING_SMS,
      COMPONENT_NAMES.EMAIL,
      COMPONENT_NAMES.CALL,
    ].map((name) =>
      setComponentStatus(sos._id, name, COMPONENT_STATUS.FAILED, { error })
    )
  );
}

/**
 * Entry point, called exactly once per SOS — only by the atomic
 * PENDING -> ACTIVE transition in sos.service (see scheduleActivation).
 * Never called for a cancelled SOS, and never re-entrant for the same
 * SOS, so there is no risk of duplicate dispatch.
 */
async function dispatchSos(sos) {
  // This setup step (unlike each individual channel below) is NOT
  // retried by the scheduler even though a thrown error here would
  // propagate up to it: by the time any retry fires, this SOS is
  // already ACTIVE, so the scheduler's activation handler has nothing
  // left to atomically claim and silently skips re-running dispatch.
  // A transient failure here (e.g. a momentary DB hiccup) must
  // therefore never be allowed to leave every component silently stuck
  // at "pending" forever — it's recorded as an explicit FAILED status
  // on all four components instead, consistent with the same
  // never-silently-swallow-errors guarantee every individual channel
  // below already provides.
  let user;
  let collection;
  let recipients;
  try {
    [user, collection] = await Promise.all([User.findById(sos.userId), Collection.findById(sos.collectionId)]);
    if (!user || !collection) {
      throw new Error('SOS user or collection no longer exists');
    }
    recipients = await notificationService.getRecipientsForSos(sos);
  } catch (err) {
    logger.error('Dispatch setup failed — could not resolve user/collection/recipients', {
      sosId: sos._id.toString(),
      error: err.message,
    });
    await markAllDispatchComponentsFailed(sos, safeErrorMessage(err, 'Dispatch could not be started'));
    return;
  }

  const link = buildEmergencyLink(sos.emergencyToken);
  const timestamp = sos.createdAt ? new Date(sos.createdAt).toLocaleString() : new Date().toLocaleString();
  // Best-effort one-line location hint in the email body itself — the
  // emergency page (via `link`) remains the authoritative, always-current
  // source (live location, photos, audio), so this is deliberately just a
  // quick reference and never the only place location is shown.
  const hasInitialLocation = Number.isFinite(Number(sos.location?.latitude))
    && Number.isFinite(Number(sos.location?.longitude))
    && !(Number(sos.location.latitude) === 0 && Number(sos.location.longitude) === 0);
  const locationLine = hasInitialLocation
    ? ` Last known location: https://maps.google.com/?q=${sos.location.latitude},${sos.location.longitude}.`
    : '';
  const renderedMessage = `${sos.emergencyMessage} (${timestamp}).${locationLine} Full details, live location, and media: ${link}`;

  // Every dispatch action runs independently — one failing never blocks
  // or delays the others.
  const dispatchTasks = [
    dispatchNotification(sos, user, collection),
    dispatchEmail(sos, recipients, `SOS Alert — ${user.username}`, renderedMessage),
    setComponentStatus(sos._id, COMPONENT_NAMES.SMS, COMPONENT_STATUS.PENDING, {
      error: 'Awaiting authenticated-device SMS dispatch.',
    }),
    setComponentStatus(sos._id, COMPONENT_NAMES.PROFILE_SMS, COMPONENT_STATUS.PENDING, {
      error: null,
    }),
    setComponentStatus(sos._id, COMPONENT_NAMES.LOCATION_SMS, COMPONENT_STATUS.PENDING, {
      error: null,
    }),
    setComponentStatus(sos._id, COMPONENT_NAMES.TRACKING_SMS, COMPONENT_STATUS.PENDING, {
      error: null,
    }),
  ];

  // Assistant SOS tracks SMS / voice / outbound call provider status honestly:
  // when provider credentials are absent, record UNSUPPORTED rather than simulating delivery.
  if (sos.incidentType === SOS_TYPES.ASSISTANT) {
    dispatchTasks.push(
      setComponentStatus(sos._id, COMPONENT_NAMES.CALL, COMPONENT_STATUS.UNSUPPORTED, {
        error: 'Voice/outbound calling provider credentials are not configured',
      })
    );
  }

  await Promise.allSettled(dispatchTasks);

  const dispatchedAt = new Date();
  const createdMs = sos.createdAt ? new Date(sos.createdAt).getTime() : dispatchedAt.getTime();
  const dispatchLatencyMs = Math.max(0, dispatchedAt.getTime() - createdMs);
  if (!mongoose.isValidObjectId(sos._id) || mongoose.connection.readyState !== 1) {
    return;
  }
  const refreshed = await Sos.findById(sos._id).select('components').lean();
  const pushStatus = refreshed?.components?.push?.status;
  const emailStatus = refreshed?.components?.email?.status;
  const anyAccepted = [pushStatus, emailStatus].includes(COMPONENT_STATUS.SUCCESS);
  const anyPending = [pushStatus, emailStatus].includes(COMPONENT_STATUS.UNKNOWN);
  const deliveryState = anyAccepted
    ? 'provider_accepted'
    : anyPending
      ? 'pending_retry'
      : 'failed';

  await Sos.updateOne(
    { _id: sos._id },
    {
      $set: {
        'dispatchMetrics.requestAcceptedAt': sos.createdAt || dispatchedAt,
        'dispatchMetrics.dispatchedAt': dispatchedAt,
        'dispatchMetrics.dispatchLatencyMs': dispatchLatencyMs,
        'dispatchMetrics.deliveryState': deliveryState,
        'dispatchMetrics.attempts': [
          {
            channel: 'push',
            state: pushStatus === COMPONENT_STATUS.SUCCESS ? 'provider_accepted' : (pushStatus || 'failed'),
            attemptCount: 1,
            latencyMs: dispatchLatencyMs,
            lastAttemptAt: dispatchedAt,
            error: refreshed?.components?.push?.error || null,
          },
          {
            channel: 'email',
            state: emailStatus === COMPONENT_STATUS.SUCCESS ? 'provider_accepted' : (emailStatus || 'skipped'),
            attemptCount: 1,
            latencyMs: dispatchLatencyMs,
            lastAttemptAt: dispatchedAt,
            error: refreshed?.components?.email?.error || null,
          },
        ],
      },
    }
  );
}

module.exports = { dispatchSos };
