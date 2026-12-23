const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const env = require('../../config/env');
const ApiError = require('../../utils/ApiError');

let S3Client;
try {
  // Only load S3Client if R2 is configured
  if (env.storage.provider === 'r2' && env.storage.r2.accountId) {
    const { S3Client: AwsS3Client } = require('@aws-sdk/client-s3');
    S3Client = AwsS3Client;
  }
} catch (err) {
  // AWS SDK not available — R2 will fail with a clear error
}

function isR2Configured() {
  const config = env.storage.r2 || {};
  return Boolean(
    S3Client
    && config.accountId
    && config.accessKeyId
    && config.secretAccessKey
    && config.bucketName
  );
}

let r2RuntimeStatus = env.storage.provider === 'r2'
  ? (isR2Configured() ? 'healthy' : 'unavailable')
  : 'unconfigured';

function getHealthStatus() {
  if (env.storage.provider !== 'r2') {
    return {
      provider: env.storage.provider,
      configured: env.storage.provider === 'local',
      status: env.storage.provider === 'local' ? 'healthy' : 'unavailable',
    };
  }
  const configured = isR2Configured();
  return {
    provider: 'r2',
    configured,
    status: configured ? r2RuntimeStatus : 'unavailable',
  };
}

function sanitizeExtension(filename) {
  const ext = path.extname(filename || '').toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : '';
}

function buildStorageRef(folder, originalFilename) {
  const random = crypto.randomBytes(16).toString('hex');
  const ext = sanitizeExtension(originalFilename);
  return `${folder}/${Date.now()}-${random}${ext}`;
}

function resolveContainedPath(storageRef) {
  const baseDir = path.resolve(process.cwd(), env.storage.localPath);
  const resolved = path.resolve(baseDir, String(storageRef || ''));
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
    throw ApiError.badRequest('Invalid storage reference');
  }
  return resolved;
}

async function storeLocal({ buffer, folder, originalFilename }) {
  const storageRef = buildStorageRef(folder, originalFilename);
  const absolutePath = resolveContainedPath(storageRef);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, buffer);
  return storageRef;
}

async function storeR2({ buffer, folder, originalFilename, contentType }) {
  if (!S3Client) {
    r2RuntimeStatus = 'unavailable';
    throw ApiError.serviceUnavailable(
      'Media storage (R2) is currently unavailable: AWS SDK is not installed.'
    );
  }

  const config = env.storage.r2;
  if (!config.accountId || !config.accessKeyId || !config.secretAccessKey || !config.bucketName) {
    r2RuntimeStatus = 'unavailable';
    throw ApiError.serviceUnavailable(
      'Media storage (R2) is not configured.'
    );
  }

  const storageRef = buildStorageRef(folder, originalFilename);
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  const endpoint = `https://${config.accountId}.r2.cloudflarestorage.com`;
  const client = new S3Client({
    region: 'auto',
    endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });

  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucketName,
          Key: storageRef,
          Body: buffer,
          ContentType: contentType || 'application/octet-stream',
        })
      );
      r2RuntimeStatus = 'healthy';
      return storageRef;
    } catch (err) {
      lastError = err;
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
  }

  r2RuntimeStatus = 'unavailable';
  throw ApiError.serviceUnavailable(`Media storage (R2) upload failed: ${lastError?.message || 'unavailable'}`);
}

async function store({ buffer, folder, originalFilename, contentType }) {
  if (env.storage.provider === 'local') {
    return storeLocal({ buffer, folder, originalFilename });
  }
  if (env.storage.provider === 'r2') {
    return storeR2({ buffer, folder, originalFilename, contentType });
  }
  throw ApiError.internal(
    `Storage provider "${env.storage.provider}" is not implemented yet — set STORAGE_PROVIDER=local or r2, or implement this provider in storage.provider.js`
  );
}

