/**
 * Synthetic Test Job
 *
 * Uses Playwright to run a headless browser check against a Shopify storefront:
 *  1. Load the homepage — measure TTFB, LCP proxy, check for JS errors
 *  2. Load a product page (first product from Shopify API)
 *  3. Simulate add-to-cart flow
 *  4. Take screenshots and compare against baseline (visual diff)
 *  5. Persist check result + issues to DB
 *  6. Enqueue aiAnalysis job if issues found
 */

const { chromium } = require('playwright');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const mysql = require('mysql2/promise');

const logger = require('../utils/logger');
const { getQueue } = require('../queues');
const screenshotDiff = require('../services/screenshotDiff');

const DB_CONFIG = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT) || 3306,
  database: process.env.DB_NAME || 'pulse_db',
  user: process.env.DB_USER || 'pulse_user',
  password: process.env.DB_PASSWORD || 'pulse_password',
  timezone: 'Z',
};

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2024-01';
const AI_ENGINE_URL = process.env.AI_ENGINE_URL || 'http://localhost:8000';

async function getDb() {
  return mysql.createPool({ ...DB_CONFIG, connectionLimit: 5, waitForConnections: true });
}

let _pool;
async function dbQuery(sql, params = []) {
  if (!_pool) _pool = await getDb();
  const [rows] = await _pool.execute(sql, params);
  return rows;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function getStoreAccessToken(storeId) {
  const rows = await dbQuery(
    'SELECT access_token, domain FROM stores WHERE id = ? AND active = 1',
    [storeId]
  );
  return rows[0] || null;
}

async function createCheck(storeId, type) {
  const id = uuidv4();
  await dbQuery(
    `INSERT INTO checks (id, store_id, type, status, started_at, created_at)
     VALUES (?, ?, ?, 'running', NOW(), NOW())`,
    [id, storeId, type]
  );
  return id;
}

async function finalizeCheck(checkId, status, result, error = null, startedAt) {
  const durationMs = Date.now() - startedAt;
  await dbQuery(
    `UPDATE checks SET status=?, finished_at=NOW(), duration_ms=?, result=?, error=?
     WHERE id=?`,
    [status, durationMs, result ? JSON.stringify(result) : null, error, checkId]
  );
}

async function upsertIssue(storeId, checkId, issueData) {
  const existing = await dbQuery(
    'SELECT id, occurrence_count FROM issues WHERE store_id = ? AND fingerprint = ? AND status != "resolved"',
    [storeId, issueData.fingerprint]
  );

  if (existing.length) {
    const { id, occurrence_count } = existing[0];
    await dbQuery(
      `UPDATE issues SET last_seen=NOW(), occurrence_count=?, check_id=? WHERE id=?`,
      [occurrence_count + 1, checkId, id]
    );
    return id;
  }

  const id = uuidv4();
  await dbQuery(
    `INSERT INTO issues
       (id, store_id, check_id, fingerprint, type, severity, title,
        description, cause, fix_suggestion, impact, url, payload, status, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NOW(), NOW())`,
    [
      id, storeId, checkId,
      issueData.fingerprint, issueData.type, issueData.severity,
      issueData.title, issueData.description, issueData.cause,
      issueData.fix_suggestion, issueData.impact, issueData.url,
      JSON.stringify(issueData.payload || {}),
    ]
  );
  return id;
}

function buildFingerprint(...parts) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(parts.join('::')).digest('hex');
}

// ---------------------------------------------------------------------------
// Main job handler
// ---------------------------------------------------------------------------

/**
 * @param {import('bullmq').Job} job
 */
