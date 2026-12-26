const startupT0 = Date.now();
function logStartupMarker(marker, extra = '') {
  if (process.env.NODE_ENV === 'test') return;
  const suffix = extra ? ` ${extra}` : '';
  console.log(`[STARTUP] ${new Date().toISOString()} (+${Date.now() - startupT0}ms) ${marker}${suffix}`);
}

logStartupMarker('ENTRY_FILE_STARTED', `node=${process.version} pid=${process.pid}`);

const http = require('http');
const env = require('./config/env');
logStartupMarker('ENV_LOADED', `nodeEnv=${env.nodeEnv} port=${env.port}`);
logStartupMarker('REQUIRE_LOGGER_START');
let logger;
try {
  logger = require('./config/logger');
  logStartupMarker('REQUIRE_LOGGER_DONE');
} catch (err) {
  console.error('[STARTUP] REQUIRE_LOGGER_FAILED', err && err.stack ? err.stack : err);
  throw err;
}

const SHUTDOWN_FORCE_EXIT_MS = 10_000;

let server;
let readyApp = null;
let isReady = false;
let isExiting = false;
let dbModule = null;
let schedulerModule = null;
let wsHubModule = null;

function isServerReady() {
  return isReady;
}

function warnIfProvidersUnconfigured(emailProvider, pushProvider) {
  if (env.nodeEnv === 'test') return;

  const unconfigured = [
    !emailProvider.isConfigured() && `Email (${env.email.provider})`,
    !pushProvider.isConfigured() && 'Push (FCM)',
  ].filter(Boolean);

  if (unconfigured.length > 0) {
    logger.warn(
      `Running with NODE_ENV=${env.nodeEnv} but one or more dispatch providers are unconfigured — push notifications and/or email will silently report "unsupported" for every SOS until real credentials are set in backend/.env.`,
      { unconfiguredProviders: unconfigured }
    );
  }
}

function cleanupAndExit(exitCode, { disconnectDatabase = false } = {}) {
  if (isExiting) return;
  isExiting = true;
  isReady = false;
  readyApp = null;

  if (schedulerModule) schedulerModule.stop();
  if (wsHubModule) wsHubModule.closeWebSocketServer();

  const forceExitTimer = setTimeout(() => {
    logger.error('Cleanup timed out — forcing exit', { exitCode });
    process.exit(exitCode);
  }, SHUTDOWN_FORCE_EXIT_MS);
  forceExitTimer.unref();

  if (server && typeof server.close === 'function') {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(async () => {
      clearTimeout(forceExitTimer);
      if (disconnectDatabase && dbModule) {
        await dbModule.disconnectDB();
      }
      logger.info(exitCode === 0 ? 'Shutdown complete' : 'Startup failure cleanup complete');
      process.exit(exitCode);
    });
  } else {
    clearTimeout(forceExitTimer);
    process.exit(exitCode);
  }
}

