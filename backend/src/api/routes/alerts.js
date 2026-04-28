/**
 * Alerts router
 *
 * GET  /alerts              – list alerts (filterable)
 * GET  /alerts/:id          – get alert detail
 * PUT  /alerts/:id/acknowledge  – mark issue as acknowledged
 */

const express = require('express');
const { param, query, validationResult } = require('express-validator');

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
// GET /alerts
// ---------------------------------------------------------------------------

router.get(
  '/',
  [
    query('store_id').optional().isUUID(),
    query('severity').optional().isIn(['critical', 'warning', 'info']),
    query('status').optional().isIn(['open', 'acknowledged', 'resolved']),
    query('channel').optional().isIn(['slack', 'email', 'webhook']),
    query('from').optional().isISO8601().withMessage('from must be ISO8601 date'),
    query('to').optional().isISO8601().withMessage('to must be ISO8601 date'),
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

    // Join issues to get severity / status / type info
    let baseQuery = `
      SELECT
        a.id,
        a.store_id,
        a.issue_id,
        a.channel,
        a.status        AS alert_status,
        a.sent_at,
        a.error         AS alert_error,
        a.created_at,
        i.severity,
        i.type          AS issue_type,
        i.title,
        i.status        AS issue_status,
        i.first_seen,
        i.last_seen,
        i.occurrence_count,
        s.name          AS store_name,
        s.domain        AS store_domain
      FROM alerts a
      INNER JOIN issues  i ON i.id = a.issue_id
      INNER JOIN stores  s ON s.id = a.store_id
    `;

    if (req.query.store_id) {
      conditions.push('a.store_id = ?');
      params.push(req.query.store_id);
    }
    if (req.query.severity) {
      conditions.push('i.severity = ?');
      params.push(req.query.severity);
    }
    if (req.query.status) {
      conditions.push('i.status = ?');
      params.push(req.query.status);
    }
    if (req.query.channel) {
      conditions.push('a.channel = ?');
      params.push(req.query.channel);
    }
    if (req.query.from) {
      conditions.push('a.created_at >= ?');
      params.push(new Date(req.query.from));
    }
    if (req.query.to) {
      conditions.push('a.created_at <= ?');
      params.push(new Date(req.query.to));
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const [countRow] = await db(
      `SELECT COUNT(*) AS total FROM alerts a
       INNER JOIN issues i ON i.id = a.issue_id
       INNER JOIN stores s ON s.id = a.store_id ${where}`,
      params
    );

    const rows = await db(
      `${baseQuery} ${where} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`,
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
// GET /alerts/:id
// ---------------------------------------------------------------------------

router.get(
  '/:id',
  [param('id').isUUID()],
  validate,
  asyncHandler(async (req, res) => {
    const [row] = await db(
      `SELECT
         a.*,
         i.severity, i.type AS issue_type, i.title, i.description,
         i.cause, i.fix_suggestion, i.impact, i.url AS issue_url,
         i.status AS issue_status, i.first_seen, i.last_seen,
         i.occurrence_count, i.ai_analysis,
         s.name AS store_name, s.domain AS store_domain
       FROM alerts a
       INNER JOIN issues i ON i.id = a.issue_id
       INNER JOIN stores s ON s.id = a.store_id
       WHERE a.id = ?`,
      [req.params.id]
    );

    if (!row) throw createError('Alert not found', 404, 'NOT_FOUND');

    // Parse JSON blobs if stored as strings
    if (row.ai_analysis && typeof row.ai_analysis === 'string') {
      try { row.ai_analysis = JSON.parse(row.ai_analysis); } catch { /* leave */ }
    }
    if (row.payload && typeof row.payload === 'string') {
      try { row.payload = JSON.parse(row.payload); } catch { /* leave */ }
    }

    res.json({ success: true, data: row });
  })
);

// ---------------------------------------------------------------------------
// PUT /alerts/:id/acknowledge  — acknowledge the related issue
// ---------------------------------------------------------------------------

router.put(
  '/:id/acknowledge',
  [param('id').isUUID()],
  validate,
  asyncHandler(async (req, res) => {
    const [alert] = await db('SELECT id, issue_id FROM alerts WHERE id = ?', [req.params.id]);
    if (!alert) throw createError('Alert not found', 404, 'NOT_FOUND');

    await db(
      `UPDATE issues SET status = 'acknowledged' WHERE id = ? AND status = 'open'`,
      [alert.issue_id]
    );

    const [issue] = await db('SELECT id, status FROM issues WHERE id = ?', [alert.issue_id]);

    logger.info('[Alerts] Issue acknowledged', {
      alertId: req.params.id,
      issueId: alert.issue_id,
    });

    res.json({
      success: true,
      message: 'Issue acknowledged',
      data: { alertId: req.params.id, issueId: issue.id, status: issue.status },
    });
  })
);

module.exports = router;
