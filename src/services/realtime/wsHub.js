const { WebSocketServer } = require('ws');
const { URL } = require('url');
const { verifyToken } = require('../../utils/jwt');
const User = require('../../modules/users/user.model');
const Device = require('../../modules/devices/device.model');
const { USER_STATUS } = require('../../constants/sosConstants');
const { ROLES } = require('../../constants/roles');
const logger = require('../../config/logger');

let wss = null;
const recentEventIds = new Set();
const MAX_RECENT_EVENT_IDS = 500;

function extractToken(req) {
  const header = req.headers?.authorization || '';
  const [scheme, bearerToken] = header.split(' ');
  if (scheme === 'Bearer' && bearerToken) return bearerToken;

  try {
    const parsed = new URL(req.url, 'http://localhost');
    return parsed.searchParams.get('token');
  } catch (_err) {
    return null;
  }
}

function getCollectionIds(user) {
  const ids = new Set();
  if (user.collectionId) ids.add(String(user.collectionId));
  for (const m of user.groupMemberships || []) {
    const cid = m?.collectionId?._id || m?.collectionId;
    if (cid) ids.add(String(cid));
  }
  return Array.from(ids);
}

function attachWebSocketServer(httpServer) {
  if (wss || !httpServer || typeof httpServer.on !== 'function') return wss;
  wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  wss.on('connection', async (ws, req) => {
    try {
      const token = extractToken(req);
      if (!token) {
        ws.close(4001, 'Authentication token missing');
        return;
      }

      const payload = verifyToken(token);
      const user = await User.findById(payload.sub).select('role status organizationId collectionId groupMemberships deletedAt');
      if (!user || user.deletedAt || user.status !== USER_STATUS.ACTIVE) {
        ws.close(4003, 'Unauthorized');
        return;
      }

      if (payload.deviceId) {
        const device = await Device.findOne({ deviceId: payload.deviceId }).select('status');
        if (device && device.status === Device.DEVICE_STATUS.BLOCKED) {
          ws.close(4003, 'Device blocked');
          return;
        }
      }

      ws.clientContext = {
        userId: String(user._id),
        role: user.role,
        organizationId: user.organizationId ? String(user.organizationId) : null,
        collectionIds: getCollectionIds(user),
      };

      ws.send(JSON.stringify({
        eventType: 'connected',
        timestamp: new Date().toISOString(),
        data: { userId: ws.clientContext.userId, role: ws.clientContext.role },
      }));
    } catch (_err) {
      ws.close(4001, 'Invalid or expired token');
    }
  });

  return wss;
}

function broadcastEvent({ eventType, eventId = null, organizationId = null, collectionId = null, targetUserIds = null, payload = {} }) {
  if (!wss) return 0;

  if (eventId) {
    if (recentEventIds.has(eventId)) return 0;
    recentEventIds.add(eventId);
    if (recentEventIds.size > MAX_RECENT_EVENT_IDS) {
      const first = recentEventIds.values().next().value;
      recentEventIds.delete(first);
    }
  }

  const targetSet = Array.isArray(targetUserIds) ? new Set(targetUserIds.map(String)) : null;
  const message = JSON.stringify({
    eventType,
    eventId: eventId || `${eventType}:${Date.now()}`,
    timestamp: new Date().toISOString(),
    data: payload,
  });

  let sentCount = 0;
  for (const client of wss.clients) {
    if (client.readyState !== 1 || !client.clientContext) continue;
    const ctx = client.clientContext;

    if (targetSet) {
      if (!targetSet.has(ctx.userId)) continue;
    } else if (ctx.role !== ROLES.ADMIN) {
      if (organizationId && ctx.organizationId !== String(organizationId)) continue;
      if (!collectionId || !ctx.collectionIds.includes(String(collectionId))) continue;
    }

    try {
      client.send(message);
      sentCount += 1;
    } catch (err) {
      logger.warn('WebSocket send failed', { error: err?.message });
    }
  }

  return sentCount;
}

function disconnectOrganizationClients(organizationId, reason = 'Organization deactivated') {
  if (!wss || !organizationId) return 0;
  const targetOrg = String(organizationId);
  let closedCount = 0;
  for (const client of wss.clients) {
    if (client.clientContext?.organizationId === targetOrg && client.clientContext?.role !== ROLES.ADMIN) {
      try {
        client.close(4003, reason);
        closedCount += 1;
      } catch (_err) {
        // ignore
      }
    }
  }
  return closedCount;
}

function disconnectUserClients(userId, reason = 'Account deactivated') {
  if (!wss || !userId) return 0;
  const targetUserId = String(userId);
  let closedCount = 0;
  for (const client of wss.clients) {
    if (String(client.clientContext?.userId || '') === targetUserId) {
      try {
        client.close(4003, reason);
        closedCount += 1;
      } catch (_err) {
        // ignore
      }
    }
  }
  return closedCount;
}

function closeWebSocketServer() {
  if (!wss) return;
  for (const client of wss.clients) {
    try {
      client.terminate();
    } catch (_err) {
      // ignore
    }
  }
  try {
    wss.close();
  } catch (_err) {
    // ignore when closing against a mocked HTTP server in tests
  }
  wss = null;
}

module.exports = {
  attachWebSocketServer,
  broadcastEvent,
  disconnectOrganizationClients,
  disconnectUserClients,
  closeWebSocketServer,
};

