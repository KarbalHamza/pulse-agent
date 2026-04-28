'use strict';

const { WebClient } = require('@slack/web-api');
const nodemailer = require('nodemailer');

const ALERT_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes

const SEVERITY_EMOJI = {
  critical: '🔴',
  warning: '🟡',
  info: '🔵',
};

const SEVERITY_COLOR = {
  critical: '#FF0000',
  warning: '#FFA500',
  info: '#0000FF',
};

// Lazy-load Slack client so it only instantiates when token is available
let _slackClient = null;
function getSlackClient() {
  if (!_slackClient && process.env.SLACK_BOT_TOKEN) {
    _slackClient = new WebClient(process.env.SLACK_BOT_TOKEN);
  }
  return _slackClient;
}

// Lazy-load email transporter
let _emailTransporter = null;
function getEmailTransporter() {
  if (!_emailTransporter) {
    _emailTransporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: parseInt(process.env.SMTP_PORT || '587', 10),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }
  return _emailTransporter;
}

/**
 * Compute a fingerprint for dedup/cooldown.
 * Same store + same issue type = same fingerprint.
 */
function computeFingerprint(storeDomain, issueType) {
  return `${storeDomain}:${issueType}`;
}

/**
 * Check if an alert with this fingerprint was sent within the cooldown window.
 */
async function isOnCooldown(fingerprint) {
  try {
    const { Alert } = require("../db/connection")
    const since = new Date(Date.now() - ALERT_COOLDOWN_MS);
    const recent = await Alert.findOne({
      where: {
        fingerprint,
        sent_at: { [require('sequelize').Op.gte]: since },
        status: 'sent',
      },
      order: [['sent_at', 'DESC']],
    });
    return !!recent;
  } catch (err) {
    console.warn(`[alertDispatch] Cooldown check failed: ${err.message}`);
    return false;
  }
}

/**
 * Load store details from DB.
 */
async function loadStore(storeDomain) {
  try {
    const { Store } = require("../db/connection")
    return await Store.findOne({ where: { domain: storeDomain } });
  } catch (err) {
    console.warn(`[alertDispatch] Could not load store: ${err.message}`);
    return null;
  }
}

/**
 * Persist alert record to DB.
 */
async function saveAlertRecord(data) {
  try {
    const { Alert } = require("../db/connection")
    return await Alert.create(data);
  } catch (err) {
    console.warn(`[alertDispatch] Could not save alert record: ${err.message}`);
    return null;
  }
}

/**
 * Update alert record status.
 */
async function updateAlertStatus(alertId, status, error = null) {
  if (!alertId) return;
  try {
    const { Alert } = require("../db/connection")
    await Alert.update(
      { status, error_message: error, updated_at: new Date() },
      { where: { id: alertId } }
    );
  } catch (err) {
    console.warn(`[alertDispatch] Could not update alert ${alertId}: ${err.message}`);
  }
}

/**
 * Build Slack Block Kit message.
 */
function buildSlackBlocks(issue, analysis, store, checkId) {
  const { severity, storeDomain } = issue;
  const emoji = SEVERITY_EMOJI[severity] || '⚪';
  const storeUrl = store ? `https://${storeDomain}` : `https://${storeDomain}`;
  const storeName = store ? store.name || storeDomain : storeDomain;

  const blocks = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: `${emoji} ${severity.toUpperCase()} Alert — Pulse Monitor`,
        emoji: true,
      },
    },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Store:*\n<${storeUrl}|${storeName}>` },
        { type: 'mrkdwn', text: `*Severity:*\n${emoji} ${severity.charAt(0).toUpperCase() + severity.slice(1)}` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Issue:* ${issue.issue_type || 'Unknown Issue'}\n*Description:* ${analysis.impact || 'See details below'}`,
      },
    },
    { type: 'divider' },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Root Cause:*\n${analysis.root_cause || 'N/A'}` },
        { type: 'mrkdwn', text: `*Confidence:*\n${analysis.confidence ? (analysis.confidence * 100).toFixed(0) + '%' : 'N/A'}` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Fix Suggestion:*\n${analysis.fix_suggestion || 'Investigate manually.'}`,
      },
    },
    { type: 'divider' },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `Detected at: ${new Date().toISOString()} | Check ID: \`${checkId || 'N/A'}\` | Tags: ${(analysis.tags || []).join(', ')}`,
        },
      ],
    },
  ];

  return blocks;
}

