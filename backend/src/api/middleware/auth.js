/**
 * JWT-based API authentication middleware.
 *
 * Expects the Authorization header in the form:
 *   Authorization: Bearer <jwt>
 *
 * The JWT is signed with the API_SECRET from config.
 * Successful verification attaches `req.auth` with the decoded payload.
 */

const jwt = require('jsonwebtoken');
const config = require('../../config');
const logger = require('../../utils/logger');

/**
 * Verify the Bearer JWT on every protected request.
 */
function auth(req, res, next) {
  const authHeader = req.headers['authorization'] || req.headers['Authorization'];

  if (!authHeader) {
    return res.status(401).json({
      success: false,
      error: 'Missing Authorization header',
      code: 'MISSING_TOKEN',
    });
  }

  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    return res.status(401).json({
      success: false,
      error: 'Malformed Authorization header. Expected: Bearer <token>',
      code: 'MALFORMED_TOKEN',
    });
  }

  const token = parts[1];

  try {
    const decoded = jwt.verify(token, config.server.apiSecret, {
      algorithms: ['HS256'],
    });

    req.auth = decoded; // { sub, iat, exp, ... }
    return next();
  } catch (err) {
    logger.warn('Auth middleware: invalid token', {
      error: err.name,
      message: err.message,
      ip: req.ip,
      path: req.path,
    });

    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        error: 'Token has expired',
        code: 'TOKEN_EXPIRED',
      });
    }

    return res.status(401).json({
      success: false,
      error: 'Invalid token',
      code: 'INVALID_TOKEN',
    });
  }
}

/**
 * Generate a signed API token (utility used during store registration / CLI setup).
 * @param {object} payload  - Data to embed in the token
 * @param {string} expiresIn - e.g. '30d'
 * @returns {string} signed JWT
 */
function generateToken(payload, expiresIn = '365d') {
  return jwt.sign(payload, config.server.apiSecret, {
    algorithm: 'HS256',
    expiresIn,
  });
}

module.exports = { auth, generateToken };
