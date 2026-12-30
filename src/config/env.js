require('dotenv').config();
const logger = require('./logger');

function parsePositiveInteger(value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isValidHttpUrl(value, {allowLocalhost = false} = {}) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    if (!allowLocalhost && ['localhost', '127.0.0.1', '::1'].includes(url.hostname)) return false;
    return Boolean(url.hostname);
  } catch {
    return false;
  }
}

function validateEnvironment(environment = process.env) {
  const nodeEnv = environment.NODE_ENV || 'development';
  const problems = [];

  if (nodeEnv !== 'test') {
    if (!environment.MONGODB_URI) problems.push('MONGODB_URI is required');
    if (!environment.JWT_SECRET) problems.push('JWT_SECRET is required');
  }

  if (nodeEnv === 'production') {
    if (!/^mongodb(?:\+srv)?:\/\//i.test(environment.MONGODB_URI || '')) {
      problems.push('MONGODB_URI must be a valid mongodb:// or mongodb+srv:// URI');
    }
    if ((environment.JWT_SECRET || '').length < 32) {
      problems.push('JWT_SECRET must be at least 32 characters');
    }
    if (!environment.CLIENT_ORIGIN || environment.CLIENT_ORIGIN.trim() === '' || environment.CLIENT_ORIGIN.trim() === '*') {
      problems.push('CLIENT_ORIGIN must be explicitly configured and must not be "*"');
    } else {
      const origins = environment.CLIENT_ORIGIN.split(',').map(value => value.trim()).filter(Boolean);
      if (origins.includes('*') || origins.some(origin => !isValidHttpUrl(origin))) {
        problems.push('CLIENT_ORIGIN contains an invalid origin');
      }
    }

    const storageProvider = String(environment.STORAGE_PROVIDER || '').trim().toLowerCase();
    if (!['local', 'r2'].includes(storageProvider)) {
      problems.push('STORAGE_PROVIDER must be "local" or "r2"');
    } else if (storageProvider === 'r2') {
      ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'].forEach(key => {
        if (!environment[key]) problems.push(`${key} is required when STORAGE_PROVIDER=r2`);
      });
      if (environment.R2_PUBLIC_BASE_URL && !isValidHttpUrl(environment.R2_PUBLIC_BASE_URL)) {
        problems.push('R2_PUBLIC_BASE_URL must be a valid public HTTP(S) URL');
      }
    } else {
      if (!environment.STORAGE_LOCAL_PATH) problems.push('STORAGE_LOCAL_PATH is required when STORAGE_PROVIDER=local');
      if (!isValidHttpUrl(environment.STORAGE_BASE_URL)) {
        problems.push('STORAGE_BASE_URL must be a valid public HTTP(S) URL');
      }
    }

    if (!isValidHttpUrl(environment.APP_UNIVERSAL_LINK_BASE_URL)) {
      problems.push('APP_UNIVERSAL_LINK_BASE_URL is required and must be a valid public HTTP(S) URL');
    }
    if (!isValidHttpUrl(environment.WEB_PORTAL_URL)) {
      problems.push('WEB_PORTAL_URL is required and must be a valid public HTTP(S) URL');
    }
    if (!isValidHttpUrl(environment.EMERGENCY_LINK_BASE_URL)) {
      problems.push('EMERGENCY_LINK_BASE_URL is required and must be a valid public HTTP(S) URL');
    }
    if (environment.PLAY_STORE_URL && !isValidHttpUrl(environment.PLAY_STORE_URL)) {
      problems.push('PLAY_STORE_URL must be a valid HTTP(S) URL');
    }
    if (environment.APP_STORE_URL && !isValidHttpUrl(environment.APP_STORE_URL)) {
      problems.push('APP_STORE_URL must be a valid HTTP(S) URL');
    }
  }

  if (problems.length > 0) {
    const message = `Invalid environment configuration: ${problems.join('; ')}`;
    logger.error(message);
    throw new Error(message);
  }
  return true;
}

validateEnvironment(process.env);

const nodeEnv = process.env.NODE_ENV || 'development';
const storageProvider =
  String(process.env.STORAGE_PROVIDER || (nodeEnv === 'production' ? 'r2' : 'local')).trim().toLowerCase();
const clientOrigins =
  nodeEnv === 'test'
    ? ['*']
    : String(process.env.CLIENT_ORIGIN || '').split(',').map(value => value.trim()).filter(Boolean);
const appUniversalBaseUrl =
  process.env.APP_UNIVERSAL_LINK_BASE_URL ||
  process.env.WEB_PORTAL_URL ||
  (nodeEnv === 'production' ? '' : 'http://localhost:8000');
const emergencyLinkBaseUrl =
  process.env.EMERGENCY_LINK_BASE_URL ||
  (nodeEnv === 'production' ? '' : 'http://localhost:8000/e');

