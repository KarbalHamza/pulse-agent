/**
 * Checks router
 *
 * GET /checks         – list check history (filterable)
 * GET /checks/stats   – aggregated stats per store
 * GET /checks/:id     – get a single check with full result
 */

const express = require('express');
const { param, query, validationResult } = require('express-validator');

const { query: db } = require('../../db/connection');
const { asyncHandler, createError } = require('../middleware/errorHandler');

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
// GET /checks/stats  — MUST be declared before /:id to avoid routing conflict
// ---------------------------------------------------------------------------

router.get(
  '/stats',
  [
    query('store_id').optional().isUUID(),
    query('hours').optional().isInt({ min: 1, max: 720 }).toInt(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const hours = req.query.hours || 24;
    const params = [hours];
    let storeFilter = '';

    if (req.query.store_id) {
      storeFilter = 'AND c.store_id = ?';
      params.push(req.query.store_id);
    }

    // Per-store, per-type pass/fail rates
    const summary = await db(
      `SELECT
         c.store_id,
         s.name AS store_name,
         s.domain,
         c.type,
         COUNT(*)                                          AS total,
         SUM(c.status = 'passed')                         AS passed,
         SUM(c.status = 'failed')                         AS failed,
         SUM(c.status = 'error')                          AS errors,
         ROUND(AVG(c.duration_ms), 0)                     AS avg_duration_ms,
         MAX(c.duration_ms)                               AS max_duration_ms,
         MIN(CASE WHEN c.status='passed' THEN c.duration_ms END) AS min_pass_ms
       FROM checks c
       INNER JOIN stores s ON s.id = c.store_id
       WHERE c.created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
         ${storeFilter}
       GROUP BY c.store_id, c.type
       ORDER BY s.name, c.type`,
      params
    );

    // Overall counts
    const [totals] = await db(
      `SELECT
         COUNT(*) AS total,
         SUM(status = 'passed') AS passed,
         SUM(status = 'failed') AS failed,
         SUM(status = 'error')  AS errors,
         ROUND(AVG(duration_ms), 0) AS avg_duration_ms
       FROM checks
       WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
         ${storeFilter.replace('c.store_id', 'store_id')}`,
      params
    );

    res.json({
      success: true,
      data: {
        window: { hours },
        totals,
        byStoreAndType: summary,
      },
    });
  })
);

// ---------------------------------------------------------------------------
// GET /checks  — list check history
// ---------------------------------------------------------------------------

router.get(
  '/',
  [
    query('store_id').optional().isUUID(),
    query('type').optional().isIn(['synthetic', 'shopify_scan', 'frontend_error', 'webhook']),
    query('status').optional().isIn(['pending', 'running', 'passed', 'failed', 'error']),
    query('from').optional().isISO8601(),
    query('to').optional().isISO8601(),
    query('page').optional().isInt({ min: 1 }).toInt(),
    query('limit').optional().isInt({ min: 1, max: 200 }).toInt(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const page = req.query.page || 1;
    const limit = req.query.limit || 50;
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    if (req.query.store_id) {
      conditions.push('c.store_id = ?');
      params.push(req.query.store_id);
    }
    if (req.query.type) {
      conditions.push('c.type = ?');
      params.push(req.query.type);
    }
    if (req.query.status) {
      conditions.push('c.status = ?');
      params.push(req.query.status);
    }
    if (req.query.from) {
      conditions.push('c.created_at >= ?');
      params.push(new Date(req.query.from));
    }
    if (req.query.to) {
      conditions.push('c.created_at <= ?');
      params.push(new Date(req.query.to));
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const [countRow] = await db(
      `SELECT COUNT(*) AS total FROM checks c ${where}`,
      params
    );

    // Omit large 'result' JSON in list view — use GET /:id for full payload
    const rows = await db(
      `SELECT
         c.id, c.store_id, c.type, c.status,
         c.started_at, c.finished_at, c.duration_ms,
         c.error, c.created_at,
         s.name AS store_name, s.domain
       FROM checks c
       INNER JOIN stores s ON s.id = c.store_id
       ${where}
       ORDER BY c.created_at DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    res.json({
      success: true,
      data: rows,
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
// GET /checks/:id  — full check detail including result JSON
// ---------------------------------------------------------------------------

router.get(
  '/:id',
  [param('id').isUUID()],
  validate,
  asyncHandler(async (req, res) => {
    const [row] = await db(
      `SELECT
         c.*,
         s.name AS store_name, s.domain
       FROM checks c
       INNER JOIN stores s ON s.id = c.store_id
       WHERE c.id = ?`,
      [req.params.id]
    );

    if (!row) throw createError('Check not found', 404, 'NOT_FOUND');

    // Parse JSON blobs
    if (row.result && typeof row.result === 'string') {
      try { row.result = JSON.parse(row.result); } catch { /* leave */ }
    }

    // Fetch issues linked to this check
    const issues = await db(
      `SELECT id, type, severity, title, status, first_seen, occurrence_count
       FROM issues WHERE check_id = ?`,
      [req.params.id]
    );

    res.json({
      success: true,
      data: { ...row, issues },
    });
  })
);

module.exports = router;
