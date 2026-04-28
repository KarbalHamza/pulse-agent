'use strict';

const axios = require('axios');
const { addJob } = require('../queues');

const AI_ENGINE_URL = process.env.AI_ENGINE_URL || 'http://ai-engine:8000';
const AI_ENGINE_TIMEOUT = parseInt(process.env.AI_ENGINE_TIMEOUT || '15000', 10);

// Severities with numeric weight for comparison
const SEVERITY_WEIGHT = { info: 0, warning: 1, critical: 2 };

/**
 * Rule-based fallback analysis when AI engine is unavailable.
 */
function ruleBasedAnalysis(issue) {
  const type = (issue.issue_type || '').toLowerCase();
  const details = issue.details || {};
  const errorLogs = (issue.error_logs || []).join(' ').toLowerCase();
  const checkResult = issue.check_result || {};

  let rootCause = 'Unknown root cause — manual investigation required';
  let severity = issue.severity;
  let fixSuggestion = 'Review the issue details and investigate manually.';
  let impact = 'Unknown impact — assess store functionality.';
  let confidence = 0.5;
  const tags = [type];

  // Pattern 1: add-to-cart + JS error
  if (
    (type.includes('add_to_cart') || type.includes('cart')) &&
    (errorLogs.includes('uncaught') || errorLogs.includes('typeerror') || errorLogs.includes('referenceerror'))
  ) {
    rootCause = 'JavaScript error in cart handler — likely caused by a theme or app conflict';
    fixSuggestion =
      'Check browser console for the specific JS error. Identify recently installed apps or theme changes that may conflict with the cart script. Disable third-party apps one by one to isolate the issue.';
    impact = 'Customers cannot add products to cart — direct revenue loss';
    severity = 'critical';
    confidence = 0.85;
    tags.push('js_error', 'cart', 'revenue_impact');
  }

  // Pattern 2: zero price
  else if (type === 'zero_price' || (details.price !== undefined && parseFloat(details.price) === 0)) {
    rootCause = 'Product price set to zero — likely caused by a bulk price update error or CSV import mistake';
    fixSuggestion =
      'Go to Shopify admin → Products. Filter by price = $0.00. Correct prices manually or re-import the correct CSV. Check recent bulk edit history.';
    impact = 'Products are selling or appear to sell for free — direct financial loss';
    severity = 'critical';
    confidence = 0.95;
    tags.push('pricing', 'bulk_update', 'financial_risk');
  }

  // Pattern 3: checkout timeout / load failure
  else if (type.includes('checkout') && (type.includes('timeout') || type.includes('load'))) {
    rootCause =
      'Checkout page load timeout — likely caused by a blocking third-party script (analytics, tracking, chat) or Shopify Payments outage';
    fixSuggestion =
      'Check Shopify status page (shopifystatus.com). In theme settings, disable non-essential scripts. Use the Shopify Checkout editor to remove recently added checkout extensions.';
    impact = 'Customers cannot complete purchases — severe revenue loss';
    severity = 'critical';
    confidence = 0.80;
    tags.push('checkout', 'performance', 'third_party_script');
  }

  // Pattern 4: visual diff too high
  else if (type.includes('visual_diff') || (checkResult.visualDiff && checkResult.visualDiff > 0.15)) {
    const diffPct = checkResult.visualDiff ? (checkResult.visualDiff * 100).toFixed(1) : 'significant';
    rootCause = `Theme update changed page layout significantly (${diffPct}% visual difference detected)`;
    fixSuggestion =
      'Compare the current live theme with the previous version. Check the Shopify theme activity log for recent publishes. Roll back the theme if the change was unintentional.';
    impact = 'Store visual appearance has changed unexpectedly — may affect conversion rate';
    severity = 'warning';
    confidence = 0.75;
    tags.push('visual_regression', 'theme');
  }

  // Pattern 5: broken images
  else if (type.includes('broken_image') || type.includes('missing_image')) {
    rootCause = 'Product images are broken — CDN or media upload issue';
    fixSuggestion =
      'Check Shopify CDN status. Re-upload affected images through Shopify admin → Products → Media. Verify image URLs are accessible.';
    impact = 'Poor shopping experience — reduced conversion rate';
    severity = 'warning';
    confidence = 0.80;
    tags.push('images', 'cdn', 'ux');
  }

  // Pattern 6: inverted pricing
  else if (type === 'inverted_pricing') {
    rootCause = 'Compare-at price is lower than actual price — pricing data inverted, likely a data entry or import error';
    fixSuggestion =
      'Review and correct the compare_at_price and price values for affected variants. Check recent CSV imports or bulk edits.';
    impact = 'Confusing pricing display — may undermine customer trust';
    severity = 'critical';
    confidence = 0.90;
    tags.push('pricing', 'data_error');
  }

  // Pattern 7: price anomaly
  else if (type === 'price_anomaly') {
    const dir = details.direction || 'changed';
    rootCause = `Store-wide average price has ${dir} significantly (Z-score: ${details.zScore || 'N/A'}) — possible bulk update error`;
    fixSuggestion =
      'Review recent bulk price changes or CSV imports. Check Shopify admin activity log. Verify prices for best-selling products.';
    impact = 'Store-wide pricing issue — could affect revenue significantly';
    confidence = 0.70;
    tags.push('pricing', 'anomaly', 'bulk_update');
  }

  return {
    root_cause: rootCause,
    severity,
    fix_suggestion: fixSuggestion,
    impact,
    confidence,
    tags,
  };
}

