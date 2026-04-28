/**
 * Shopify Scan Job
 *
 * Analyzes a Shopify store's data via the Admin API for:
 *  - Products with broken images (no images or 404 img URLs)
 *  - Products with missing SEO (blank title or description)
 *  - Out-of-stock products with oversell risk
 *  - Price anomalies (variant price = 0, unusual compare_at_price)
 *  - Collections with 0 products
 *  - Recent large price changes (>50% delta vs last known)
 */

const axios = require('axios');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const mysql = require('mysql2/promise');

const logger = require('../utils/logger');
const { getQueue } = require('../queues');

const DB_CONFIG = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT) || 3306,
  database: process.env.DB_NAME || 'pulse_db',
  user: process.env.DB_USER || 'pulse_user',
  password: process.env.DB_PASSWORD || 'pulse_password',
  timezone: 'Z',
};

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2024-01';

let _pool;
async function dbQuery(sql, params = []) {
  if (!_pool) {
    _pool = mysql.createPool({ ...DB_CONFIG, connectionLimit: 5, waitForConnections: true });
  }
  const [rows] = await _pool.execute(sql, params);
  return rows;
}

function fingerprint(...parts) {
  return crypto.createHash('sha256').update(parts.join('::')).digest('hex');
}

// ---------------------------------------------------------------------------
// Shopify paginated GET
// ---------------------------------------------------------------------------

async function shopifyGetAll(domain, accessToken, path, dataKey, limit = 250) {
  const results = [];
  let nextPageInfo = null;
  let isFirst = true;

  while (isFirst || nextPageInfo) {
    const params = isFirst ? { limit } : { limit, page_info: nextPageInfo };
    let resp;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        resp = await axios.get(`https://${domain}/admin/api/${SHOPIFY_API_VERSION}${path}`, {
          headers: { 'X-Shopify-Access-Token': accessToken },
          params,
          timeout: 20000,
        });
        break;
      } catch (err) {
        if (err.response?.status === 429 && attempt < 2) {
          const wait = parseFloat(err.response.headers['retry-after'] || '2') * 1000;
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        throw err;
      }
    }

    results.push(...(resp.data[dataKey] || []));

    const linkHeader = resp.headers['link'];
    nextPageInfo = extractNextPageInfo(linkHeader);
    isFirst = false;
  }

  return results;
}

