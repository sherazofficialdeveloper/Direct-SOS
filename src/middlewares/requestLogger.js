const crypto = require('crypto');
const morgan = require('morgan');
const logger = require('../config/logger');

function correlationIdMiddleware(req, res, next) {
  const incoming = String(req.headers['x-request-id'] || '').trim();
  const safeId = /^[a-zA-Z0-9._-]{8,64}$/.test(incoming) ? incoming : crypto.randomUUID();
  req.requestId = safeId;
  res.setHeader('X-Request-Id', safeId);
  next();
}

const stream = {
  write: (message) => logger.info(message.trim()),
};

// URL ka query part (?token=...) log mein nahi jana chahiye
morgan.token('safe-url', (req) => (req.originalUrl || req.url || '').split('?')[0]);
morgan.token('request-id', (req) => req.requestId || '-');

const requestLogger = morgan(
  ':request-id :method :safe-url :status :res[content-length] - :response-time ms',
  { stream }
);

module.exports = requestLogger;
module.exports.correlationIdMiddleware = correlationIdMiddleware;
