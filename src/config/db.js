const mongoose = require('mongoose');
const env = require('./env');
const logger = require('./logger');

mongoose.set('strictQuery', true);

const MAX_RECONNECT_ATTEMPTS = 10;
const BASE_RECONNECT_DELAY_MS = 2000;
const MAX_RECONNECT_DELAY_MS = 30000;

let isShuttingDown = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let listenersAttached = false;

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (isShuttingDown || env.nodeEnv === 'test' || reconnectTimer) {
    return;
  }
  if (mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2) {
    return;
  }
  if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    logger.error('MongoDB reconnection limit reached; manual intervention required', {
      attempts: reconnectAttempts,
    });
    return;
  }

  reconnectAttempts += 1;
  const delayMs = Math.min(BASE_RECONNECT_DELAY_MS * (2 ** (reconnectAttempts - 1)), MAX_RECONNECT_DELAY_MS);
  logger.warn('Scheduling MongoDB reconnection attempt', {
    attempt: reconnectAttempts,
    maxAttempts: MAX_RECONNECT_ATTEMPTS,
    delayMs,
  });

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (isShuttingDown || mongoose.connection.readyState === 1) {
      return;
    }
    try {
      await mongoose.connect(env.mongoUri, {
        ...(env.mongoDbName ? { dbName: env.mongoDbName } : {}),
        serverSelectionTimeoutMS: 10000,
      });
      reconnectAttempts = 0;
      logger.info('MongoDB reconnected successfully');
    } catch (err) {
      logger.error('MongoDB reconnection attempt failed', {
        attempt: reconnectAttempts,
        error: err.message,
      });
      scheduleReconnect();
    }
  }, delayMs);
  reconnectTimer.unref();
}

function attachConnectionListeners() {
  if (listenersAttached) {
    return;
  }
  listenersAttached = true;

  mongoose.connection.on('connected', () => {
    reconnectAttempts = 0;
    clearReconnectTimer();
  });

  mongoose.connection.on('reconnected', () => {
    reconnectAttempts = 0;
    clearReconnectTimer();
    logger.info('MongoDB reconnected');
  });

  mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB disconnected');
    scheduleReconnect();
  });

  mongoose.connection.on('error', (err) => {
    logger.error('MongoDB connection error', { error: err.message });
  });
}

async function dropLegacyOpenSosIndex() {
  // Older deployments created this index before multiple SOS events were
  // allowed per user. Drop it once during boot; the schema no longer creates
  // it, so this is safe and makes existing production databases converge to
  // the current lifecycle without requiring a manual Mongo shell operation.
  try {
    const indexes = await mongoose.connection.db.collection('sos').indexes();
    const legacy = indexes.find(index => index.name === 'one_open_sos_per_user');
    if (legacy) {
      await mongoose.connection.db.collection('sos').dropIndex('one_open_sos_per_user');
      logger.warn('Dropped legacy one_open_sos_per_user index; multiple SOS events per user are now allowed.');
    }
  } catch (err) {
    // Collection may not exist yet on a brand-new database; Mongoose creates
    // it when the first SOS is written. Never block server startup here.
    logger.warn('Could not reconcile legacy SOS index during startup', {error: err.message});
  }
}

async function connectDB() {
  isShuttingDown = false;
  attachConnectionListeners();
  try {
    const options = {
      ...(env.mongoDbName ? {dbName: env.mongoDbName} : {}),
      serverSelectionTimeoutMS: 10000,
    };
    await mongoose.connect(env.mongoUri, options);
    reconnectAttempts = 0;
    logger.info(`MongoDB connected: ${mongoose.connection.host}`);
    await dropLegacyOpenSosIndex();
  } catch (err) {
    const message = `MongoDB connection failed: ${err.message}`;
    console.error(message);
    logger.error(message, { error: err.message });
    process.exit(1);
  }

  mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB disconnected');
  });

  mongoose.connection.on('error', (err) => {
    logger.error('MongoDB connection error', { error: err.message });
  });
}

async function disconnectDB() {
  isShuttingDown = true;
  clearReconnectTimer();
  await mongoose.disconnect();
}

module.exports = { connectDB, disconnectDB };
function getDatabaseHealth() {
  const connected = mongoose.connection.readyState === 1;
  return {
    status: connected ? 'healthy' : 'unavailable',
    connected,
  };
}

module.exports = { connectDB, disconnectDB, getDatabaseHealth };
