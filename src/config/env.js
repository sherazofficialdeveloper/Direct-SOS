require('dotenv').config();
const logger = require('./logger');

/**
 * Centralized, validated access to environment variables.
 * Nothing else in the codebase should call process.env directly —
 * this keeps configuration in one place and fails fast on boot
 * if something critical is missing.
 */
const required = ['MONGODB_URI', 'JWT_SECRET'];

const missing = required.filter((key) => !process.env[key]);

if (missing.length > 0 && process.env.NODE_ENV !== 'test') {
  // Fail fast rather than limping along without critical config.
  const message = `Missing required environment variables: ${missing.join(', ')}`;
  console.error(message);
  logger.error(message);
  process.exit(1);
}
if (process.env.NODE_ENV === 'production') {
  const problems = [];
  if (!process.env.CLIENT_ORIGIN || process.env.CLIENT_ORIGIN === '*') {
    problems.push('CLIENT_ORIGIN must be a specific origin, not "*"');
  }
  if (!process.env.CREDENTIAL_ENCRYPTION_KEY && !process.env.JWT_SECRET) {
    problems.push('CREDENTIAL_ENCRYPTION_KEY or JWT_SECRET is required');
  }
  if ((process.env.JWT_SECRET || '').length < 32) {
    problems.push('JWT_SECRET must be at least 32 characters');
  }
  if (problems.length > 0) {
    const message = `Invalid production configuration:\n- ${problems.join('\n- ')}`;
    console.error(message);
    logger.error(message);
    process.exit(1);
  }
}
const storageProvider = (() => {
  if (process.env.STORAGE_PROVIDER === 'r2') {
    return 'r2';
  }
  if (process.env.NODE_ENV === 'production') {
    return process.env.STORAGE_PROVIDER || 'r2';
  }
  return process.env.STORAGE_PROVIDER || 'local';
})();

const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT, 10) || 5000,
  appName: process.env.APP_NAME || 'CoGG SOS Backend',
  clientOrigin: process.env.NODE_ENV === 'test' ? '*' : (process.env.CLIENT_ORIGIN || '*'),

  mongoUri: process.env.MONGODB_URI,
  mongoDbName: process.env.MONGODB_DB_NAME || (process.env.NODE_ENV === 'test' ? undefined : 'coggsafe'),

  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

  credentialEncryptionKey: process.env.CREDENTIAL_ENCRYPTION_KEY || process.env.JWT_SECRET,

  bcryptSaltRounds: parseInt(process.env.BCRYPT_SALT_ROUNDS, 10) || 10,

  sos: {
    liveLocationMaxDurationHours: parseInt(process.env.LIVE_LOCATION_MAX_DURATION_HOURS, 10) || 3,
    liveLocationMaxDurationMinutes: Math.max(1, parseInt(process.env.LIVE_LOCATION_MAX_DURATION_MINUTES, 10) || 180),
    normalTrackingMaxDurationMinutes: 5,
  },

  // How often the durable scheduler polls for due jobs (SOS activation,
  // live-location expiry). See src/modules/scheduler.
  scheduler: {
    pollIntervalMs: parseInt(process.env.SCHEDULER_POLL_INTERVAL_MS, 10) || 5000,
  },

  media: {
    maxUploadSizeMb: parseInt(process.env.MEDIA_MAX_UPLOAD_SIZE_MB, 10) || 15,
  },

  rateLimit: {
    windowMinutes: parseInt(process.env.RATE_LIMIT_WINDOW_MINUTES, 10) || 15,
    maxRequests: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS, 10) || 100,
  },

  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY
      ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
      : undefined,
  },

  email: (() => {
    const host = process.env.EMAIL_HOST || process.env.SMTP_HOST || (
      /@gmail\.com$/i.test(process.env.EMAIL_USER || process.env.SMTP_USER || '') ? 'smtp.gmail.com' : undefined
    );
    const port = parseInt(process.env.EMAIL_PORT || process.env.SMTP_PORT, 10) || 587;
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
    baseUrl: process.env.STORAGE_BASE_URL || 'http://localhost:5000/uploads',

    // R2 configuration (optional - only used if provider === 'r2')
    r2: {
      accountId: process.env.R2_ACCOUNT_ID || undefined,
      accessKeyId: process.env.R2_ACCESS_KEY_ID || undefined,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || undefined,
      bucketName: process.env.R2_BUCKET_NAME || undefined,
      publicBaseUrl: process.env.R2_PUBLIC_BASE_URL || undefined,
    },
  },

  emergencyLink: {
    baseUrl: process.env.EMERGENCY_LINK_BASE_URL || 'http://localhost:5000/e',
  },

  appLinks: {
    universalBaseUrl: process.env.APP_UNIVERSAL_LINK_BASE_URL || 'https://snowy-mediumslateblue-tiger-34.hostingersite.com',
    webPortalUrl: process.env.WEB_PORTAL_URL || 'https://snowy-mediumslateblue-tiger-34.hostingersite.com',
    playStoreUrl: process.env.PLAY_STORE_URL || 'https://play.google.com/store/apps/details?id=com.directsos.app',
    appStoreUrl: process.env.APP_STORE_URL || 'https://apps.apple.com/app/direct-sos',
    androidPackage: 'com.directsos.app',
  },

  agora: {
    appId: process.env.AGORA_APP_ID || '',
    appCertificate: process.env.AGORA_APP_CERTIFICATE || '',
    tokenTtlSeconds: Math.min(900, Math.max(60, parseInt(process.env.AGORA_TOKEN_TTL_SECONDS, 10) || 300)),
  },
};

module.exports = env;
