/**
 * Centralised Express error-handling middleware.
 *
 * Must be registered LAST in the middleware chain:
 *   app.use(errorHandler);
 *
 * Returns a consistent JSON shape:
 * {
 *   success: false,
 *   error: "<human-readable message>",
 *   code:  "<machine-readable code>",   // optional
 *   details: [...]                       // optional validation errors
 * }
 */

const logger = require('../../utils/logger');

// Map of error names / codes to HTTP status codes
const STATUS_MAP = {
  ValidationError: 422,
  CastError: 400,
  SyntaxError: 400,
  UnauthorizedError: 401,
  ForbiddenError: 403,
  NotFoundError: 404,
  ConflictError: 409,
  TooManyRequestsError: 429,
};

/**
 * 404 handler — register before errorHandler.
 */
function notFound(req, res, next) {
  const err = new Error(`Route not found: ${req.method} ${req.originalUrl}`);
  err.statusCode = 404;
  err.code = 'NOT_FOUND';
  next(err);
}

/**
 * Central error handler.
 * Signature must have 4 arguments for Express to recognise it as an error handler.
 */
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  // Determine HTTP status
  const status =
    err.statusCode ||
    err.status ||
    STATUS_MAP[err.name] ||
    (err.code === 'ER_DUP_ENTRY' ? 409 : null) ||
    500;

  // Structured log — include stack only in non-production or for 5xx
  const logPayload = {
    method: req.method,
    path: req.originalUrl,
    status,
    errorName: err.name,
    errorCode: err.code,
    message: err.message,
  };

  if (status >= 500) {
    logPayload.stack = err.stack;
    logger.error('Unhandled server error', logPayload);
  } else {
    logger.warn('Request error', logPayload);
  }

  // Build response body
  const body = {
    success: false,
    error: status >= 500 && process.env.NODE_ENV === 'production'
      ? 'Internal server error'
      : err.message || 'An unexpected error occurred',
  };

  if (err.code) {
    body.code = err.code;
  }

  // express-validator errors
  if (err.errors && Array.isArray(err.errors)) {
    body.details = err.errors.map((e) => ({
      field: e.path || e.param,
      message: e.msg,
      value: e.value,
    }));
  }

  // MySQL duplicate entry
  if (err.code === 'ER_DUP_ENTRY') {
    body.error = 'A record with that value already exists';
    body.code = 'DUPLICATE_ENTRY';
  }

  res.status(status).json(body);
}

/**
 * Wrap an async route handler so thrown errors propagate to errorHandler.
 * Usage: router.get('/path', asyncHandler(async (req, res) => { ... }))
 */
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Create a typed error with an HTTP status code.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} [code]
 * @returns {Error}
 */
function createError(message, statusCode = 500, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

module.exports = { errorHandler, notFound, asyncHandler, createError };