const env = {
  nodeEnv,
  port: parsePositiveInteger(process.env.PORT, nodeEnv === 'test' ? 5000 : 8000),
  appName: process.env.APP_NAME || 'Dot SOS Backend',
  clientOrigin: nodeEnv === 'test' ? '*' : (clientOrigins[0] || '*'),
  clientOrigins,

  mongoUri: process.env.MONGODB_URI,
  mongoDbName: process.env.MONGODB_DB_NAME || undefined,
  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

  bcryptSaltRounds: parsePositiveInteger(process.env.BCRYPT_SALT_ROUNDS, 10),

  sos: {
    liveLocationMaxDurationHours: parsePositiveInteger(process.env.LIVE_LOCATION_MAX_DURATION_HOURS, 3),
    liveLocationMaxDurationMinutes: parsePositiveInteger(process.env.LIVE_LOCATION_MAX_DURATION_MINUTES, 180),
    normalTrackingMaxDurationMinutes: 5,
  },

  scheduler: {
    pollIntervalMs: parsePositiveInteger(process.env.SCHEDULER_POLL_INTERVAL_MS, 5000),
  },

  media: {
    maxUploadSizeMb: parsePositiveInteger(process.env.MEDIA_MAX_UPLOAD_SIZE_MB, 15),
  },

  rateLimit: {
    windowMinutes: parsePositiveInteger(process.env.RATE_LIMIT_WINDOW_MINUTES, 15),
    maxRequests: parsePositiveInteger(process.env.RATE_LIMIT_MAX_REQUESTS, 100),
  },

  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY
      ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
      : undefined,
  },

  sms: {
    provider: process.env.SMS_PROVIDER || '',
    accountSid: process.env.TWILIO_ACCOUNT_SID || '',
    authToken: process.env.TWILIO_AUTH_TOKEN || '',
    fromNumber: process.env.TWILIO_FROM_NUMBER || '',
  },

  email: (() => {
    const host = process.env.EMAIL_HOST || process.env.SMTP_HOST || (
      /@gmail\.com$/i.test(process.env.EMAIL_USER || process.env.SMTP_USER || '') ? 'smtp.gmail.com' : undefined
    );
    const port = parsePositiveInteger(process.env.EMAIL_PORT || process.env.SMTP_PORT, 587);
    const user = process.env.EMAIL_USER || process.env.SMTP_USER;
    const password = process.env.EMAIL_PASSWORD || process.env.EMAIL_PASS || process.env.SMTP_PASSWORD || process.env.SMTP_PASS;
    const from = process.env.EMAIL_FROM || process.env.SMTP_FROM || user || undefined;
    const resendApiKey = process.env.RESEND_API_KEY;
    const requestedProvider = String(process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
    const smtpConfigured = Boolean(host && user && password);
    const resendConfigured = Boolean(resendApiKey && from);
    const provider = (requestedProvider === 'smtp' && !smtpConfigured && resendConfigured)
      ? 'resend'
      : (requestedProvider || (resendApiKey ? 'resend' : 'smtp'));
    return {
      provider,
      host,
      port,
      user,
      password,
      from,
      resendApiKey,
      resendBaseUrl: process.env.RESEND_BASE_URL || 'https://api.resend.com',
      resendWebhookSecret: process.env.RESEND_WEBHOOK_SECRET || undefined,
    };
  })(),

  storage: {
    provider: storageProvider,
    localPath: process.env.STORAGE_LOCAL_PATH || 'uploads',
    baseUrl:
      process.env.STORAGE_BASE_URL ||
      (nodeEnv === 'production' ? '' : 'http://localhost:8000/uploads'),
    r2: {
      accountId: process.env.R2_ACCOUNT_ID || undefined,
      accessKeyId: process.env.R2_ACCESS_KEY_ID || undefined,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || undefined,
      bucketName: process.env.R2_BUCKET_NAME || undefined,
      publicBaseUrl: process.env.R2_PUBLIC_BASE_URL || undefined,
    },
  },

  emergencyLink: {
    baseUrl: emergencyLinkBaseUrl,
  },

  appLinks: {
    universalBaseUrl: appUniversalBaseUrl,
    webPortalUrl: process.env.WEB_PORTAL_URL || appUniversalBaseUrl,
    playStoreUrl: process.env.PLAY_STORE_URL || undefined,
    appStoreUrl: process.env.APP_STORE_URL || undefined,
    androidPackage: 'com.directsos.app',
  },

  agora: {
    appId: process.env.AGORA_APP_ID || '',
    appCertificate: process.env.AGORA_APP_CERTIFICATE || '',
    tokenTtlSeconds: parsePositiveInteger(process.env.AGORA_TOKEN_TTL_SECONDS, 300),
  },
};

module.exports = env;
module.exports.validateEnvironment = validateEnvironment;