/**
 * Build HTML email body.
 */
function buildEmailHtml(issue, analysis, store, checkId) {
  const { severity, storeDomain } = issue;
  const emoji = SEVERITY_EMOJI[severity] || '⚪';
  const color = SEVERITY_COLOR[severity] || '#888888';
  const storeName = store ? store.name || storeDomain : storeDomain;
  const storeUrl = `https://${storeDomain}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Pulse Alert — ${severity.toUpperCase()}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f5; margin: 0; padding: 20px; }
    .container { max-width: 600px; margin: 0 auto; background: #fff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 12px rgba(0,0,0,0.08); }
    .header { background: ${color}; color: #fff; padding: 24px 32px; }
    .header h1 { margin: 0; font-size: 22px; font-weight: 700; }
    .header p { margin: 4px 0 0; opacity: 0.85; font-size: 14px; }
    .body { padding: 32px; }
    .section { margin-bottom: 24px; }
    .section h3 { color: #374151; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 8px; }
    .section p { color: #1f2937; font-size: 15px; margin: 0; line-height: 1.6; }
    .meta { background: #f9fafb; border-radius: 6px; padding: 12px 16px; font-size: 12px; color: #6b7280; }
    .meta span { margin-right: 16px; }
    .tag { display: inline-block; background: #e5e7eb; border-radius: 4px; padding: 2px 8px; font-size: 11px; color: #374151; margin: 2px; }
    .footer { border-top: 1px solid #e5e7eb; padding: 20px 32px; font-size: 12px; color: #9ca3af; text-align: center; }
    a { color: ${color}; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>${emoji} ${severity.toUpperCase()} Alert</h1>
      <p>Pulse Monitor detected an issue on your Shopify store</p>
    </div>
    <div class="body">
      <div class="section">
        <h3>Store</h3>
        <p><a href="${storeUrl}">${storeName}</a> — <code>${storeDomain}</code></p>
      </div>
      <div class="section">
        <h3>Issue Type</h3>
        <p>${issue.issue_type || 'Unknown'}</p>
      </div>
      <div class="section">
        <h3>Impact</h3>
        <p>${analysis.impact || 'Unknown impact'}</p>
      </div>
      <div class="section">
        <h3>Root Cause</h3>
        <p>${analysis.root_cause || 'Not determined'}</p>
      </div>
      <div class="section">
        <h3>Fix Suggestion</h3>
        <p>${analysis.fix_suggestion || 'Investigate manually.'}</p>
      </div>
      ${
        analysis.tags && analysis.tags.length > 0
          ? `<div class="section"><h3>Tags</h3><p>${analysis.tags.map((t) => `<span class="tag">${t}</span>`).join('')}</p></div>`
          : ''
      }
      <div class="meta">
        <span>Detected: ${new Date().toISOString()}</span>
        <span>Check ID: ${checkId || 'N/A'}</span>
        <span>Confidence: ${analysis.confidence ? (analysis.confidence * 100).toFixed(0) + '%' : 'N/A'}</span>
      </div>
    </div>
    <div class="footer">
      This alert was sent by <strong>Pulse Monitor</strong>. To manage alert settings, visit your dashboard.
    </div>
  </div>
</body>
</html>`;
}

/**
 * Send Slack alert.
 */
async function sendSlackAlert(issue, analysis, store, checkId) {
  const slack = getSlackClient();
  if (!slack) {
    console.warn('[alertDispatch] Slack not configured (SLACK_BOT_TOKEN missing)');
    return false;
  }

  const channel = process.env.SLACK_ALERT_CHANNEL || '#alerts';
  const blocks = buildSlackBlocks(issue, analysis, store, checkId);

  await slack.chat.postMessage({
    channel,
    text: `${SEVERITY_EMOJI[issue.severity] || '⚪'} *${(issue.severity || '').toUpperCase()} Alert* for ${issue.storeDomain} — ${issue.issue_type}`,
    blocks,
  });

  return true;
}