/**
 * Call the Python AI engine for analysis.
 */
async function callAIEngine(payload) {
  const response = await axios.post(`${AI_ENGINE_URL}/analyze`, payload, {
    timeout: AI_ENGINE_TIMEOUT,
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

/**
 * Update issue in DB with AI analysis results.
 * Requires a DB client/model imported from the backend.
 */
async function updateIssueWithAnalysis(issueId, analysisResult, usedFallback) {
  try {
    // Lazy require to avoid circular deps; adjust path to your actual model
    const { Issue } = require("../db/connection")
    await Issue.update(
      {
        ai_analysis: JSON.stringify(analysisResult),
        ai_root_cause: analysisResult.root_cause,
        ai_fix_suggestion: analysisResult.fix_suggestion,
        severity: analysisResult.severity,
        ai_confidence: analysisResult.confidence,
        ai_used_fallback: usedFallback,
        analyzed_at: new Date(),
      },
      { where: { id: issueId } }
    );
  } catch (err) {
    console.warn(`[aiAnalysis] Could not update issue ${issueId} in DB: ${err.message}`);
  }
}

/**
 * Main AI analysis processor.
 * Job data: { issueId, issue_type, severity, store_domain, details, metrics_history, error_logs, check_result }
 */
async function processAIAnalysis(job) {
  const { issueId, ...issuePayload } = job.data;

  console.log(`[aiAnalysis] Analyzing issue ${issueId} (type=${issuePayload.issue_type}, severity=${issuePayload.severity})`);

  let analysisResult;
  let usedFallback = false;

  try {
    analysisResult = await callAIEngine(issuePayload);
    console.log(`[aiAnalysis] AI engine responded for issue ${issueId} (confidence=${analysisResult.confidence})`);
  } catch (err) {
    console.warn(`[aiAnalysis] AI engine unavailable (${err.message}), using rule-based fallback`);
    analysisResult = ruleBasedAnalysis(issuePayload);
    usedFallback = true;
  }

  // Persist analysis to DB
  if (issueId) {
    await updateIssueWithAnalysis(issueId, analysisResult, usedFallback);
  }

  // Enqueue alert if severity >= warning
  const finalSeverity = analysisResult.severity || issuePayload.severity;
  if (SEVERITY_WEIGHT[finalSeverity] >= SEVERITY_WEIGHT['warning']) {
    await addJob('alertDispatch', `alert:issue:${issueId}`, {
      issueId,
      severity: finalSeverity,
      storeDomain: issuePayload.store_domain,
      analysisResult,
      originalIssue: issuePayload,
    });
    console.log(`[aiAnalysis] Enqueued alert for issue ${issueId} (severity=${finalSeverity})`);
  }

  return {
    issueId,
    analysisResult,
    usedFallback,
    alertEnqueued: SEVERITY_WEIGHT[finalSeverity] >= SEVERITY_WEIGHT['warning'],
  };
}

module.exports = { processAIAnalysis, ruleBasedAnalysis };
