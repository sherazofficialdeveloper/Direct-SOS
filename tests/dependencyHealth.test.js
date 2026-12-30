process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_secret_key_for_jest_do_not_use_in_prod';
process.env.MONGODB_URI = 'mongodb://placeholder-not-used-see-dbHandler';

const request = require('supertest');
const dbHandler = require('./testUtils/dbHandler');
const app = require('../src/app');

describe('Dependency-aware health checks & MongoDB guard', () => {
  beforeAll(async () => {
    await dbHandler.connect();
  });

  afterAll(async () => {
    await dbHandler.closeDatabase();
  });

  test('MongoDB connected -> /api/health reports healthy/200 and never exposes secrets', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('healthy');
    expect(res.body.data.mongoConnected).toBe(true);
    expect(res.body.data.services.backend.status).toBe('healthy');
    expect(res.body.data.services.mongodb.status).toBe('healthy');

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('test_secret_key_for_jest_do_not_use_in_prod');
    expect(serialized).not.toContain('mongodb://');
    expect(serialized).not.toContain('BEGIN PRIVATE KEY');
  });

  test('MongoDB disconnects after startup -> /api/health returns 503 unhealthy and DB-dependent APIs return 503', async () => {
    await dbHandler.disconnect();

    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(503);
    expect(healthRes.body.success).toBe(false);
    expect(healthRes.body.data.status).toBe('unhealthy');
    expect(healthRes.body.data.services.mongodb.status).toBe('unavailable');

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ identifier: 'user1', password: 'Password123!' });
    expect(loginRes.status).toBe(503);

    await dbHandler.reconnect();
  });
});