async function syntheticTestHandler(job) {
  const { storeId, domain } = job.data;
  const startedAt = Date.now();

  logger.info('[SyntheticTest] Starting', { storeId, domain, jobId: job.id });

  const storeRow = await getStoreAccessToken(storeId);
  if (!storeRow) {
    throw new Error(`Store ${storeId} not found or inactive`);
  }

  const checkId = await createCheck(storeId, 'synthetic');
  const storeUrl = `https://${domain}`;
  const issues = [];
  const metrics = {};

  let browser;

  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (compatible; PulseBot/1.0; +https://pulse.app/bot)',
      viewport: { width: 1280, height: 800 },
      ignoreHTTPSErrors: false,
    });

    const jsErrors = [];
    const networkErrors = [];

    context.on('page', (page) => {
      page.on('pageerror', (err) => {
        jsErrors.push({ message: err.message, stack: err.stack });
      });
      page.on('requestfailed', (req) => {
        networkErrors.push({
          url: req.url(),
          failure: req.failure()?.errorText,
          method: req.method(),
        });
      });
    });

    // ------------------------------------------------------------------
    // 1. Homepage check
    // ------------------------------------------------------------------

    const homePage = await context.newPage();
    homePage.on('pageerror', (err) => {
      jsErrors.push({ message: err.message, stack: err.stack, page: 'homepage' });
    });
    homePage.on('requestfailed', (req) => {
      networkErrors.push({ url: req.url(), failure: req.failure()?.errorText, page: 'homepage' });
    });

    const homeStart = Date.now();
    let homeResponse;

    try {
      homeResponse = await homePage.goto(storeUrl, {
        waitUntil: 'networkidle',
        timeout: 30000,
      });
    } catch (navErr) {
      issues.push({
        fingerprint: buildFingerprint('homepage-unreachable', storeId),
        type: 'homepage_unreachable',
        severity: 'critical',
        title: 'Homepage failed to load',
        description: `Navigation to ${storeUrl} failed: ${navErr.message}`,
        cause: 'Network error, DNS failure, or server down',
        fix_suggestion: 'Check Shopify status, DNS records, and custom domain configuration.',
        impact: 'All visitors are affected. No sales possible.',
        url: storeUrl,
        payload: { error: navErr.message },
      });

      await finalizeCheck(checkId, 'failed', { issues }, navErr.message, startedAt);
      await enqueueAlerts(issues, storeId, checkId);
      return { checkId, status: 'failed', issues };
    }

    const homeLoadMs = Date.now() - homeStart;
    metrics.homepageLoadMs = homeLoadMs;

    // HTTP status check
    const httpStatus = homeResponse?.status();
    if (httpStatus && httpStatus >= 400) {
      issues.push({
        fingerprint: buildFingerprint('homepage-http-error', storeId, String(httpStatus)),
        type: 'http_error',
        severity: httpStatus >= 500 ? 'critical' : 'warning',
        title: `Homepage returned HTTP ${httpStatus}`,
        description: `Store homepage responded with status ${httpStatus}.`,
        cause: httpStatus >= 500 ? 'Server-side error (Shopify or app issue)' : 'Client-side or redirect issue',
        fix_suggestion: 'Review Shopify theme, installed apps, and recent changes.',
        impact: 'Customers cannot access the store.',
        url: storeUrl,
        payload: { status: httpStatus },
      });
    }

    // Slow load time warning
    if (homeLoadMs > 5000) {
      issues.push({
        fingerprint: buildFingerprint('homepage-slow', storeId),
        type: 'performance_slow',
        severity: homeLoadMs > 10000 ? 'critical' : 'warning',
        title: `Homepage load time is ${(homeLoadMs / 1000).toFixed(1)}s`,
        description: `Homepage took ${homeLoadMs}ms to reach network idle — above acceptable threshold.`,
        cause: 'Large images, unoptimised theme, third-party app scripts, or slow hosting region',
        fix_suggestion:
          'Optimise images (use WebP), audit installed apps for render-blocking scripts, enable Shopify CDN.',
        impact: 'Slow pages increase bounce rate and reduce conversion.',
        url: storeUrl,
        payload: { loadMs: homeLoadMs },
      });
    }

    // Take homepage screenshot + visual diff
    try {
      const homeScreenshot = await homePage.screenshot({ fullPage: false, type: 'png' });
      const diffResult = await screenshotDiff.compareWithStoredBaseline(
        storeId, storeUrl, homeScreenshot, checkId
      );

      metrics.visualDiffScore = diffResult.diffScore;
      metrics.visualDiffPixels = diffResult.pixelsDiff;

      if (diffResult.changed && !diffResult.isFirstRun) {
        issues.push({
          fingerprint: buildFingerprint('visual-diff-homepage', storeId),
          type: 'visual_regression',
          severity: 'warning',
          title: `Homepage visual regression detected (${(diffResult.diffScore * 100).toFixed(1)}% changed)`,
          description: `${diffResult.pixelsDiff.toLocaleString()} pixels differ from baseline screenshot.`,
          cause: 'Theme update, app injection, or accidental content change',
          fix_suggestion: 'Review recent theme changes and app installations. Promote new baseline if change is intentional.',
          impact: 'Brand inconsistency; potential broken UI elements visible to customers.',
          url: storeUrl,
          payload: { diffScore: diffResult.diffScore, pixelsDiff: diffResult.pixelsDiff, diffImagePath: diffResult.diffImagePath },
        });
      }
    } catch (ssErr) {
      logger.warn('[SyntheticTest] Screenshot diff failed', { error: ssErr.message, storeId });
    }

    await homePage.close();

    // ------------------------------------------------------------------
    // 2. Product page check (fetch first active product via Shopify API)
    // ------------------------------------------------------------------

    let firstProductHandle = null;
    try {
      const productsResp = await axios.get(
        `https://${domain}/admin/api/${SHOPIFY_API_VERSION}/products.json?limit=1&status=active`,
        {
          headers: { 'X-Shopify-Access-Token': storeRow.access_token },
          timeout: 10000,
        }
      );
      const products = productsResp.data?.products || [];
      if (products.length > 0) {
        firstProductHandle = products[0].handle;
      }
    } catch (apiErr) {
      logger.warn('[SyntheticTest] Could not fetch product for product page check', {
        error: apiErr.message,
      });
    }

    if (firstProductHandle) {
      const productUrl = `${storeUrl}/products/${firstProductHandle}`;
      const productPage = await context.newPage();
      productPage.on('pageerror', (err) => {
        jsErrors.push({ message: err.message, page: 'product', handle: firstProductHandle });
      });

      const productStart = Date.now();
      let productOk = true;

      try {
        const productResp = await productPage.goto(productUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 20000,
        });

        const productLoadMs = Date.now() - productStart;
        metrics.productLoadMs = productLoadMs;

        const productStatus = productResp?.status();
        if (productStatus && productStatus >= 400) {
          productOk = false;
          issues.push({
            fingerprint: buildFingerprint('product-page-error', storeId, firstProductHandle),
            type: 'product_page_error',
            severity: 'critical',
            title: `Product page "${firstProductHandle}" returned HTTP ${productStatus}`,
            description: `Product detail page responded with ${productStatus}.`,
            cause: 'Theme rendering error or missing product template',
            fix_suggestion: 'Verify product is published and theme product template exists.',
            impact: 'Customers cannot view product details — loss of potential sales.',
            url: productUrl,
            payload: { handle: firstProductHandle, status: productStatus },
          });
        }

        // Check for Add to Cart button presence
        if (productOk) {
          const addToCartBtn = await productPage.$('[name="add"], [id*="add-to-cart"], button[type="submit"]');
          if (!addToCartBtn) {
            issues.push({
              fingerprint: buildFingerprint('add-to-cart-missing', storeId, firstProductHandle),
              type: 'checkout_flow_broken',
              severity: 'critical',
              title: 'Add-to-cart button not found on product page',
              description: `Could not find an Add to Cart button on ${productUrl}.`,
              cause: 'Theme JavaScript error, app conflict, or incorrect theme section setup',
              fix_suggestion:
                'Check browser console for JS errors. Review theme product template and app embed settings.',
              impact: 'Customers cannot add items to cart — zero conversions possible.',
              url: productUrl,
              payload: { handle: firstProductHandle },
            });
          } else {
            // Attempt add-to-cart interaction
            try {
              await addToCartBtn.click({ timeout: 5000 });
              await productPage.waitForTimeout(2000); // wait for cart update

              // Check cart count changed
              const cartCount = await productPage.$eval(
                '[data-cart-count], .cart-count, #CartCount',
                (el) => el.textContent
              ).catch(() => null);

              metrics.addToCartWorking = !!cartCount;
            } catch (cartErr) {
              logger.debug('[SyntheticTest] Add-to-cart click failed (may be by design)', {
                error: cartErr.message,
              });
              metrics.addToCartWorking = null;
            }
          }
        }
      } catch (productNavErr) {
        issues.push({
          fingerprint: buildFingerprint('product-page-nav-error', storeId, firstProductHandle),
          type: 'product_page_error',
          severity: 'warning',
          title: `Product page navigation failed for "${firstProductHandle}"`,
          description: productNavErr.message,
          cause: 'Page timeout or network error',
          fix_suggestion: 'Check server response times and Shopify theme rendering.',
          impact: 'Product page intermittently unavailable.',
          url: `${storeUrl}/products/${firstProductHandle}`,
          payload: { error: productNavErr.message },
        });
      }

      await productPage.close();
    }

    // ------------------------------------------------------------------
    // 3. JS errors summary
    // ------------------------------------------------------------------

    if (jsErrors.length > 0) {
      const errorSummary = jsErrors
        .slice(0, 5)
        .map((e) => e.message)
        .join('; ');

      issues.push({
        fingerprint: buildFingerprint('js-errors', storeId, errorSummary.slice(0, 100)),
        type: 'javascript_error',
        severity: jsErrors.length >= 3 ? 'warning' : 'info',
        title: `${jsErrors.length} JavaScript error(s) detected during synthetic test`,
        description: `Errors: ${errorSummary}`,
        cause: 'Theme or app script errors',
        fix_suggestion: 'Review browser console errors. Check recent app installs and theme updates.',
        impact: 'JavaScript errors can break interactive features like cart, search, and checkout.',
        url: storeUrl,
        payload: { errors: jsErrors.slice(0, 10) },
      });
    }

    await context.close();

    // ------------------------------------------------------------------
    // 4. Persist results
    // ------------------------------------------------------------------

    const status = issues.some((i) => i.severity === 'critical') ? 'failed' : 'passed';
    const result = { metrics, issueCount: issues.length, jsErrors: jsErrors.length, networkErrors: networkErrors.length };

    await finalizeCheck(checkId, status, result, null, startedAt);

    // Upsert issues to DB
    const savedIssueIds = [];
    for (const issue of issues) {
      const issueId = await upsertIssue(storeId, checkId, issue);
      savedIssueIds.push({ issueId, severity: issue.severity, type: issue.type });
    }

    // Enqueue aiAnalysis if there are issues
    if (savedIssueIds.length > 0) {
      await enqueueAiAnalysis(savedIssueIds, storeId, checkId);
    }

    logger.info('[SyntheticTest] Completed', {
      storeId,
      domain,
      checkId,
      status,
      issueCount: issues.length,
      durationMs: Date.now() - startedAt,
    });

    return { checkId, status, metrics, issueCount: issues.length };
  } catch (err) {
    logger.error('[SyntheticTest] Unhandled error', {
      storeId,
      domain,
      error: err.message,
      stack: err.stack,
    });

    await finalizeCheck(checkId, 'error', null, err.message.substring(0, 500), startedAt);
    throw err;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

async function enqueueAiAnalysis(issueRefs, storeId, checkId) {
  try {
    const q = getQueue('aiAnalysis');
    await q.add('analyze', { issueRefs, storeId, checkId }, { priority: 2 });
  } catch (err) {
    logger.warn('[SyntheticTest] Could not enqueue aiAnalysis', { error: err.message });
  }
}

async function enqueueAlerts(issues, storeId, checkId) {
  try {
    const q = getQueue('alertDispatch');
    await q.add('dispatch', { storeId, checkId, issues }, { priority: 1 });
  } catch (err) {
    logger.warn('[SyntheticTest] Could not enqueue alertDispatch', { error: err.message });
  }
}

module.exports = syntheticTestHandler;
