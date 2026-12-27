const express = require('express');
const { getDatabaseHealth } = require('../config/db');
const storageProvider = require('../services/storage/storage.provider');
const pushProvider = require('../services/push/push.provider');
const emailProvider = require('../services/email/email.provider');
const requireDatabase = require('../middlewares/requireDatabase');
const authenticate = require('../middlewares/authenticate');
const authorize = require('../middlewares/authorize');
const { ROLES } = require('../constants/roles');
const Sos = require('../modules/sos/sos.model');

const router = express.Router();

function buildHealthReport() {
  const mongodb = getDatabaseHealth();
  const storage = storageProvider.getHealthStatus();
  const fcm = pushProvider.getHealthStatus();
  const email = emailProvider.getHealthStatus();

  const optionalUnavailable = [storage, fcm, email].some(
    (service) => service.status === 'unavailable'
  );

  let status = 'healthy';
  if (!mongodb.connected) {
    status = 'unhealthy';
  } else if (optionalUnavailable) {
    status = 'degraded';
  }

  return {
    status,
    uptimeSeconds: process.uptime(),
    mongoConnected: mongodb.connected,
    services: {
      backend: { status: 'healthy' },
      mongodb,
      storage,
      fcm,
      email,
    },
  };
}

/**
 * Overall health endpoint — reports backend, MongoDB, R2, FCM, and Email status.
 * Returns 200 when healthy or degraded (MongoDB connected), and 503 when unhealthy.
 */
router.get('/health', (req, res) => {
  const report = buildHealthReport();
  const isHealthyOrDegraded = report.status !== 'unhealthy';
  res.status(isHealthyOrDegraded ? 200 : 503).json({
    success: isHealthyOrDegraded,
    message: report.status === 'healthy' ? 'OK' : report.status.toUpperCase(),
    data: report,
  });
});

/**
 * Readiness check — confirms MongoDB is connected and usable.
 */
router.get('/health/live', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'ALIVE',
    data: {
      status: 'alive',
      uptimeSeconds: process.uptime(),
    },
  });
});

router.get('/health/ready', (req, res) => {
  const report = buildHealthReport();
  const isDbReady = report.mongoConnected;
  res.status(isDbReady ? 200 : 503).json({
    success: isDbReady,
    message: isDbReady ? 'Ready' : 'Database not connected',
    data: report,
  });
});

router.get('/health/diagnostics', authenticate, authorize(ROLES.ADMIN), async (req, res) => {
  const report = buildHealthReport();
  const mem = process.memoryUsage();
  let sosMetrics = { recentCount: 0, avgDispatchLatencyMs: null, failedDispatches: 0 };
  if (report.mongoConnected) {
    const recent = await Sos.find({ 'dispatchMetrics.dispatchedAt': { $ne: null } })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('dispatchMetrics.dispatchLatencyMs dispatchMetrics.deliveryState')
      .lean();
    const latencies = recent
      .map((s) => s.dispatchMetrics?.dispatchLatencyMs)
      .filter((v) => typeof v === 'number' && Number.isFinite(v));
    sosMetrics = {
      recentCount: recent.length,
      avgDispatchLatencyMs: latencies.length
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : null,
      failedDispatches: recent.filter((s) => s.dispatchMetrics?.deliveryState === 'failed').length,
    };
  }
  res.status(report.mongoConnected ? 200 : 503).json({
    success: report.mongoConnected,
    message: 'Diagnostics retrieved',
    data: {
      ...report,
      requestId: req.requestId || null,
      memoryMb: {
        rss: Math.round(mem.rss / 1048576),
        heapUsed: Math.round(mem.heapUsed / 1048576),
      },
      sosDispatchMetrics: sosMetrics,
    },
  });
});

// Database-dependent feature routes — fail fast with 503 if MongoDB disconnects.
router.use('/auth', requireDatabase, require('../modules/auth/auth.routes'));
router.use('/organizations', requireDatabase, require('../modules/organizations/organization.routes'));
router.use('/invitations', requireDatabase, require('../modules/invitations/invitation.routes'));
router.use('/emails', requireDatabase, require('../modules/emails/email.routes'));
router.use('/excel', requireDatabase, require('../modules/excel/excel.routes'));
router.use('/users', requireDatabase, require('../modules/users/user.routes'));
router.use('/contacts', requireDatabase, require('../modules/users/contacts.routes'));
router.use('/collections', requireDatabase, require('../modules/collections/collection.routes'));
router.use('/sos', requireDatabase, require('../modules/sos/sos.routes'));
router.use('/tracking', requireDatabase, require('../modules/tracking/normalTracking.routes'));
router.use('/video-calls', requireDatabase, require('../modules/videoCalls/videoCall.routes'));
router.use('/notifications', requireDatabase, require('../modules/notifications/notification.routes'));
router.use('/push-tokens', requireDatabase, require('../modules/notifications/pushToken.routes'));
router.use('/devices', requireDatabase, require('../modules/devices/device.routes'));
router.use('/reports', requireDatabase, require('../modules/reports/report.routes'));
router.use('/check-ins', requireDatabase, require('../modules/checkins/checkIn.routes'));
router.use('/welfare-checks', requireDatabase, require('../modules/welfare/welfare.routes'));
router.use('/yellow-codes', requireDatabase, require('../modules/yellowcode/yellowCode.routes'));
router.use('/consents', requireDatabase, require('../modules/consents/consent.routes'));
router.use('/deletions', requireDatabase, require('../modules/deletions/deletion.routes'));
router.use('/audit-logs', requireDatabase, require('../modules/audit/audit.routes'));
// Public, unauthenticated emergency-link view — deliberately NOT under /sos.
router.use('/emergency', requireDatabase, require('../modules/sos/emergencyLink.routes'));

module.exports = router;
