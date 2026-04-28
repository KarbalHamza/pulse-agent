'use strict';

/**
 * fullFlow.js
 * Standalone Playwright script for full Shopify store flow testing.
 * Can be called directly (node fullFlow.js <storeUrl>) or required by workers.
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || path.join(__dirname, '../../storage/screenshots/fullflow');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-setuid-sandbox',
  '--no-first-run',
  '--no-zygote',
  '--disable-extensions',
];

/**
 * Run the full store flow for a given URL.
 * @param {string} storeUrl - e.g. https://mystore.myshopify.com
 * @param {object} [options]
 * @param {boolean} [options.headless=true]
 * @param {string} [options.screenshotDir]
 * @param {number} [options.timeout=30000]
 * @returns {Promise<FlowResult>}
 */
async function runFullFlow(storeUrl, options = {}) {
  const {
    headless = true,
    screenshotDir = SCREENSHOT_DIR,
    timeout = 30000,
  } = options;

  ensureDir(screenshotDir);

  const browser = await chromium.launch({ headless, args: LAUNCH_ARGS });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ignoreHTTPSErrors: true,
    userAgent: 'Mozilla/5.0 (compatible; PulseMonitor/1.0)',
  });

  const steps = [];
  const issues = [];
  const networkErrors = [];
  const consoleErrors = [];

  const page = await context.newPage();
  page.setDefaultTimeout(timeout);

  page.on('requestfailed', (req) => {
    networkErrors.push({ url: req.url(), failure: req.failure()?.errorText });
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  const ts = Date.now();

  // ----------------------------------------------------------------
  // STEP 1: Homepage
  // ----------------------------------------------------------------
  const step1 = await runStep('homepage', async () => {
    const start = Date.now();
    await page.goto(storeUrl, { waitUntil: 'networkidle', timeout });
    const duration = Date.now() - start;
    const shotPath = path.join(screenshotDir, `homepage_${ts}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });

    const stepIssues = [];
    if (duration > 10000) stepIssues.push({ type: 'performance', severity: 'critical', message: `Homepage loaded in ${duration}ms` });
    else if (duration > 5000) stepIssues.push({ type: 'performance', severity: 'warning', message: `Homepage loaded in ${duration}ms` });

    const brokenImgs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('img'))
        .filter((i) => !i.naturalWidth && i.complete)
        .map((i) => i.src)
    );
    if (brokenImgs.length) stepIssues.push({ type: 'broken_images', severity: 'warning', message: `${brokenImgs.length} broken image(s)`, details: brokenImgs.slice(0, 5) });

    const jsErrs = consoleErrors.filter((e) => /Uncaught|TypeError|ReferenceError/.test(e));
    if (jsErrs.length) stepIssues.push({ type: 'js_errors', severity: 'warning', message: `${jsErrs.length} JS error(s)`, details: jsErrs.slice(0, 3) });

    return { duration, screenshotPath: shotPath, issues: stepIssues };
  });
  steps.push(step1);
  issues.push(...step1.issues);

  // ----------------------------------------------------------------
  // STEP 2: Collection / Category page
  // ----------------------------------------------------------------
  const step2 = await runStep('collection_page', async () => {
    const collectionLink = await page.evaluate(() => {
      const a = document.querySelector('a[href*="/collections/"]');
      return a ? a.href : null;
    });

    if (!collectionLink) {
      return { duration: 0, screenshotPath: null, issues: [{ type: 'no_collection', severity: 'info', message: 'No collection link found on homepage' }] };
    }

    const start = Date.now();
    await page.goto(collectionLink, { waitUntil: 'networkidle', timeout });
    const duration = Date.now() - start;
    const shotPath = path.join(screenshotDir, `collection_${ts}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });

    const stepIssues = [];
    const productCards = await page.$$('a[href*="/products/"]');
    if (!productCards.length) {
      stepIssues.push({ type: 'empty_collection', severity: 'warning', message: 'Collection page shows no products' });
    }

    return { duration, screenshotPath: shotPath, issues: stepIssues, collectionLink };
  });
  steps.push(step2);
  issues.push(...step2.issues);

  // ----------------------------------------------------------------
  // STEP 3: Product page
  // ----------------------------------------------------------------
  let productLink = null;
  const step3 = await runStep('product_page', async () => {
    productLink = await page.evaluate(() => {
      const a = document.querySelector('a[href*="/products/"]');
      return a ? a.href : null;
    });

    if (!productLink) {
      return { duration: 0, screenshotPath: null, issues: [{ type: 'no_product', severity: 'warning', message: 'No product link found' }] };
    }

    const start = Date.now();
    await page.goto(productLink, { waitUntil: 'networkidle', timeout });
    const duration = Date.now() - start;
    const shotPath = path.join(screenshotDir, `product_${ts}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });

    const stepIssues = [];
    const atcSelectors = [
      'button[name="add"]', 'button#AddToCart', '.add-to-cart',
      'button:has-text("Add to cart")', 'button:has-text("Add to Cart")',
    ];
    let atcBtn = null;
    for (const sel of atcSelectors) {
      atcBtn = await page.$(sel).catch(() => null);
      if (atcBtn) break;
    }
    if (!atcBtn) stepIssues.push({ type: 'missing_add_to_cart', severity: 'critical', message: 'Add-to-cart button not found' });
    else {
      const disabled = await atcBtn.evaluate((el) => el.disabled || el.hasAttribute('disabled'));
      if (disabled) stepIssues.push({ type: 'add_to_cart_disabled', severity: 'warning', message: 'Add-to-cart button is disabled' });
    }

    return { duration, screenshotPath: shotPath, issues: stepIssues, productLink, atcFound: !!atcBtn };
  });
  steps.push(step3);
  issues.push(...step3.issues);

  // ----------------------------------------------------------------
  // STEP 4: Add to cart
  // ----------------------------------------------------------------
  const step4 = await runStep('add_to_cart', async () => {
    if (!step3.atcFound || step3.issues.some((i) => i.type === 'add_to_cart_disabled')) {
      return { duration: 0, screenshotPath: null, issues: [{ type: 'skipped', severity: 'info', message: 'Skipped: button unavailable' }] };
    }

    const atcSelectors = ['button[name="add"]', 'button#AddToCart', '.add-to-cart', 'button:has-text("Add to cart")'];
    let btn = null;
    for (const sel of atcSelectors) {
      btn = await page.$(sel).catch(() => null);
      if (btn) break;
    }
    if (!btn) return { duration: 0, screenshotPath: null, issues: [{ type: 'btn_gone', severity: 'warning', message: 'Button disappeared before click' }] };

    const start = Date.now();
    await Promise.all([
      btn.click(),
      page.waitForResponse((r) => r.url().includes('/cart') || r.url().includes('add.js'), { timeout: 8000 }).catch(() => null),
    ]);
    const duration = Date.now() - start;
    const shotPath = path.join(screenshotDir, `add_to_cart_${ts}.png`);
    await page.screenshot({ path: shotPath });

    const stepIssues = [];
    const cartErr = await page.evaluate(() => {
      const sel = document.querySelector('.cart__errors, .errors, [data-cart-error]');
      return sel ? sel.textContent.trim() : null;
    });
    if (cartErr) stepIssues.push({ type: 'cart_error', severity: 'critical', message: `Cart error: ${cartErr}` });

    return { duration, screenshotPath: shotPath, issues: stepIssues };
  });
  steps.push(step4);
  issues.push(...step4.issues);

  // ----------------------------------------------------------------
  // STEP 5: Cart page
  // ----------------------------------------------------------------
  const step5 = await runStep('cart_page', async () => {
    const start = Date.now();
    await page.goto(`${storeUrl}/cart`, { waitUntil: 'networkidle', timeout });
    const duration = Date.now() - start;
    const shotPath = path.join(screenshotDir, `cart_${ts}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });

    const stepIssues = [];
    const cartEmpty = await page.evaluate(() => {
      const empty = document.querySelector('.cart--empty, .cart-empty, [data-cart-empty]');
      return !!empty;
    });
    if (cartEmpty) stepIssues.push({ type: 'cart_empty', severity: 'info', message: 'Cart is empty (product may not have been added)' });

    return { duration, screenshotPath: shotPath, issues: stepIssues };
  });
  steps.push(step5);
  issues.push(...step5.issues);

  // ----------------------------------------------------------------
  // STEP 6: Checkout
  // ----------------------------------------------------------------
  const step6 = await runStep('checkout', async () => {
    const start = Date.now();
    try {
      await page.goto(`${storeUrl}/checkout`, { waitUntil: 'networkidle', timeout });
    } catch (err) {
      return { duration: Date.now() - start, screenshotPath: null, issues: [{ type: 'checkout_timeout', severity: 'critical', message: err.message }] };
    }
    const duration = Date.now() - start;
    const shotPath = path.join(screenshotDir, `checkout_${ts}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });

    const stepIssues = [];
    if (duration > 10000) stepIssues.push({ type: 'performance', severity: 'critical', message: `Checkout loaded in ${duration}ms` });

    const errMsgs = await page.evaluate(() => {
      const sels = ['.error', '.alert-error', '[data-error]', '.notice--error'];
      return sels.flatMap((s) => Array.from(document.querySelectorAll(s)).map((el) => el.textContent.trim())).filter(Boolean);
    });
    if (errMsgs.length) stepIssues.push({ type: 'checkout_errors', severity: 'critical', message: 'Error messages on checkout', details: errMsgs });

    return { duration, screenshotPath: shotPath, issues: stepIssues };
  });
  steps.push(step6);
  issues.push(...step6.issues);

  await context.close();
  await browser.close();

  // Network errors summary
  if (networkErrors.length) {
    issues.push({ step: 'network', type: 'network_errors', severity: 'warning', message: `${networkErrors.length} network request(s) failed`, details: networkErrors.slice(0, 10) });
  }

  const overallStatus = issues.some((i) => i.severity === 'critical')
    ? 'critical'
    : issues.some((i) => i.severity === 'warning')
    ? 'warning'
    : 'ok';

  const result = {
    storeUrl,
    testedAt: new Date().toISOString(),
    overallStatus,
    steps,
    issues,
    networkErrors: networkErrors.length,
    consoleErrors: consoleErrors.length,
  };

  return result;
}

async function runStep(name, fn) {
  const start = Date.now();
  try {
    const result = await fn();
    return {
      name,
      status: result.issues?.some((i) => i.severity === 'critical') ? 'critical'
        : result.issues?.some((i) => i.severity === 'warning') ? 'warning'
        : result.issues?.some((i) => i.type === 'skipped') ? 'skipped'
        : 'ok',
      duration: result.duration ?? Date.now() - start,
      screenshotPath: result.screenshotPath ?? null,
      issues: result.issues ?? [],
      ...result,
    };
  } catch (err) {
    return {
      name,
      status: 'error',
      duration: Date.now() - start,
      screenshotPath: null,
      issues: [{ type: 'step_error', severity: 'critical', message: err.message }],
    };
  }
}

// Allow running directly: node fullFlow.js https://store.myshopify.com
if (require.main === module) {
  const url = process.argv[2];
  if (!url) {
    console.error('Usage: node fullFlow.js <storeUrl>');
    process.exit(1);
  }
  runFullFlow(url, { headless: true })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.overallStatus === 'critical' ? 1 : 0);
    })
    .catch((err) => {
      console.error('Fatal error:', err.message);
      process.exit(1);
    });
}

module.exports = { runFullFlow };
