/**
 * Stores router
 *
 * POST   /stores              – register a new store
 * GET    /stores              – list all stores
 * GET    /stores/:id          – get store details
 * PUT    /stores/:id          – update store config
 * DELETE /stores/:id          – deactivate store
 * POST   /stores/:id/check    – trigger a manual check (enqueues job)
 */

const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const { v4: uuidv4 } = require('uuid');

const { query: db } = require('../../db/connection');
const { asyncHandler, createError } = require('../middleware/errorHandler');
const logger = require('../../utils/logger');

const router = express.Router();

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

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
// POST /stores  — register new store
// ---------------------------------------------------------------------------

router.post(
  '/',
  [
    body('name').trim().notEmpty().withMessage('name is required'),
    body('domain')
      .trim()
      .notEmpty()
      .withMessage('domain is required')
      .matches(/^[a-z0-9-]+\.myshopify\.com$/)
      .withMessage('domain must be a valid myshopify.com domain'),
    body('access_token').trim().notEmpty().withMessage('access_token is required'),
    body('plan')
      .optional()
      .isIn(['starter', 'growth', 'enterprise'])
      .withMessage('plan must be starter | growth | enterprise'),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { name, domain, access_token, plan = 'starter', config: storeConfig } = req.body;

    // Check uniqueness
    const existing = await db('SELECT id FROM stores WHERE domain = ?', [domain]);
    if (existing.length) {
      throw createError(`A store with domain ${domain} already exists`, 409, 'DUPLICATE_DOMAIN');
    }

    const id = uuidv4();
    await db(
      `INSERT INTO stores (id, name, domain, access_token, plan, active, config)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
      [id, name, domain, access_token, plan, storeConfig ? JSON.stringify(storeConfig) : null]
    );

    const [store] = await db('SELECT * FROM stores WHERE id = ?', [id]);

    logger.info('[Stores] Store registered', { id, domain });

    res.status(201).json({ success: true, data: sanitizeStore(store) });
  })
);

// ---------------------------------------------------------------------------
// GET /stores  — list all stores
// ---------------------------------------------------------------------------

router.get(
  '/',
  [
    query('active').optional().isBoolean().withMessage('active must be boolean'),
    query('plan').optional().isIn(['starter', 'growth', 'enterprise']),
    query('page').optional().isInt({ min: 1 }).toInt(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const page = req.query.page || 1;
    const limit = req.query.limit || 20;
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    if (req.query.active !== undefined) {
      conditions.push('active = ?');
      params.push(req.query.active === 'true' ? 1 : 0);
    }
    if (req.query.plan) {
      conditions.push('plan = ?');
      params.push(req.query.plan);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const [countRow] = await db(`SELECT COUNT(*) AS total FROM stores ${where}`, params);
    const stores = await db(
      `SELECT * FROM stores ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    res.json({
      success: true,
      data: stores.map(sanitizeStore),
      pagination: {
        total: countRow.total,
        page,
        limit,
        pages: Math.ceil(countRow.total / limit),
      },
    });
  })
);

// ---------------------------------------------------------------------------
// GET /stores/:id  — get store details + recent check summary
// ---------------------------------------------------------------------------

router.get(
  '/:id',
  [param('id').isUUID().withMessage('id must be a valid UUID')],
  validate,
  asyncHandler(async (req, res) => {
    const [store] = await db('SELECT * FROM stores WHERE id = ?', [req.params.id]);
    if (!store) throw createError('Store not found', 404, 'NOT_FOUND');

    // Recent check counts by status
    const checkStats = await db(
      `SELECT type, status, COUNT(*) AS count
       FROM checks
       WHERE store_id = ?
         AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
       GROUP BY type, status`,
      [req.params.id]
    );

    // Open issue count by severity
    const issueStats = await db(
      `SELECT severity, COUNT(*) AS count
       FROM issues
       WHERE store_id = ? AND status = 'open'
       GROUP BY severity`,
      [req.params.id]
    );

    res.json({
      success: true,
      data: {
        ...sanitizeStore(store),
        checkStats,
        openIssues: issueStats,
      },
    });
  })
);

// ---------------------------------------------------------------------------
// PUT /stores/:id  — update store config / plan / name
// ---------------------------------------------------------------------------

