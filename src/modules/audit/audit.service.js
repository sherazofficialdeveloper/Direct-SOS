const AuditLog = require('./auditLog.model');
const { parsePagination, buildPaginationMeta } = require('../../utils/paginate');
const logger = require('../../config/logger');

async function recordAuditEvent({
  actorId = null,
  actorRole = '',
  organizationId = null,
  action,
  targetResource,
  targetId = '',
  outcome = 'success',
  metadata = {},
}) {
  try {
    return await AuditLog.create({
      actorId,
      actorRole,
      organizationId,
      action,
      targetResource,
      targetId: targetId ? String(targetId) : '',
      outcome,
      metadata,
      timestamp: new Date(),
    });
  } catch (err) {
    logger.warn('Failed to write audit log', { action, error: err?.message });
    return null;
  }
}

async function listAuditLogs(query = {}) {
  const { page, limit, skip } = parsePagination(query);
  const filter = {};
  if (query.organizationId) filter.organizationId = query.organizationId;
  if (query.action) filter.action = query.action;
  if (query.targetResource) filter.targetResource = query.targetResource;
  if (query.actorId) filter.actorId = query.actorId;
  if (query.outcome) filter.outcome = query.outcome;

  const [items, total] = await Promise.all([
    AuditLog.find(filter)
      .populate('actorId', 'username email role')
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(limit),
    AuditLog.countDocuments(filter),
  ]);

  return { items, meta: buildPaginationMeta({ page, limit, total }) };
}

module.exports = { recordAuditEvent, listAuditLogs };

