'use strict';

/**
 * checkoutFlow.js
 * Focused Playwright script for Shopify checkout and cart validation.
 * Tests /checkout and /cart pages, payment form rendering, error detection,
 * and script loading failures.
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || path.join(__dirname, '../../storage/screenshots/checkout');

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-setuid-sandbox',
  '--no-first-run',
  '--no-zygote',
  '--disable-extensions',
];

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/**
 * Test results container
 */
function makeTestResult(name) {
  return { name, status: 'ok', duration: 0, screenshotPath: null, issues: [], details: {} };
}

/**
 * Run the full checkout flow test for a Shopify store.
 * @param {string} storeUrl - Base store URL
 * @param {object} [options]
 * @returns {Promise<CheckoutFlowResult>}
 */
async function runCheckoutFlow(storeUrl, options = {}) {
  const {
    headless = true,
    timeout = 30000,
    screenshotDir = SCREENSHOT_DIR,
  } = options;

  ensureDir(screenshotDir);

  const browser = await chromium.launch({ headless, args: LAUNCH_ARGS });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    ignoreHTTPSErrors: true,
    userAgent: 'Mozilla/5.0 (compatible; PulseMonitor/1.0)',
  });

  const page = await context.newPage();
  page.setDefaultTimeout(timeout);

  const ts = Date.now();
  const results = [];
  const scriptFailures = [];
  const networkErrors = [];

  // Track failed script loads
  page.on('requestfailed', (req) => {
    const url = req.url();
    networkErrors.push({ url, failure: req.failure()?.errorText });
    if (url.endsWith('.js') || url.includes('.js?')) {
      scriptFailures.push({ url, failure: req.failure()?.errorText });
    }
  });

  // ----------------------------------------------------------------
  // TEST 1: Cart page (/cart)
  // ----------------------------------------------------------------
  const cartTest = makeTestResult('cart_page');
  try {
    const start = Date.now();
    const response = await page.goto(`${storeUrl}/cart`, { waitUntil: 'networkidle', timeout });
    cartTest.duration = Date.now() - start;
    cartTest.details.httpStatus = response ? response.status() : null;
    cartTest.details.finalUrl = page.url();

    const shotPath = path.join(screenshotDir, `cart_${ts}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });
    cartTest.screenshotPath = shotPath;

    // Check for server-side errors
    if (cartTest.details.httpStatus && cartTest.details.httpStatus >= 500) {
      cartTest.issues.push({ type: 'server_error', severity: 'critical', message: `Cart page returned HTTP ${cartTest.details.httpStatus}` });
    }

    // Check cart structure
    const cartContent = await page.evaluate(() => {
      return {
        hasForm: !!document.querySelector('form[action*="/cart"]'),
        hasCheckoutButton: !!document.querySelector('[name="checkout"], a[href*="/checkout"], button:has-text("Checkout")'),
        isEmpty: !!document.querySelector('.cart--empty, .cart-empty, [data-cart-empty]'),
        errorMessages: Array.from(document.querySelectorAll('.error, .alert-danger, .notice--error'))
          .map((el) => el.textContent.trim())
          .filter(Boolean),
      };
    });

    cartTest.details.cartContent = cartContent;

    if (!cartContent.hasForm && !cartContent.isEmpty) {
      cartTest.issues.push({ type: 'cart_no_form', severity: 'warning', message: 'Cart page has no cart form element' });
    }
    if (!cartContent.hasCheckoutButton && !cartContent.isEmpty) {
      cartTest.issues.push({ type: 'no_checkout_button', severity: 'warning', message: 'Cart page has no checkout button' });
    }
    if (cartContent.errorMessages.length) {
      cartTest.issues.push({ type: 'cart_error_messages', severity: 'critical', message: `Cart shows error messages: ${cartContent.errorMessages.slice(0, 2).join('; ')}` });
    }

    if (cartTest.duration > 10000) {
      cartTest.issues.push({ type: 'slow_load', severity: 'critical', message: `Cart loaded in ${cartTest.duration}ms` });
    } else if (cartTest.duration > 5000) {
      cartTest.issues.push({ type: 'slow_load', severity: 'warning', message: `Cart loaded in ${cartTest.duration}ms` });
    }
  } catch (err) {
    cartTest.issues.push({ type: 'load_failure', severity: 'critical', message: `Cart page failed to load: ${err.message}` });
  }
  cartTest.status = _deriveStatus(cartTest.issues);
  results.push(cartTest);

  // ----------------------------------------------------------------
  // TEST 2: Checkout page (/checkout)
  // ----------------------------------------------------------------
  const checkoutTest = makeTestResult('checkout_page');
  try {
    const start = Date.now();
    const response = await page.goto(`${storeUrl}/checkout`, { waitUntil: 'networkidle', timeout });
    checkoutTest.duration = Date.now() - start;
    checkoutTest.details.httpStatus = response ? response.status() : null;
    checkoutTest.details.finalUrl = page.url();

    const shotPath = path.join(screenshotDir, `checkout_${ts}.png`);
    await page.screenshot({ path: shotPath, fullPage: true });
    checkoutTest.screenshotPath = shotPath;

    const isOnCheckout = page.url().includes('checkout');
    const isRedirectedToCart = page.url().includes('/cart') && !page.url().includes('checkout');

    if (isRedirectedToCart) {
      checkoutTest.issues.push({ type: 'empty_cart_redirect', severity: 'info', message: 'Checkout redirected to cart — cart is empty (expected if not adding to cart first)' });
    }

    if (isOnCheckout) {
      const checkoutContent = await page.evaluate(() => {
        return {
          hasContactSection: !!document.querySelector('#email, input[name="email"], [data-customer-email]'),
          hasShippingSection: !!document.querySelector('#address1, input[name*="address"], [data-shipping-address]'),
          hasPaymentSection: !!document.querySelector('.payment-method-list, [data-payment-subform], iframe[name*="card"]'),
          hasOrderSummary: !!document.querySelector('.order-summary, .checkout-order-summary, [data-order-summary]'),
          errorMessages: Array.from(document.querySelectorAll('.error, .alert-error, [data-error], .notice--error, .banner--error'))
            .map((el) => el.textContent.trim())
            .filter(Boolean),
          pageTitle: document.title,
        };
      });

      checkoutTest.details.checkoutContent = checkoutContent;

      if (!checkoutContent.hasContactSection) {
        checkoutTest.issues.push({ type: 'missing_contact_form', severity: 'warning', message: 'Checkout missing contact/email section' });
      }
      if (!checkoutContent.hasOrderSummary) {
        checkoutTest.issues.push({ type: 'missing_order_summary', severity: 'warning', message: 'Checkout missing order summary' });
      }
      if (checkoutContent.errorMessages.length) {
        checkoutTest.issues.push({
          type: 'checkout_error_messages',
          severity: 'critical',
          message: `Checkout page shows errors: ${checkoutContent.errorMessages.slice(0, 2).join('; ')}`,
          details: checkoutContent.errorMessages,
        });
      }
    }

    if (checkoutTest.duration > 15000) {
      checkoutTest.issues.push({ type: 'slow_load', severity: 'critical', message: `Checkout loaded in ${checkoutTest.duration}ms` });
    } else if (checkoutTest.duration > 7000) {
      checkoutTest.issues.push({ type: 'slow_load', severity: 'warning', message: `Checkout loaded in ${checkoutTest.duration}ms` });
    }
  } catch (err) {
    checkoutTest.issues.push({ type: 'load_failure', severity: 'critical', message: `Checkout page failed to load: ${err.message}` });
  }
  checkoutTest.status = _deriveStatus(checkoutTest.issues);
  results.push(checkoutTest);

  // ----------------------------------------------------------------
  // TEST 3: Payment form rendering (requires items in cart)
  // ----------------------------------------------------------------
  const paymentTest = makeTestResult('payment_form');
  const checkoutUrl = page.url();
  if (checkoutUrl.includes('checkout')) {
    try {
      // Try to fill the contact step to advance to payment
      const emailField = await page.$('#email, input[name="email"]').catch(() => null);
      if (emailField) {
        await emailField.fill('test@pulse-monitor.app');
        const continueBtn = await page.$('button[data-trekkie-id="continue_to_shipping_button"], button:has-text("Continue to shipping"), .step__footer__continue-btn').catch(() => null);
        if (continueBtn) {
          await continueBtn.click();
          await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => null);
        }
      }

      const paymentContent = await page.evaluate(() => {
        const iframes = Array.from(document.querySelectorAll('iframe'))
          .map((f) => ({ src: f.src, name: f.name, id: f.id }));
        return {
          hasPaymentForm: !!document.querySelector('.payment-method-list, [data-payment-subform], .payment-form'),
          paymentIframes: iframes.filter((f) => f.src.includes('pay') || f.name.includes('card') || f.id.includes('card')),
          hasCardField: !!document.querySelector('input[name*="card"], [data-card-number], iframe[title*="Card"]'),
          braintreeLoaded: typeof window.braintree !== 'undefined',
          stripeLoaded: typeof window.Stripe !== 'undefined',
        };
      });

      paymentTest.details.paymentContent = paymentContent;

      const shotPath = path.join(screenshotDir, `payment_${ts}.png`);
      await page.screenshot({ path: shotPath, fullPage: false });
      paymentTest.screenshotPath = shotPath;

      if (!paymentContent.hasPaymentForm && !paymentContent.hasCardField && paymentContent.paymentIframes.length === 0) {
        paymentTest.issues.push({ type: 'payment_form_missing', severity: 'warning', message: 'Payment form or card iframes not detected on checkout' });
      }
    } catch (err) {
      paymentTest.issues.push({ type: 'payment_check_error', severity: 'info', message: `Payment form check encountered error: ${err.message}` });
    }
  } else {
    paymentTest.issues.push({ type: 'skipped', severity: 'info', message: 'Skipped — checkout not reachable (empty cart or redirect)' });
  }
  paymentTest.status = _deriveStatus(paymentTest.issues);
  results.push(paymentTest);

  // ----------------------------------------------------------------
  // TEST 4: Script loading failures
  // ----------------------------------------------------------------
  const scriptTest = makeTestResult('script_loading');
  scriptTest.details.failedScripts = scriptFailures;
  scriptTest.details.totalNetworkErrors = networkErrors.length;

  if (scriptFailures.length > 0) {
    const criticalScripts = scriptFailures.filter((s) =>
      s.url.includes('checkout') || s.url.includes('shopify') || s.url.includes('payment')
    );
    const thirdPartyScripts = scriptFailures.filter((s) =>
      !s.url.includes('cdn.shopify') && !s.url.includes('checkout.shopify')
    );

    if (criticalScripts.length > 0) {
      scriptTest.issues.push({
        type: 'critical_script_failure',
        severity: 'critical',
        message: `${criticalScripts.length} critical Shopify script(s) failed to load`,
        details: criticalScripts.map((s) => s.url).slice(0, 5),
      });
    }
    if (thirdPartyScripts.length > 0) {
      scriptTest.issues.push({
        type: 'third_party_script_failure',
        severity: 'warning',
        message: `${thirdPartyScripts.length} third-party script(s) failed to load`,
        details: thirdPartyScripts.map((s) => s.url).slice(0, 5),
      });
    }
  }
  scriptTest.status = _deriveStatus(scriptTest.issues);
  results.push(scriptTest);

  await context.close();
  await browser.close();

  const overallStatus = results.some((r) => r.status === 'critical')
    ? 'critical'
    : results.some((r) => r.status === 'warning')
    ? 'warning'
    : 'ok';

  return {
    storeUrl,
    testedAt: new Date().toISOString(),
    overallStatus,
    tests: results,
    summary: {
      passed: results.filter((r) => r.status === 'ok').length,
      warnings: results.filter((r) => r.status === 'warning').length,
      critical: results.filter((r) => r.status === 'critical').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
    },
    scriptFailures: scriptFailures.length,
    networkErrors: networkErrors.length,
  };
}

function _deriveStatus(issues) {
  if (!issues || issues.length === 0) return 'ok';
  if (issues.some((i) => i.severity === 'critical' && i.type !== 'skipped')) return 'critical';
  if (issues.some((i) => i.severity === 'warning')) return 'warning';
  if (issues.every((i) => i.type === 'skipped')) return 'skipped';
  return 'ok';
}

// Direct invocation: node checkoutFlow.js https://store.myshopify.com
if (require.main === module) {
  const url = process.argv[2];
  if (!url) {
    console.error('Usage: node checkoutFlow.js <storeUrl>');
    process.exit(1);
  }
  runCheckoutFlow(url)
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.overallStatus === 'critical' ? 1 : 0);
    })
    .catch((err) => {
      console.error('Fatal:', err.message);
      process.exit(1);
    });
}

module.exports = { runCheckoutFlow };
