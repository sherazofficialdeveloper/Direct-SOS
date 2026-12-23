const mongoose = require('mongoose');
const ApiError = require('../utils/ApiError');

/**
 * Rejects database-dependent API requests with 503 Service Unavailable
 * whenever MongoDB is not in the connected state (readyState === 1).
 */
function requireDatabase(req, res, next) {
  if (mongoose.connection.readyState !== 1) {
    return next(ApiError.serviceUnavailable('Database is currently unavailable. Please try again shortly.'));
  }
  return next();
}

module.exports = requireDatabase;

