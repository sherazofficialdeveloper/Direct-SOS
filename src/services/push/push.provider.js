const { initializeApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const logger = require('../../config/logger');
const env = require('../../config/env');

const INVALID_TOKEN_ERROR_CODE = 'INVALID_TOKEN';

const FCM_INVALID_TOKEN_CODES = new Set([
  'messaging/invalid-registration-token',
  'messaging/registration-token-not-registered',
]);

function isPlaceholderValue(value) {
  if (!value) return true;
  return /YOUR_|CHANGE_ME|example|placeholder|not-used/i.test(value);
}

function hasRealFirebaseConfig() {
  return !!(
    env.firebase.projectId &&
    env.firebase.clientEmail &&
    env.firebase.privateKey &&
    !isPlaceholderValue(env.firebase.projectId) &&
    !isPlaceholderValue(env.firebase.clientEmail) &&
    !isPlaceholderValue(env.firebase.privateKey)
  );
}

function isConfigured() {
  return env.nodeEnv === 'test' || hasRealFirebaseConfig();
}

let fcmRuntimeStatus = hasRealFirebaseConfig() ? 'healthy' : 'unconfigured';

function getHealthStatus() {
  const configured = hasRealFirebaseConfig();
  if (!configured) {
    return {
      configured: false,
      status: 'unconfigured',
    };
  }
  return {
    configured: true,
    status: fcmRuntimeStatus,
  };
}

let firebaseApp = null;
function getApp() {
  if (!firebaseApp) {
    firebaseApp = initializeApp({
      credential: cert({
        projectId: env.firebase.projectId,
        clientEmail: env.firebase.clientEmail,
        privateKey: env.firebase.privateKey,
      }),
    });
  }
  return firebaseApp;
}

/** FCM's `data` payload requires every value to be a string. */
function stringifyDataPayload(data) {
  if (!data) return undefined;
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)]));
}

async function sendToToken({ token, title, body, data }) {
  if (env.nodeEnv === 'test') {
    return { status: 'sent', providerMessageId: 'local-dev-simulated' };
  }

  if (!hasRealFirebaseConfig()) {
    logger.warn(
      'FCM provider not configured (FIREBASE_PROJECT_ID/FIREBASE_CLIENT_EMAIL/FIREBASE_PRIVATE_KEY); device delivery remains unavailable until real project credentials are provided.',
      { token }
    );

    return {
      status: 'unsupported',
      error: 'Firebase provider is not configured',
    };
  }

  try {
    const channelId = 'directsos_sos';
    const sendPromise = getMessaging(getApp()).send({
      token,
      notification: { title, body },
      android: {
        priority: 'high',
        notification: {
          channelId,
          sound: 'default',
          defaultSound: true,
          defaultVibrateTimings: true,
          notificationCount: 1,
        },
      },
      apns: {
        payload: {
          aps: {
            sound: 'default',
          },
        },
      },
      data: stringifyDataPayload({ type: 'sos', ...(data || {}) }),
    });

    let timeoutHandle;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new Error('Push send timeout after 10 seconds')), 10000);
    });

    const messageId = await Promise.race([sendPromise, timeoutPromise]).finally(() => {
      clearTimeout(timeoutHandle);
    });
    fcmRuntimeStatus = 'healthy';
    return { status: 'sent', providerMessageId: messageId };
  } catch (err) {
    if (FCM_INVALID_TOKEN_CODES.has(err.code)) {
      fcmRuntimeStatus = 'healthy';
      const wrapped = new Error('Push token is no longer valid');
      wrapped.code = INVALID_TOKEN_ERROR_CODE;
      throw wrapped;
    }
    fcmRuntimeStatus = 'unavailable';
    throw err;
  }
}

module.exports = { sendToToken, isConfigured, getHealthStatus, INVALID_TOKEN_ERROR_CODE };
