/**
 * Pulse Backend — main Express application
 *
 * Boot sequence:
 *  1. Load config + logger
 *  2. Test MySQL connection
 *  3. Set up Express middleware
 *  4. Mount API routes
 *  5. Start HTTP server
 *  6. Schedule periodic check jobs via BullMQ
 *  7. Register graceful shutdown handlers
 */

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const config = require('./config');
const logger = require('./utils/logger');
const { testConnection } = require('./db/connection');
const { errorHandler, notFound } = require('./api/middleware/errorHandler');
const { auth } = require('./api/middleware/auth');

// Route modules
const storesRouter = require('./api/routes/stores');
const alertsRouter = require('./api/routes/alerts');
const checksRouter = require('./api/routes/checks');
const webhooksRouter = require('./api/routes/webhooks');

const app = express();

// ---------------------------------------------------------------------------
// Security & General middleware
// ---------------------------------------------------------------------------

app.set('trust proxy', 1); // for accurate IP behind reverse proxy

app.use(helmet({
  contentSecurityPolicy: false, // API-only; no HTML
}));

app.use(cors({
  origin: process.env.CORS_ORIGIN || '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-ID'],
  exposedHeaders: ['X-Request-ID'],
}));

// Global rate limiter: 300 req / 5 min per IP
const globalLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests, please slow down.' },
});
app.use(globalLimiter);

// JSON body parser (webhooks route uses express.raw — applied per-route)
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Request ID and basic request logging
app.use((req, res, next) => {
  const requestId = req.headers['x-request-id'] || require('crypto').randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-ID', requestId);

  const start = Date.now();
  res.on('finish', () => {
    logger.info('HTTP', {
      requestId,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Date.now() - start,
      ip: req.ip,
    });
  });

  next();
});

// ---------------------------------------------------------------------------
// Health & readiness endpoints (no auth)
// ---------------------------------------------------------------------------

app.get('/health', (req, res) => {
  res.json({ status: 'ok', ts: new Date().toISOString() });
});

app.get('/ready', async (req, res) => {
  try {
    const dbOk = await testConnection();
    res.json({ status: 'ready', db: dbOk ? 'ok' : 'degraded' });
  } catch {
    res.status(503).json({ status: 'not ready', db: 'error' });
  }
});

// ---------------------------------------------------------------------------
// Authenticated API routes
// ---------------------------------------------------------------------------

// Webhooks: partial auth — HMAC validated inside the handler, not JWT
app.use('/api/webhooks', webhooksRouter);

// All other routes require JWT auth
app.use('/api/stores', auth, storesRouter);
app.use('/api/alerts', auth, alertsRouter);
app.use('/api/checks', auth, checksRouter);

// ---------------------------------------------------------------------------
// 404 + Error handlers (must come last)
// ---------------------------------------------------------------------------

app.use(notFound);
app.use(errorHandler);

// ---------------------------------------------------------------------------
// Periodic check scheduling (BullMQ job enqueuing)
// ---------------------------------------------------------------------------

let schedulerIntervals = [];

async function scheduleChecks() {
  let getQueue;
  try {
    ({ getQueue } = require('./queues'));
  } catch (err) {
    logger.warn('[Scheduler] Queue module unavailable, skipping scheduling', {
      error: err.message,
    });
    return;
  }

  const { query } = require('./db/connection');

  async function enqueueForAllStores(queueName, jobPrefix, intervalKey) {
    try {
      const stores = await query('SELECT id, domain FROM stores WHERE active = 1');
      const queue = getQueue(queueName);

      for (const store of stores) {
        await queue.add(
          `${jobPrefix}-${store.id}`,
          { storeId: store.id, domain: store.domain },
          {
            jobId: `${jobPrefix}-${store.id}-${Math.floor(Date.now() / config.checks[intervalKey])}`,
            attempts: config.checks.maxRetries,
            backoff: { type: 'exponential', delay: config.checks.retryDelayMs },
          }
        );
      }

      logger.debug(`[Scheduler] ${queueName} jobs enqueued for ${stores.length} stores`);
    } catch (err) {
      logger.error(`[Scheduler] Failed to enqueue ${queueName} jobs`, { error: err.message });
    }
  }

  // Synthetic tests every 5 minutes
  const syntheticId = setInterval(
    () => enqueueForAllStores('syntheticTest', 'synthetic', 'syntheticIntervalMs'),
    config.checks.syntheticIntervalMs
  );

  // Shopify scans every 15 minutes
  const shopifyId = setInterval(
    () => enqueueForAllStores('shopifyScan', 'shopify-scan', 'shopifyScanIntervalMs'),
    config.checks.shopifyScanIntervalMs
  );

  schedulerIntervals = [syntheticId, shopifyId];

  // Immediately enqueue on startup
  await enqueueForAllStores('syntheticTest', 'synthetic', 'syntheticIntervalMs');
  await enqueueForAllStores('shopifyScan', 'shopify-scan', 'shopifyScanIntervalMs');

  logger.info('[Scheduler] Periodic checks scheduled', {
    syntheticIntervalMin: config.checks.syntheticIntervalMs / 60000,
    shopifyScanIntervalMin: config.checks.shopifyScanIntervalMs / 60000,
  });
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

let server;

async function start() {
  // 1. Verify DB
  try {
    await testConnection();
    logger.info('[App] MySQL connection OK');
  } catch (err) {
    logger.error('[App] Cannot connect to MySQL. Exiting.', { error: err.message });
    process.exit(1);
  }

  // 2. Start HTTP server
  const port = config.server.port;
  server = app.listen(port, () => {
    logger.info(`[App] Pulse backend listening on port ${port}`, {
      env: config.server.env,
      port,
    });
  });

  server.on('error', (err) => {
    logger.error('[App] HTTP server error', { error: err.message });
    process.exit(1);
  });

  // 3. Schedule checks (non-blocking — failures are logged, not fatal)
  scheduleChecks().catch((err) => {
    logger.warn('[App] Scheduler failed to start', { error: err.message });
  });
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

async function shutdown(signal) {
  logger.info(`[App] Received ${signal}. Shutting down gracefully...`);

  // Stop schedulers
  schedulerIntervals.forEach(clearInterval);

  // Close queues
  try {
    const { closeAll } = require('./queues');
    await closeAll();
  } catch { /* queue might not be initialised */ }

  // Close HTTP server (stop accepting new connections)
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    logger.info('[App] HTTP server closed');
  }

  // Close DB pool
  try {
    const { getPool } = require('./db/connection');
    await getPool().end();
    logger.info('[App] DB pool closed');
  } catch { /* pool might not exist */ }

  logger.info('[App] Shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason, promise) => {
  logger.error('[App] Unhandled promise rejection', {
    reason: reason?.message || reason,
    promise,
  });
});

process.on('uncaughtException', (err) => {
  logger.error('[App] Uncaught exception', { error: err.message, stack: err.stack });
  process.exit(1);
});

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

start();

module.exports = app; // for testing