describe('Optional dependency degradation & recovery (R2, FCM, Resend)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.resetModules();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb://placeholder-not-used-see-dbHandler',
      JWT_SECRET: '12345678901234567890123456789012',
      CLIENT_ORIGIN: 'https://app.directsos.test',
      CREDENTIAL_ENCRYPTION_KEY: 'abcdefghijklmnopqrstuvwxzy0123456789AB',
      APP_UNIVERSAL_LINK_BASE_URL: 'https://app.directsos.test',
      WEB_PORTAL_URL: 'https://app.directsos.test',
      EMERGENCY_LINK_BASE_URL: 'https://app.directsos.test/e',
      STORAGE_BASE_URL: 'https://app.directsos.test/uploads',
    };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  test('R2 unavailable -> backend stays running, upload fails with 503 (never falls back to local), and recovers on success', async () => {
    process.env.STORAGE_PROVIDER = 'r2';
    process.env.R2_ACCOUNT_ID = 'acct-1';
    process.env.R2_ACCESS_KEY_ID = 'key-1';
    process.env.R2_SECRET_ACCESS_KEY = 'secret-r2-value';
    process.env.R2_BUCKET_NAME = 'bucket-1';

    const mockSend = jest
      .fn()
      .mockRejectedValueOnce(new Error('R2 network timeout'))
      .mockRejectedValueOnce(new Error('R2 network timeout'))
      .mockResolvedValueOnce({});

    jest.doMock('@aws-sdk/client-s3', () => ({
      S3Client: jest.fn(() => ({ send: mockSend })),
      PutObjectCommand: jest.fn((args) => args),
      GetObjectCommand: jest.fn((args) => args),
    }));

    const storage = require('../src/services/storage/storage.provider');
    expect(storage.getHealthStatus().status).toBe('healthy');

    await expect(
      storage.store({ buffer: Buffer.from('x'), folder: 'sos/1', originalFilename: 'a.jpg' })
    ).rejects.toMatchObject({ statusCode: 503 });

    expect(storage.getHealthStatus().status).toBe('unavailable');

    const ref = await storage.store({ buffer: Buffer.from('x'), folder: 'sos/1', originalFilename: 'a.jpg' });
    expect(ref).toMatch(/^sos\/1\/.+\.jpg$/);
    expect(storage.getHealthStatus().status).toBe('healthy');
  });

  test('FCM unavailable -> failure updates health to degraded/unavailable and recovers on success', async () => {
    process.env.FIREBASE_PROJECT_ID = 'direct-sos';
    process.env.FIREBASE_CLIENT_EMAIL = 'firebase@direct-sos.iam.gserviceaccount.com';
    process.env.FIREBASE_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\\nMOCK\\n-----END PRIVATE KEY-----\\n';

    const mockMessagingSend = jest
      .fn()
      .mockRejectedValueOnce(new Error('FCM unavailable'))
      .mockResolvedValueOnce('msg-id-1');

    jest.doMock('firebase-admin/app', () => ({
      initializeApp: jest.fn(() => ({ name: '[DEFAULT]' })),
      cert: jest.fn((c) => c),
    }));
    jest.doMock('firebase-admin/messaging', () => ({
      getMessaging: jest.fn(() => ({ send: mockMessagingSend })),
    }));

    const push = require('../src/services/push/push.provider');
    expect(push.getHealthStatus().status).toBe('healthy');

    await expect(
      push.sendToToken({ token: 'tok-1', title: 'SOS', body: 'Alert', data: { sosId: '1' } })
    ).rejects.toThrow('FCM unavailable');
    expect(push.getHealthStatus().status).toBe('unavailable');

    const res = await push.sendToToken({ token: 'tok-1', title: 'SOS', body: 'Alert', data: { sosId: '1' } });
    expect(res.status).toBe('sent');
    expect(push.getHealthStatus().status).toBe('healthy');
  });

  test('Resend unavailable -> failure updates health to unavailable and recovers on success', async () => {
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 're_test_secret_key';
    process.env.EMAIL_FROM = 'alerts@directsos.test';

    const originalFetch = global.fetch;
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ message: 'Resend outage' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 'email-1' }) });

    try {
      const email = require('../src/services/email/email.provider');
      expect(email.getHealthStatus().status).toBe('healthy');

      await expect(
        email.send({ to: 'leader@directsos.test', subject: 'SOS', body: 'Help' })
      ).rejects.toThrow('Resend outage');
      expect(email.getHealthStatus().status).toBe('unavailable');

      const sent = await email.send({ to: 'leader@directsos.test', subject: 'SOS', body: 'Help' });
      expect(sent.status).toBe('sent');
      expect(email.getHealthStatus().status).toBe('healthy');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('Server startup & graceful shutdown', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  test('HTTP server binds immediately and exits non-zero if MongoDB initialization fails', async () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined);
    const closeSpy = jest.fn((cb) => { if (cb) cb(); });
    const listenSpy = jest.fn((port, host, cb) => {
      if (cb) cb();
      return { close: closeSpy, on: jest.fn() };
    });

    jest.doMock('../src/config/db', () => ({
      connectDB: jest.fn().mockRejectedValue(new Error('MongoDB unreachable')),
      disconnectDB: jest.fn(),
      getDatabaseHealth: jest.fn(() => ({ status: 'unavailable', connected: false })),
    }));
    jest.doMock('../src/app', () => ({ listen: listenSpy }));
    jest.doMock('../src/modules/scheduler/scheduler.service', () => ({ start: jest.fn(), stop: jest.fn() }));

    const { start, isServerReady } = require('../src/server');
    await start();
    expect(listenSpy).toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalled();
    expect(isServerReady()).toBe(false);
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockRestore();
  });

  test('MongoDB connected -> backend starts and graceful shutdown closes server, scheduler, and DB', async () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined);
    const closeSpy = jest.fn((cb) => cb());
    const listenSpy = jest.fn((port, host, cb) => {
      if (cb) cb();
      return { close: closeSpy, on: jest.fn() };
    });
    const connectDB = jest.fn().mockResolvedValue(undefined);
    const disconnectDB = jest.fn().mockResolvedValue(undefined);
    const schedulerStart = jest.fn();
    const schedulerStop = jest.fn();

    jest.doMock('../src/config/db', () => ({
      connectDB,
      disconnectDB,
      getDatabaseHealth: jest.fn(() => ({ status: 'healthy', connected: true })),
    }));
    jest.doMock('../src/app', () => ({ listen: listenSpy }));
    jest.doMock('../src/modules/scheduler/scheduler.service', () => ({
      start: schedulerStart,
      stop: schedulerStop,
    }));

    const { start, shutdown } = require('../src/server');
    await start();
    expect(connectDB).toHaveBeenCalledTimes(1);
    expect(schedulerStart).toHaveBeenCalledTimes(1);
    expect(listenSpy).toHaveBeenCalledTimes(1);

    await shutdown('SIGTERM')();
    expect(schedulerStop).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(disconnectDB).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    exitSpy.mockRestore();
  });
});