/**
 * Send email alert.
 */
async function sendEmailAlert(issue, analysis, store, checkId) {
  const recipients = process.env.ALERT_EMAIL_TO;
  if (!recipients) {
    console.warn('[alertDispatch] Email alerts not configured (ALERT_EMAIL_TO missing)');
    return false;
  }

  const transporter = getEmailTransporter();
  const html = buildEmailHtml(issue, analysis, store, checkId);
  const storeName = store ? store.name || issue.storeDomain : issue.storeDomain;

  await transporter.sendMail({
    from: process.env.SMTP_FROM || `"Pulse Monitor" <alerts@pulse.app>`,
    to: recipients,
    subject: `${SEVERITY_EMOJI[issue.severity] || '⚪'} [${(issue.severity || '').toUpperCase()}] ${issue.issue_type} — ${storeName}`,
    html,
  });

  return true;
}

/**
 * Main alert dispatch processor.
 * Job data: { issueId, severity, storeDomain, analysisResult, originalIssue }
 */
async function processAlertDispatch(job) {
  const { issueId, severity, storeDomain, analysisResult, originalIssue } = job.data;
  const issueType = originalIssue?.issue_type || 'unknown';
  const checkId = issueId || job.id;

  console.log(`[alertDispatch] Processing alert for issue ${issueId} (${issueType}) on ${storeDomain}`);

  // Cooldown check
  const fingerprint = computeFingerprint(storeDomain, issueType);
  const onCooldown = await isOnCooldown(fingerprint);
  if (onCooldown) {
    console.log(`[alertDispatch] Skipping alert — fingerprint "${fingerprint}" is on cooldown (30 min)`);
    return { skipped: true, reason: 'cooldown', fingerprint };
  }

  // Load store
  const store = await loadStore(storeDomain);

  // Save alert record
  const alertRecord = await saveAlertRecord({
    issue_id: issueId,
    fingerprint,
    severity,
    store_domain: storeDomain,
    status: 'pending',
    sent_at: null,
    created_at: new Date(),
  });
  const alertId = alertRecord ? alertRecord.id : null;

  const results = { slack: false, email: false };
  const errors = [];

  // Send Slack
  try {
    results.slack = await sendSlackAlert({ severity, storeDomain, issue_type: issueType, ...originalIssue }, analysisResult, store, checkId);
  } catch (err) {
    console.error(`[alertDispatch] Slack send failed for issue ${issueId}: ${err.message}`);
    errors.push({ channel: 'slack', error: err.message });
  }

  // Send Email
  try {
    results.email = await sendEmailAlert({ severity, storeDomain, issue_type: issueType, ...originalIssue }, analysisResult, store, checkId);
  } catch (err) {
    console.error(`[alertDispatch] Email send failed for issue ${issueId}: ${err.message}`);
    errors.push({ channel: 'email', error: err.message });
  }

  const allFailed = !results.slack && !results.email;
  const status = allFailed ? 'failed' : 'sent';
  const errorSummary = errors.length > 0 ? errors.map((e) => `${e.channel}: ${e.error}`).join('; ') : null;

  // Update alert record — do NOT throw/retry on dispatch failures to avoid spam
  await updateAlertStatus(alertId, status, errorSummary);
  if (status === 'sent') {
    await updateAlertStatus(alertId, 'sent');
    if (alertRecord) {
      try {
        const { Alert } = require("../db/connection")
        await Alert.update({ sent_at: new Date() }, { where: { id: alertId } });
      } catch {}
    }
  }

  console.log(`[alertDispatch] Alert for issue ${issueId}: slack=${results.slack}, email=${results.email}, status=${status}`);

  return {
    issueId,
    fingerprint,
    results,
    errors,
    status,
    alertId,
  };
}

module.exports = { processAlertDispatch };
