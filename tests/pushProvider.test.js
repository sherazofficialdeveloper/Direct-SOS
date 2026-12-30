describe('FCM provider readiness', () => {
  const original = {
    nodeEnv: process.env.NODE_ENV,
    firebaseProjectId: process.env.FIREBASE_PROJECT_ID,
    firebaseClientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    firebasePrivateKey: process.env.FIREBASE_PRIVATE_KEY,
  };

  afterEach(() => {
    process.env.NODE_ENV = original.nodeEnv;
    process.env.FIREBASE_PROJECT_ID = original.firebaseProjectId;
    process.env.FIREBASE_CLIENT_EMAIL = original.firebaseClientEmail;
    process.env.FIREBASE_PRIVATE_KEY = original.firebasePrivateKey;
    jest.resetModules();
  });

  test('returns unsupported instead of pretending FCM delivery succeeded without real project credentials', async () => {
    process.env.NODE_ENV = 'production';
    process.env.MONGODB_URI = 'mongodb://placeholder-not-used-see-tests';
    process.env.JWT_SECRET = '12345678901234567890123456789012';
    process.env.CLIENT_ORIGIN = 'https://app.example.com';
    process.env.APP_UNIVERSAL_LINK_BASE_URL = 'https://app.example.com';
    process.env.WEB_PORTAL_URL = 'https://app.example.com';
    process.env.EMERGENCY_LINK_BASE_URL = 'https://app.example.com/e';
    process.env.STORAGE_PROVIDER = 'r2';
    process.env.R2_ACCOUNT_ID = 'test-account';
    process.env.R2_ACCESS_KEY_ID = 'test-access';
    process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
    process.env.R2_BUCKET_NAME = 'test-bucket';
    process.env.CREDENTIAL_ENCRYPTION_KEY = 'abcdefghijklmnopqrstuvwxzy0123456789AB';
    process.env.FIREBASE_PROJECT_ID = 'YOUR_FIREBASE_PROJECT_ID';
    process.env.FIREBASE_CLIENT_EMAIL = 'example@project.iam.gserviceaccount.com';
    process.env.FIREBASE_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nPLACEHOLDER\n-----END PRIVATE KEY-----\n';

    jest.resetModules();
    const provider = require('../src/services/push/push.provider');
    const logger = require('../src/config/logger');
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(provider.isConfigured()).toBe(false);
    const result = await provider.sendToToken({
      token: 'device-token-without-firebase',
      title: 'Emergency SOS',
      body: 'Collection alert',
      data: { sosId: 'abc123' },
    });

    expect(result.status).toBe('unsupported');
    expect(result.error).toMatch(/configured/i);
    expect(result.providerMessageId).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('device-token-without-firebase');
    warnSpy.mockRestore();
  });
});
