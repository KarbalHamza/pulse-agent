/**
 * Webhooks router
 *
 * POST /webhooks/shopify/:storeId
 *   Receives Shopify webhook events, validates HMAC signature,
 *   persists to webhook_events table, and enqueues a processing job.
 *
 * Shopify sends the HMAC in the X-Shopify-Hmac-Sha256 header.
 * We must read the raw body (before JSON parsing) to verify it.
 */

const express = require('express');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { param, validationResult } = require('express-validator');

const { query: db } = require('../../db/connection');
const { asyncHandler, createError } = require('../middleware/errorHandler');
const logger = require('../../utils/logger');

const router = express.Router();

function validate(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const err = new Error('Validation failed');
    err.statusCode = 422;
    err.errors = errors.array();
    return next(err);
  }
  next();
}

// ---------------------------------------------------------------------------
// HMAC verification
// ---------------------------------------------------------------------------

/**
 * Verify the X-Shopify-Hmac-Sha256 header against the raw request body.
 * @param {Buffer} rawBody     - Raw request body bytes
 * @param {string} hmacHeader  - Value of X-Shopify-Hmac-Sha256 header
 * @param {string} secret      - The store's webhook secret (access_token used as fallback)
 * @returns {boolean}
 */
function verifyShopifyHmac(rawBody, hmacHeader, secret) {
  if (!hmacHeader || !secret) return false;

  const digest = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('base64');

  // Constant-time comparison to prevent timing attacks
  try {
    return crypto.timingSafeEqual(
      Buffer.from(digest),
      Buffer.from(hmacHeader)
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// POST /webhooks/shopify/:storeId
// ---------------------------------------------------------------------------

router.post(
  '/shopify/:storeId',
  // Parse raw body BEFORE express.json() for HMAC verification
  express.raw({ type: 'application/json', limit: '1mb' }),
  [param('storeId').isUUID().withMessage('storeId must be a UUID')],
  validate,
  asyncHandler(async (req, res) => {
    const { storeId } = req.params;
    const topic = req.headers['x-shopify-topic'] || 'unknown';
    const hmacHeader = req.headers['x-shopify-hmac-sha256'];
    const shopDomain = req.headers['x-shopify-shop-domain'];

    // raw body is a Buffer when express.raw() is used
    const rawBody = req.body;
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      throw createError('Empty or non-raw body', 400, 'EMPTY_BODY');
    }

    // Lookup store
    const [store] = await db(
      'SELECT id, domain, access_token, active FROM stores WHERE id = ?',
      [storeId]
    );

    if (!store) {
      // Return 200 to Shopify even if store not found (avoid retry storms)
      logger.warn('[Webhooks] Received webhook for unknown store', { storeId, topic });
      return res.status(200).json({ received: true });
    }

    if (!store.active) {
      return res.status(200).json({ received: true, note: 'store inactive' });
    }

    // Optional domain validation
    if (shopDomain && store.domain !== shopDomain) {
      logger.warn('[Webhooks] Domain mismatch', {
        storeId,
        expected: store.domain,
        received: shopDomain,
      });
      // Don't reject — log and continue (Shopify domain can vary in staging)
    }

    // HMAC verification
    // Shopify recommends using the client secret; we use access_token as a fallback
    // In production you'd store a separate webhook_secret per store.
    const secret = process.env.SHOPIFY_WEBHOOK_SECRET || store.access_token;
    const hmacValid = verifyShopifyHmac(rawBody, hmacHeader, secret);

    if (!hmacValid) {
      logger.warn('[Webhooks] HMAC verification failed', {
        storeId,
        topic,
        hmacProvided: !!hmacHeader,
      });
      // Per Shopify docs: respond 401 for failed HMAC so they don't retry
      return res.status(401).json({ success: false, error: 'HMAC verification failed' });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw createError('Invalid JSON payload', 400, 'INVALID_JSON');
    }

    // Persist the event
    const eventId = uuidv4();
    await db(
      `INSERT INTO webhook_events (id, store_id, topic, payload, hmac, processed, received_at)
       VALUES (?, ?, ?, ?, ?, 0, NOW())`,
      [eventId, storeId, topic, JSON.stringify(payload), hmacHeader]
    );

    logger.info('[Webhooks] Event received and persisted', {
      eventId,
      storeId,
      topic,
      domain: store.domain,
    });

    // Enqueue processing job (gracefully degrade if queue is down)
    try {
      const { getQueue } = require('../../queues');
      const q = getQueue('webhookProcess');
      await q.add(
        `webhook-${topic}`,
        {
          eventId,
          storeId,
          topic,
          domain: store.domain,
        },
        { attempts: 3, backoff: { type: 'exponential', delay: 3000 } }
      );
    } catch (queueErr) {
      logger.warn('[Webhooks] Could not enqueue webhook processing job', {
        eventId,
        error: queueErr.message,
      });
      // Mark for later processing — a sweep job can pick up unprocessed=0 rows
    }

    // Shopify requires a 200 response within 5s
    res.status(200).json({ received: true, eventId });
  })
);

// ---------------------------------------------------------------------------
// GET /webhooks/shopify/events  — list recent webhook events (internal use)
// ---------------------------------------------------------------------------

router.get(
  '/shopify/events',
  asyncHandler(async (req, res) => {
    const storeId = req.query.store_id;
    const topic = req.query.topic;
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = (Math.max(parseInt(req.query.page) || 1, 1) - 1) * limit;

    const conditions = [];
    const params = [];

    if (storeId) { conditions.push('store_id = ?'); params.push(storeId); }
    if (topic) { conditions.push('topic = ?'); params.push(topic); }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const [countRow] = await db(
      `SELECT COUNT(*) AS total FROM webhook_events ${where}`,
      params
    );

    const rows = await db(
      `SELECT id, store_id, topic, processed, received_at
       FROM webhook_events ${where}
       ORDER BY received_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    res.json({
      success: true,
      data: rows,
      pagination: {
        total: countRow.total,
        limit,
        pages: Math.ceil(countRow.total / limit),
      },
    });
  })
);

module.exports = router;