async function start() {
  isReady = false;
  readyApp = null;
  isExiting = false;

  try {
    if (env.nodeEnv === 'test') {
      const app = require('./app');
      dbModule = require('./config/db');
      schedulerModule = require('./modules/scheduler/scheduler.service');
      const monthlyReportService = require('./modules/reports/monthlyReport.service');
      const emailProvider = require('./services/email/email.provider');
      const pushProvider = require('./services/push/push.provider');
      wsHubModule = require('./services/realtime/wsHub');

      server = app.listen(env.port, '0.0.0.0', () => {
        logger.info(`${env.appName} listening on port ${env.port} [${env.nodeEnv}] (initializing dependencies)`);
      });
      server.on('error', (error) => {
        logger.error('HTTP server error', { error: error.message, stack: error.stack });
      });

      await dbModule.connectDB();
      warnIfProvidersUnconfigured(emailProvider, pushProvider);

      if (typeof schedulerModule.registerPeriodicHook === 'function') {
        schedulerModule.registerPeriodicHook(
          'monthly-reports',
          (now) => monthlyReportService.runScheduledMonthlyReports(now),
          60_000
        );
      }
      schedulerModule.start();
      wsHubModule.attachWebSocketServer(server);
      readyApp = app;
      isReady = true;
      return;
    }

    // Bind HTTP port immediately (<200ms) BEFORE loading heavy route/ORM/SDK
    // modules (app, mongoose, exceljs, firebase-admin) or connecting to MongoDB,
    // so Hostinger's 3-second listen() check always succeeds. Any request arriving
    // before initialization & MongoDB connection complete receives 503.
    server = http.createServer((req, res) => {
      if (!isReady || !readyApp) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: false,
            message: 'Server is initializing database and services. Please retry shortly.',
          })
        );
        return;
      }
      readyApp(req, res);
    });
    logStartupMarker('HTTP_SERVER_CREATED');

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      logStartupMarker('LISTEN_CALLED', `port=${env.port} host=0.0.0.0`);
      server.listen(env.port, '0.0.0.0', () => {
        server.removeListener('error', reject);
        logStartupMarker('LISTEN_CALLBACK_FIRED', `port=${env.port}`);
        logger.info(`${env.appName} listening on port ${env.port} [${env.nodeEnv}] (initializing dependencies)`);
        resolve();
      });
    });

    server.on('error', (error) => {
      logger.error('HTTP server error', { error: error.message, stack: error.stack });
    });

    // Yield to the event loop before synchronously requiring heavy modules
    // (app, mongoose, exceljs, firebase-admin) so incoming probes receive an
    // immediate 503 response instead of waiting behind synchronous require().
    await new Promise((resolve) => setImmediate(resolve));

    dbModule = require('./config/db');
    const app = require('./app');
    schedulerModule = require('./modules/scheduler/scheduler.service');
    const monthlyReportService = require('./modules/reports/monthlyReport.service');
    const emailProvider = require('./services/email/email.provider');
    const pushProvider = require('./services/push/push.provider');
    wsHubModule = require('./services/realtime/wsHub');

    logStartupMarker('DATABASE_INITIALIZATION_STARTED');
    await dbModule.connectDB();
    await require('./modules/organizations/organization.service').ensureEnforixOrganization();

    warnIfProvidersUnconfigured(emailProvider, pushProvider);

    if (typeof schedulerModule.registerPeriodicHook === 'function') {
      schedulerModule.registerPeriodicHook(
        'monthly-reports',
        (now) => monthlyReportService.runScheduledMonthlyReports(now),
        60_000
      );
    }
    schedulerModule.start();
    wsHubModule.attachWebSocketServer(server);
    readyApp = app;
    isReady = true;
    logStartupMarker('APPLICATION_READY', `port=${env.port}`);
    logger.info(`${env.appName} ready on port ${env.port} [${env.nodeEnv}]`);
  } catch (err) {
    console.error(`Failed to start the application server: ${err.message}`);
    logger.error('Failed to start the application server', {
      error: err.message,
      stack: err.stack,
    });
    cleanupAndExit(1, { disconnectDatabase: false });
  }
}

function shutdown(signal) {
  return async () => {
    logger.info(`${signal} received, shutting down gracefully`);
    cleanupAndExit(0, { disconnectDatabase: true });
  };
}

process.on('SIGTERM', shutdown('SIGTERM'));
process.on('SIGINT', shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', {
    reason: reason && reason.message ? reason.message : reason,
  });
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', {
    error: err.message,
    stack: err.stack,
  });
  process.exit(1);
});

logStartupMarker('SIGNAL_HANDLERS_REGISTERED');
logStartupMarker(
  'MAIN_CHECK',
  `isMain=${require.main === module} main=${require.main ? require.main.filename : 'none'} self=${module.filename} jest=${Boolean(process.env.JEST_WORKER_ID)}`
);

if (require.main === module || (env.nodeEnv !== 'test' && !process.env.JEST_WORKER_ID)) {
  logStartupMarker('CALLING_START');
  start();
} else {
  logStartupMarker('SKIPPING_AUTO_START');
}

module.exports = { start, shutdown, warnIfProvidersUnconfigured, isServerReady };
