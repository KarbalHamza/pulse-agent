const winston = require('winston');
const path = require('path');
const fs = require('fs');

const config = (() => {
  try {
    return require('../config');
  } catch {
    return { server: { env: process.env.NODE_ENV || 'development' } };
  }
})();

const LOG_DIR = process.env.LOG_DIR || path.join(process.cwd(), 'logs');

// Ensure log directory exists
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

const { combine, timestamp, errors, json, colorize, printf, splat } = winston.format;

// Human-readable console format for development
const devConsoleFormat = combine(
  colorize({ all: true }),
  timestamp({ format: 'HH:mm:ss' }),
  errors({ stack: true }),
  splat(),
  printf(({ level, message, timestamp: ts, stack, ...meta }) => {
    const metaStr = Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
    return `${ts} [${level}] ${stack || message}${metaStr}`;
  })
);

// Structured JSON format for production / file output
const jsonFormat = combine(
  timestamp(),
  errors({ stack: true }),
  splat(),
  json()
);

const transports = [];

// Always log to console
if (config.server.env === 'development') {
  transports.push(
    new winston.transports.Console({
      format: devConsoleFormat,
      level: 'debug',
    })
  );
} else {
  transports.push(
    new winston.transports.Console({
      format: jsonFormat,
      level: 'info',
    })
  );
}

// File transports — combined + error-only
transports.push(
  new winston.transports.File({
    filename: path.join(LOG_DIR, 'combined.log'),
    format: jsonFormat,
    level: 'info',
    maxsize: 10 * 1024 * 1024, // 10 MB
    maxFiles: 5,
    tailable: true,
  }),
  new winston.transports.File({
    filename: path.join(LOG_DIR, 'error.log'),
    format: jsonFormat,
    level: 'error',
    maxsize: 10 * 1024 * 1024,
    maxFiles: 5,
    tailable: true,
  })
);

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || (config.server.env === 'development' ? 'debug' : 'info'),
  defaultMeta: { service: 'pulse-backend' },
  transports,
  exitOnError: false,
});

// Convenience child-logger factory
logger.child = (meta) => logger.child(meta);

module.exports = logger;
