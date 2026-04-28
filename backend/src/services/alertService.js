/**
 * Alert Service
 *
 * Responsibilities:
 *  1. Deduplicate alerts via fingerprint + cooldown window (DB-backed)
 *  2. Send Slack messages with Block Kit formatting
 *  3. Send HTML emails via Nodemailer
 *  4. Persist alert records to DB
 */

const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { WebClient } = require('@slack/web-api');
const { v4: uuidv4 } = require('uuid');

const config = require('../config');
const { query } = require('../db/connection');
const logger = require('../utils/logger');

// Severity → Slack attachment color
const SEVERITY_COLOR = {
  critical: '#e53e3e', // red
  warning: '#dd6b20',  // orange
  info: '#3182ce',     // blue
};

// Severity → emoji
const SEVERITY_EMOJI = {
  critical: ':red_circle:',
  warning: ':large_yellow_circle:',
  info: ':large_blue_circle:',
};

class AlertService {
  constructor() {
    // Lazy-init Slack client
    this._slack = config.slack.botToken
      ? new WebClient(config.slack.botToken)
      : null;

    // Lazy-init nodemailer transport
    this._mailer = null;
  }

  _getMailer() {
    if (!this._mailer) {
      this._mailer = nodemailer.createTransport({
        host: config.email.host,
        port: config.email.port,
        secure: config.email.port === 465,
        auth: {
          user: config.email.user,
          pass: config.email.pass,
        },
        tls: { rejectUnauthorized: false },
      });
    }
    return this._mailer;
  }

  // ---------------------------------------------------------------------------
  // Deduplication
  // ---------------------------------------------------------------------------

  /**
   * Returns true if an alert for this fingerprint was already sent within the
   * cooldown window, meaning we should suppress this one.
   */
  async _isCoolingDown(storeId, fingerprint) {
    const cooldownMs = config.alerting.cooldownMs;
    const cutoff = new Date(Date.now() - cooldownMs);

    const rows = await query(
      `SELECT id FROM alerts
       WHERE store_id = ?
         AND JSON_EXTRACT(payload, '$.fingerprint') = ?
         AND status = 'sent'
         AND sent_at >= ?
       LIMIT 1`,
      [storeId, fingerprint, cutoff]
    );

    return rows.length > 0;
  }

  // ---------------------------------------------------------------------------
  // Main dispatch
  // ---------------------------------------------------------------------------

  /**
   * Send an alert for an issue.
   *
   * @param {object} issue   - Row from issues table (or equivalent shape)
   * @param {object} store   - Row from stores table
   * @param {string[]} [channels] - ['slack', 'email']. Defaults to both.
   */
  async sendAlert(issue, store, channels = ['slack', 'email']) {
    const fingerprint = issue.fingerprint || this._buildFingerprint(issue);

    // Deduplication check
    const suppressed = await this._isCoolingDown(store.id, fingerprint);
    if (suppressed) {
      logger.info('[AlertService] Alert suppressed (cooldown)', {
        storeId: store.id,
        fingerprint,
        issueId: issue.id,
      });
      return { suppressed: true };
    }

    const results = {};

    for (const channel of channels) {
      const alertId = uuidv4();

      // Create pending alert record
      await query(
        `INSERT INTO alerts (id, store_id, issue_id, channel, status, payload, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, NOW())`,
        [
          alertId,
          store.id,
          issue.id,
          channel,
          JSON.stringify({ fingerprint, issueId: issue.id }),
        ]
      );

      try {
        let sendResult;
        if (channel === 'slack') {
          sendResult = await this._sendSlack(issue, store);
        } else if (channel === 'email') {
          sendResult = await this._sendEmail(issue, store);
        } else {
          logger.warn('[AlertService] Unknown channel', { channel });
          continue;
        }

        await query(
          `UPDATE alerts SET status='sent', sent_at=NOW() WHERE id=?`,
          [alertId]
        );

        results[channel] = { success: true, data: sendResult };
        logger.info('[AlertService] Alert sent', {
          channel,
          storeId: store.id,
          issueId: issue.id,
          severity: issue.severity,
        });
      } catch (err) {
        await query(
          `UPDATE alerts SET status='failed', error=? WHERE id=?`,
          [err.message.substring(0, 500), alertId]
        );

        results[channel] = { success: false, error: err.message };
        logger.error('[AlertService] Failed to send alert', {
          channel,
          storeId: store.id,
          issueId: issue.id,
          error: err.message,
        });
      }
    }

    return { suppressed: false, results };
  }

  // ---------------------------------------------------------------------------
  // Slack
  // ---------------------------------------------------------------------------