router.put(
  '/:id',
  [
    param('id').isUUID(),
    body('name').optional().trim().notEmpty(),
    body('plan').optional().isIn(['starter', 'growth', 'enterprise']),
    body('access_token').optional().trim().notEmpty(),
    body('config').optional().isObject(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const [store] = await db('SELECT id FROM stores WHERE id = ?', [req.params.id]);
    if (!store) throw createError('Store not found', 404, 'NOT_FOUND');

    const allowed = ['name', 'plan', 'access_token'];
    const updates = [];
    const params = [];

    for (const field of allowed) {
      if (req.body[field] !== undefined) {
        updates.push(`${field} = ?`);
        params.push(req.body[field]);
      }
    }

    if (req.body.config !== undefined) {
      updates.push('config = ?');
      params.push(JSON.stringify(req.body.config));
    }

    if (!updates.length) {
      throw createError('No updatable fields provided', 400, 'NO_UPDATES');
    }

    params.push(req.params.id);
    await db(`UPDATE stores SET ${updates.join(', ')} WHERE id = ?`, params);

    const [updated] = await db('SELECT * FROM stores WHERE id = ?', [req.params.id]);

    logger.info('[Stores] Store updated', { id: req.params.id });
    res.json({ success: true, data: sanitizeStore(updated) });
  })
);

// ---------------------------------------------------------------------------
// DELETE /stores/:id  — soft-delete (deactivate)
// ---------------------------------------------------------------------------

router.delete(
  '/:id',
  [param('id').isUUID()],
  validate,
  asyncHandler(async (req, res) => {
    const [store] = await db('SELECT id FROM stores WHERE id = ?', [req.params.id]);
    if (!store) throw createError('Store not found', 404, 'NOT_FOUND');

    await db('UPDATE stores SET active = 0 WHERE id = ?', [req.params.id]);

    logger.info('[Stores] Store deactivated', { id: req.params.id });
    res.json({ success: true, message: 'Store deactivated' });
  })
);

// ---------------------------------------------------------------------------
// POST /stores/:id/check  — manually trigger checks
// ---------------------------------------------------------------------------

router.post(
  '/:id/check',
  [
    param('id').isUUID(),
    body('types')
      .optional()
      .isArray()
      .withMessage('types must be an array')
      .custom((arr) => arr.every((t) => ['synthetic', 'shopify_scan'].includes(t)))
      .withMessage('valid types: synthetic, shopify_scan'),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const [store] = await db('SELECT * FROM stores WHERE id = ? AND active = 1', [req.params.id]);
    if (!store) throw createError('Active store not found', 404, 'NOT_FOUND');

    const types = req.body.types || ['synthetic', 'shopify_scan'];

    // Try to get the queue — gracefully degrade if Redis is unavailable
    let enqueued = [];
    try {
      const { getQueue } = require('../../queues');
      for (const type of types) {
        const queueName = type === 'synthetic' ? 'syntheticTest' : 'shopifyScan';
        const q = getQueue(queueName);
        const job = await q.add(
          `manual-${type}`,
          { storeId: store.id, domain: store.domain, manual: true },
          { priority: 1, attempts: 3 }
        );
        enqueued.push({ type, jobId: job.id });
      }
    } catch (queueErr) {
      logger.warn('[Stores] Could not enqueue job (queue unavailable)', {
        storeId: store.id,
        error: queueErr.message,
      });
      // Still respond with a partial success so the client knows the request was received
      return res.status(202).json({
        success: true,
        message: 'Check requested (queue unavailable — will retry on next scheduled run)',
        data: { storeId: store.id, types, enqueued: [] },
      });
    }

    logger.info('[Stores] Manual check enqueued', { storeId: store.id, enqueued });
    res.status(202).json({
      success: true,
      message: 'Check jobs enqueued',
      data: { storeId: store.id, enqueued },
    });
  })
);

// ---------------------------------------------------------------------------
// Helper — strip sensitive fields from store row
// ---------------------------------------------------------------------------

function sanitizeStore(store) {
  const { access_token, ...safe } = store; // eslint-disable-line no-unused-vars
  if (safe.config && typeof safe.config === 'string') {
    try { safe.config = JSON.parse(safe.config); } catch { /* leave as string */ }
  }
  return safe;
}

module.exports = router;