function resolveUrl(storageRef) {
  if (!storageRef) return null;
  if (/^https?:\/\//i.test(storageRef)) return storageRef;
  return `${env.storage.baseUrl.replace(/\/$/, '')}/${storageRef.replace(/^\//, '')}`;
}

async function readStreamR2(storageRef) {
  if (!S3Client) {
    r2RuntimeStatus = 'unavailable';
    throw ApiError.serviceUnavailable(
      'Media storage (R2) is currently unavailable.'
    );
  }

  const config = env.storage.r2;
  if (!config.accountId || !config.accessKeyId || !config.secretAccessKey || !config.bucketName) {
    r2RuntimeStatus = 'unavailable';
    throw ApiError.serviceUnavailable(
      'Media storage (R2) is not configured.'
    );
  }

  try {
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const endpoint = `https://${config.accountId}.r2.cloudflarestorage.com`;
    const client = new S3Client({
      region: 'auto',
      endpoint,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });

    const response = await client.send(
      new GetObjectCommand({
        Bucket: config.bucketName,
        Key: storageRef,
      })
    );

    r2RuntimeStatus = 'healthy';
    return response.Body;
  } catch (err) {
    if (err.name === 'NoSuchKey') {
      throw ApiError.notFound('Stored media file not found');
    }
    r2RuntimeStatus = 'unavailable';
    throw ApiError.serviceUnavailable(`Media storage (R2) read failed: ${err.message}`);
  }
}

async function readStream(storageRef) {
  if (env.storage.provider === 'local') {
    const absolutePath = resolveContainedPath(storageRef);
    if (!fsSync.existsSync(absolutePath)) {
      throw ApiError.notFound('Stored media file not found');
    }
    return fsSync.createReadStream(absolutePath);
  }
  if (env.storage.provider === 'r2') {
    return readStreamR2(storageRef);
  }
  throw ApiError.internal(`Storage provider "${env.storage.provider}" is not implemented yet`);
}

module.exports = { store, resolveUrl, readStream, getHealthStatus };
function assertAuthorizedObjectKey(storageRef, { expectedOrgId = null, expectedRecordId = null, allowLegacySosPrefix = false } = {}) {
  const key = String(storageRef || '').trim().replace(/^\/+/, '');
  if (!key || key.endsWith('/') || key.includes('..')) {
    throw ApiError.badRequest('Refusing to delete invalid or prefix-only storage key');
  }
  if (expectedRecordId) {
    const recId = String(expectedRecordId);
    const orgId = expectedOrgId ? String(expectedOrgId) : 'unassigned';
    const matchesOrgKey = new RegExp(`^organizations/${orgId}/incidents/\\d{4}-\\d{2}-\\d{2}/${recId}/[^/]+$`).test(key);
    const matchesUnassignedOrgKey = !expectedOrgId && new RegExp(`^organizations/unassigned/incidents/\\d{4}-\\d{2}-\\d{2}/${recId}/[^/]+$`).test(key);
    const matchesLegacySos = allowLegacySosPrefix && new RegExp(`^sos/${recId}/[^/]+$`).test(key);
    if (!matchesOrgKey && !matchesUnassignedOrgKey && !matchesLegacySos) {
      throw ApiError.forbidden(`Storage object key "${key}" does not belong to the approved record and organization`);
    }
  }
  return key;
}

async function deleteObject(storageRef, options = {}) {
  const key = assertAuthorizedObjectKey(storageRef, options);

  if (env.storage.provider === 'local') {
    const absolutePath = resolveContainedPath(key);
    try {
      await fs.unlink(absolutePath);
      return { key, status: 'deleted' };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { key, status: 'missing' };
      }
      throw ApiError.internal(`Local media deletion failed: ${err.message}`);
    }
  }

  if (env.storage.provider === 'r2') {
    if (!S3Client) {
      r2RuntimeStatus = 'unavailable';
      throw ApiError.serviceUnavailable('Media storage (R2) is currently unavailable.');
    }
    const config = env.storage.r2;
    if (!config.accountId || !config.accessKeyId || !config.secretAccessKey || !config.bucketName) {
      r2RuntimeStatus = 'unavailable';
      throw ApiError.serviceUnavailable('Media storage (R2) is not configured.');
    }
    try {
      const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
      const endpoint = `https://${config.accountId}.r2.cloudflarestorage.com`;
      const client = new S3Client({
        region: 'auto',
        endpoint,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
      });
      await client.send(
        new DeleteObjectCommand({
          Bucket: config.bucketName,
          Key: key,
        })
      );
      r2RuntimeStatus = 'healthy';
      return { key, status: 'deleted' };
    } catch (err) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
        return { key, status: 'missing' };
      }
      r2RuntimeStatus = 'unavailable';
      throw ApiError.serviceUnavailable(`Media storage (R2) delete failed: ${err.message}`);
    }
  }

  throw ApiError.internal(`Storage provider "${env.storage.provider}" is not implemented yet`);
}

module.exports = { store, resolveUrl, readStream, deleteObject, assertAuthorizedObjectKey, getHealthStatus };