  async _sendSlack(issue, store) {
    if (!this._slack) {
      throw new Error('Slack not configured (missing SLACK_BOT_TOKEN)');
    }

    const channelId = config.slack.channelId;
    if (!channelId) {
      throw new Error('Slack not configured (missing SLACK_CHANNEL_ID)');
    }

    const color = SEVERITY_COLOR[issue.severity] || '#718096';
    const emoji = SEVERITY_EMOJI[issue.severity] || ':white_circle:';
    const severityLabel = (issue.severity || 'info').toUpperCase();

    const blocks = [
      {
        type: 'header',
        text: {
          type: 'plain_text',
          text: `${emoji} [${severityLabel}] ${issue.title}`,
          emoji: true,
        },
      },
      {
        type: 'section',
        fields: [
          {
            type: 'mrkdwn',
            text: `*Store:*\n${store.name} (${store.domain})`,
          },
          {
            type: 'mrkdwn',
            text: `*Type:*\n${issue.type}`,
          },
          {
            type: 'mrkdwn',
            text: `*Severity:*\n${severityLabel}`,
          },
          {
            type: 'mrkdwn',
            text: `*First Seen:*\n${new Date(issue.first_seen || Date.now()).toISOString()}`,
          },
        ],
      },
    ];

    if (issue.description) {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Description:*\n${issue.description}`,
        },
      });
    }

    if (issue.cause) {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: `*Root Cause:*\n${issue.cause}` },
      });
    }

    if (issue.fix_suggestion) {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: `*Fix Suggestion:*\n${issue.fix_suggestion}` },
      });
    }

    if (issue.url) {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: `*URL:*\n<${issue.url}|${issue.url}>` },
      });
    }

    if (issue.impact) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `*Impact:* ${issue.impact}` }],
      });
    }

    blocks.push({ type: 'divider' });

    const result = await this._slack.chat.postMessage({
      channel: channelId,
      text: `[${severityLabel}] ${issue.title} — ${store.name}`, // fallback text
      attachments: [
        {
          color,
          blocks,
          fallback: `${severityLabel}: ${issue.title}`,
        },
      ],
    });

    return { ts: result.ts, channel: result.channel };
  }

  // ---------------------------------------------------------------------------
  // Email
  // ---------------------------------------------------------------------------

  async _sendEmail(issue, store) {
    const mailer = this._getMailer();
    const severityLabel = (issue.severity || 'info').toUpperCase();
    const color = SEVERITY_COLOR[issue.severity] || '#718096';

    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>Pulse Alert</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f7fafc; margin: 0; padding: 0; }
    .container { max-width: 600px; margin: 32px auto; background: #fff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 8px rgba(0,0,0,.08); }
    .header { background: ${color}; color: #fff; padding: 24px 32px; }
    .header h1 { margin: 0; font-size: 20px; font-weight: 700; }
    .header p { margin: 4px 0 0; font-size: 14px; opacity: .85; }
    .body { padding: 24px 32px; }
    .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 20px; }
    .meta-item label { display: block; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; color: #718096; margin-bottom: 2px; }
    .meta-item span { font-size: 14px; color: #2d3748; }
    .section { margin-bottom: 20px; }
    .section h3 { font-size: 13px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; color: #718096; margin: 0 0 6px; }
    .section p { font-size: 14px; color: #2d3748; margin: 0; line-height: 1.6; }
    .fix-box { background: #f0fff4; border-left: 4px solid #38a169; padding: 12px 16px; border-radius: 4px; }
    .footer { background: #f7fafc; padding: 16px 32px; font-size: 12px; color: #a0aec0; text-align: center; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>${severityLabel}: ${this._escapeHtml(issue.title)}</h1>
      <p>${store.name} &mdash; ${store.domain}</p>
    </div>
    <div class="body">
      <div class="meta-grid">
        <div class="meta-item">
          <label>Issue Type</label>
          <span>${this._escapeHtml(issue.type)}</span>
        </div>
        <div class="meta-item">
          <label>Severity</label>
          <span>${severityLabel}</span>
        </div>
        <div class="meta-item">
          <label>First Seen</label>
          <span>${new Date(issue.first_seen || Date.now()).toUTCString()}</span>
        </div>
        <div class="meta-item">
          <label>Occurrences</label>
          <span>${issue.occurrence_count || 1}</span>
        </div>
      </div>

      ${issue.description ? `
      <div class="section">
        <h3>Description</h3>
        <p>${this._escapeHtml(issue.description)}</p>
      </div>` : ''}

      ${issue.cause ? `
      <div class="section">
        <h3>Root Cause</h3>
        <p>${this._escapeHtml(issue.cause)}</p>
      </div>` : ''}

      ${issue.fix_suggestion ? `
      <div class="section">
        <h3>Fix Suggestion</h3>
        <div class="fix-box">
          <p>${this._escapeHtml(issue.fix_suggestion)}</p>
        </div>
      </div>` : ''}

      ${issue.impact ? `
      <div class="section">
        <h3>Business Impact</h3>
        <p>${this._escapeHtml(issue.impact)}</p>
      </div>` : ''}

      ${issue.url ? `
      <div class="section">
        <h3>Affected URL</h3>
        <p><a href="${this._escapeHtml(issue.url)}">${this._escapeHtml(issue.url)}</a></p>
      </div>` : ''}
    </div>
    <div class="footer">
      Pulse AI Monitoring &mdash; Issue ID: ${issue.id}
    </div>
  </div>
</body>
</html>`;

    const info = await mailer.sendMail({
      from: config.email.from,
      to: config.email.to,
      subject: `[Pulse ${severityLabel}] ${issue.title} — ${store.name}`,
      html,
      text: this._buildPlainText(issue, store),
    });

    return { messageId: info.messageId };
  }

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  _buildFingerprint(issue) {
    const raw = `${issue.type}:${issue.store_id}:${issue.title}`;
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  _escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  _buildPlainText(issue, store) {
    const lines = [
      `PULSE ALERT — ${(issue.severity || '').toUpperCase()}`,
      `Store: ${store.name} (${store.domain})`,
      `Type:  ${issue.type}`,
      `Title: ${issue.title}`,
      '',
    ];
    if (issue.description) lines.push(`Description:\n${issue.description}\n`);
    if (issue.cause) lines.push(`Root Cause:\n${issue.cause}\n`);
    if (issue.fix_suggestion) lines.push(`Fix Suggestion:\n${issue.fix_suggestion}\n`);
    if (issue.impact) lines.push(`Impact:\n${issue.impact}\n`);
    if (issue.url) lines.push(`Affected URL: ${issue.url}`);
    lines.push(`\nIssue ID: ${issue.id}`);
    return lines.join('\n');
  }
}

module.exports = new AlertService();