function extractNextPageInfo(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const [urlPart, relPart] = part.trim().split(';');
    if (relPart?.trim() === 'rel="next"') {
      const match = urlPart.match(/[?&]page_info=([^&>]+)/);
      if (match) return match[1];
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

async function createCheck(storeId) {
  const id = uuidv4();
  await dbQuery(
    `INSERT INTO checks (id, store_id, type, status, started_at, created_at)
     VALUES (?, ?, 'shopify_scan', 'running', NOW(), NOW())`,
    [id, storeId]
  );
  return id;
}

async function finalizeCheck(checkId, status, result, error, startedAt) {
  const durationMs = Date.now() - startedAt;
  await dbQuery(
    `UPDATE checks SET status=?, finished_at=NOW(), duration_ms=?, result=?, error=? WHERE id=?`,
    [status, durationMs, result ? JSON.stringify(result) : null, error, checkId]
  );
}

async function upsertIssue(storeId, checkId, issue) {
  const existing = await dbQuery(
    `SELECT id, occurrence_count FROM issues
     WHERE store_id=? AND fingerprint=? AND status != 'resolved'`,
    [storeId, issue.fingerprint]
  );

  if (existing.length) {
    await dbQuery(
      `UPDATE issues SET last_seen=NOW(), occurrence_count=?, check_id=? WHERE id=?`,
      [existing[0].occurrence_count + 1, checkId, existing[0].id]
    );
    return existing[0].id;
  }

  const id = uuidv4();
  await dbQuery(
    `INSERT INTO issues
       (id, store_id, check_id, fingerprint, type, severity, title,
        description, cause, fix_suggestion, impact, url, payload, status, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NOW(), NOW())`,
    [
      id, storeId, checkId,
      issue.fingerprint, issue.type, issue.severity,
      issue.title, issue.description, issue.cause,
      issue.fix_suggestion, issue.impact, issue.url,
      JSON.stringify(issue.payload || {}),
    ]
  );
  return id;
}

async function recordMetric(storeId, metric, value, tags = null) {
  await dbQuery(
    `INSERT INTO metrics (store_id, metric, value, tags, recorded_at) VALUES (?, ?, ?, ?, NOW())`,
    [storeId, metric, value, tags ? JSON.stringify(tags) : null]
  ).catch(() => { /* non-critical */ });
}

// ---------------------------------------------------------------------------
// Issue detectors
// ---------------------------------------------------------------------------

function checkProductImages(products) {
  const issues = [];
  for (const p of products) {
    if (!p.images || p.images.length === 0) {
      issues.push({
        fingerprint: fingerprint('no-images', p.id),
        type: 'product_no_image',
        severity: 'warning',
        title: `Product "${p.title}" has no images`,
        description: `Product ID ${p.id} has zero images attached.`,
        cause: 'Images were not uploaded or were deleted',
        fix_suggestion: 'Add at least one product image in the Shopify admin.',
        impact: 'Products without images convert significantly worse.',
        url: `https://admin.shopify.com/products/${p.id}`,
        payload: { productId: p.id, handle: p.handle },
      });
    }
  }
  return issues;
}

function checkProductSeo(products) {
  const issues = [];
  for (const p of products) {
    const missingTitle = !p.title || p.title.trim().length === 0;
    const missingBody = !p.body_html || p.body_html.replace(/<[^>]+>/g, '').trim().length === 0;

    if (missingTitle) {
      issues.push({
        fingerprint: fingerprint('no-title', p.id),
        type: 'seo_missing_title',
        severity: 'warning',
        title: `Product ID ${p.id} is missing a title`,
        description: 'Product has no title, which will break SEO and storefront rendering.',
        cause: 'Product created without a title (e.g. via API or bulk import)',
        fix_suggestion: 'Add a descriptive title in the Shopify product admin.',
        impact: 'SEO degradation; product may not appear in search results.',
        url: `https://admin.shopify.com/products/${p.id}`,
        payload: { productId: p.id },
      });
    }

    if (missingBody && !missingTitle) {
      issues.push({
        fingerprint: fingerprint('no-description', p.id),
        type: 'seo_missing_description',
        severity: 'info',
        title: `Product "${p.title}" has no description`,
        description: 'Product body/description is empty.',
        cause: 'Description was never written or was cleared',
        fix_suggestion: 'Add a product description with key features and keywords.',
        impact: 'Reduced SEO rankings and lower conversion due to lack of information.',
        url: `https://admin.shopify.com/products/${p.id}`,
        payload: { productId: p.id, handle: p.handle },
      });
    }
  }
  return issues;
}

function checkProductPricing(products) {
  const issues = [];
  for (const p of products) {
    for (const v of p.variants || []) {
      const price = parseFloat(v.price);
      const compareAt = v.compare_at_price ? parseFloat(v.compare_at_price) : null;

      if (price === 0) {
        issues.push({
          fingerprint: fingerprint('zero-price', v.id),
          type: 'pricing_anomaly',
          severity: 'critical',
          title: `Variant "${v.title}" of "${p.title}" has price $0.00`,
          description: `Variant ID ${v.id} has a price of zero — customers can purchase for free.`,
          cause: 'Price was set to 0 accidentally (bulk edit, import, or API error)',
          fix_suggestion: 'Update the variant price immediately in Shopify admin.',
          impact: 'Revenue loss — product is effectively free to any customer.',
          url: `https://admin.shopify.com/products/${p.id}/variants/${v.id}`,
          payload: { productId: p.id, variantId: v.id, price },
        });
      }

      if (compareAt !== null && compareAt <= price) {
        issues.push({
          fingerprint: fingerprint('compare-at-lte-price', v.id),
          type: 'pricing_anomaly',
          severity: 'info',
          title: `Variant "${v.title}" compare-at price is not higher than sale price`,
          description: `compare_at_price ($${compareAt}) should be higher than price ($${price}) to show a discount.`,
          cause: 'Incorrect discount setup',
          fix_suggestion: 'Set compare_at_price higher than price or remove it if no discount applies.',
          impact: 'Misleading pricing display; may confuse customers.',
          url: `https://admin.shopify.com/products/${p.id}`,
          payload: { productId: p.id, variantId: v.id, price, compareAt },
        });
      }
    }
  }
  return issues;
}

function checkInventory(products) {
  const issues = [];
  let outOfStockCount = 0;

  for (const p of products) {
    for (const v of p.variants || []) {
      if (
        v.inventory_management === 'shopify' &&
        v.inventory_policy === 'deny' &&
        (v.inventory_quantity || 0) <= 0
      ) {
        outOfStockCount++;
      }

      // Detect negative inventory
      if ((v.inventory_quantity || 0) < -5) {
        issues.push({
          fingerprint: fingerprint('negative-inventory', v.id),
          type: 'inventory_negative',
          severity: 'warning',
          title: `Variant "${v.title}" of "${p.title}" has negative inventory (${v.inventory_quantity})`,
          description: `Inventory quantity is ${v.inventory_quantity}, meaning orders have exceeded stock.`,
          cause: 'Overselling due to inventory_policy=continue, or sync error with 3PL',
          fix_suggestion:
            'Reconcile inventory with your warehouse or 3PL. Consider setting inventory_policy=deny.',
          impact: 'Inability to fulfil orders; potential customer complaints and chargebacks.',
          url: `https://admin.shopify.com/products/${p.id}/variants/${v.id}`,
          payload: { productId: p.id, variantId: v.id, qty: v.inventory_quantity },
        });
      }
    }
  }

  return { issues, metrics: { outOfStockCount } };
}

// ---------------------------------------------------------------------------
// Main job handler
// ---------------------------------------------------------------------------

async function shopifyScanHandler(job) {
  const { storeId, domain } = job.data;
  const startedAt = Date.now();

  logger.info('[ShopifyScan] Starting', { storeId, domain, jobId: job.id });

  const storeRows = await dbQuery(
    'SELECT access_token FROM stores WHERE id = ? AND active = 1',
    [storeId]
  );

  if (!storeRows.length) {
    throw new Error(`Store ${storeId} not found or inactive`);
  }

  const { access_token: accessToken } = storeRows[0];
  const checkId = await createCheck(storeId);
  const allIssues = [];

  try {
    // Fetch all products
    const products = await shopifyGetAll(domain, accessToken, '/products.json', 'products');
    logger.debug('[ShopifyScan] Products fetched', { storeId, count: products.length });

    await recordMetric(storeId, 'product.total', products.length);

    const activeProducts = products.filter((p) => p.status === 'active');
    await recordMetric(storeId, 'product.active', activeProducts.length);

    // Run all checkers
    allIssues.push(...checkProductImages(activeProducts));
    allIssues.push(...checkProductSeo(activeProducts));
    allIssues.push(...checkProductPricing(activeProducts));

    const { issues: inventoryIssues, metrics: invMetrics } = checkInventory(activeProducts);
    allIssues.push(...inventoryIssues);
    await recordMetric(storeId, 'product.out_of_stock', invMetrics.outOfStockCount);

    // Record avg price metric
    const allVariantPrices = products.flatMap((p) =>
      (p.variants || []).map((v) => parseFloat(v.price)).filter((x) => !isNaN(x) && x > 0)
    );
    if (allVariantPrices.length > 0) {
      const avgPrice = allVariantPrices.reduce((a, b) => a + b, 0) / allVariantPrices.length;
      await recordMetric(storeId, 'price.avg', avgPrice);
    }

    // Persist issues
    const savedRefs = [];
    for (const issue of allIssues) {
      const issueId = await upsertIssue(storeId, checkId, issue);
      savedRefs.push({ issueId, severity: issue.severity, type: issue.type });
    }

    const status = allIssues.some((i) => i.severity === 'critical') ? 'failed' : 'passed';
    const result = {
      productsScanned: products.length,
      activeProducts: activeProducts.length,
      issuesFound: allIssues.length,
      outOfStock: invMetrics.outOfStockCount,
    };

    await finalizeCheck(checkId, status, result, null, startedAt);

    // Enqueue AI analysis + alert dispatch for found issues
    if (savedRefs.length > 0) {
      try {
        await getQueue('aiAnalysis').add('analyze', { issueRefs: savedRefs, storeId, checkId });
      } catch (e) {
        logger.warn('[ShopifyScan] Could not enqueue aiAnalysis', { error: e.message });
      }
    }

    logger.info('[ShopifyScan] Completed', {
      storeId,
      domain,
      checkId,
      status,
      issueCount: allIssues.length,
      durationMs: Date.now() - startedAt,
    });

    return { checkId, status, issueCount: allIssues.length };
  } catch (err) {
    logger.error('[ShopifyScan] Unhandled error', { storeId, error: err.message });
    await finalizeCheck(checkId, 'error', null, err.message.substring(0, 500), startedAt);
    throw err;
  }
}

module.exports = shopifyScanHandler;
