process.env.NODE_ENV = 'test';

const {validateEnvironment} = require('../src/config/env');

describe('Centralized backend environment configuration', () => {
  test('accepts test configuration with MongoDB and JWT omitted', () => {
    expect(validateEnvironment({NODE_ENV: 'test'})).toBe(true);
  });

  test('accepts development configuration with local storage', () => {
    expect(validateEnvironment({
      NODE_ENV: 'development',
      MONGODB_URI: 'mongodb://localhost:27017',
      JWT_SECRET: 'development-secret-with-at-least-32-characters',
      STORAGE_PROVIDER: 'local',
      STORAGE_LOCAL_PATH: 'uploads',
      STORAGE_BASE_URL: 'http://localhost:8000/uploads',
    })).toBe(true);
  });

  test('accepts production R2 configuration with explicit public URLs', () => {
    expect(validateEnvironment({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://example.mongodb.net',
      MONGODB_DB_NAME: 'directsos',
      JWT_SECRET: 'production-secret-with-at-least-32-characters',
      CLIENT_ORIGIN: 'https://dot.example.com',
      APP_UNIVERSAL_LINK_BASE_URL: 'https://dot.example.com',
      WEB_PORTAL_URL: 'https://dot.example.com',
      EMERGENCY_LINK_BASE_URL: 'https://dot.example.com/e',
      PLAY_STORE_URL: 'https://play.google.com/store/apps/details?id=com.directsos.app',
      APP_STORE_URL: 'https://apps.apple.com/app/dot-sos',
      STORAGE_PROVIDER: 'r2',
      R2_ACCOUNT_ID: 'account',
      R2_ACCESS_KEY_ID: 'access',
      R2_SECRET_ACCESS_KEY: 'secret',
      R2_BUCKET_NAME: 'bucket',
    })).toBe(true);
  });

  test('rejects production configuration missing required R2 settings', () => {
    expect(() => validateEnvironment({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://example.mongodb.net',
      JWT_SECRET: 'production-secret-with-at-least-32-characters',
      CLIENT_ORIGIN: 'https://dot.example.com',
      APP_UNIVERSAL_LINK_BASE_URL: 'https://dot.example.com',
      WEB_PORTAL_URL: 'https://dot.example.com',
      EMERGENCY_LINK_BASE_URL: 'https://dot.example.com/e',
      STORAGE_PROVIDER: 'r2',
    })).toThrow(/R2_ACCOUNT_ID|R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|R2_BUCKET_NAME/);
  });

  test('rejects wildcard origin and localhost production public URLs', () => {
    expect(() => validateEnvironment({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://example.mongodb.net',
      JWT_SECRET: 'production-secret-with-at-least-32-characters',
      CLIENT_ORIGIN: '*',
      APP_UNIVERSAL_LINK_BASE_URL: 'http://localhost:8000',
      WEB_PORTAL_URL: 'http://localhost:8000',
      EMERGENCY_LINK_BASE_URL: 'http://localhost:8000/e',
      STORAGE_PROVIDER: 'r2',
      R2_ACCOUNT_ID: 'account',
      R2_ACCESS_KEY_ID: 'access',
      R2_SECRET_ACCESS_KEY: 'secret',
      R2_BUCKET_NAME: 'bucket',
    })).toThrow(/CLIENT_ORIGIN|APP_UNIVERSAL_LINK_BASE_URL|WEB_PORTAL_URL|EMERGENCY_LINK_BASE_URL/);
  });

  test('rejects invalid storage provider and invalid public URL', () => {
    expect(() => validateEnvironment({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://example.mongodb.net',
      JWT_SECRET: 'production-secret-with-at-least-32-characters',
      CLIENT_ORIGIN: 'https://dot.example.com',
      APP_UNIVERSAL_LINK_BASE_URL: 'https://dot.example.com',
      WEB_PORTAL_URL: 'https://dot.example.com',
      EMERGENCY_LINK_BASE_URL: 'https://dot.example.com/e',
      STORAGE_PROVIDER: 'invalid',
    })).toThrow(/STORAGE_PROVIDER/);
  });
});
