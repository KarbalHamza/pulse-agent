'use strict';

/**
 * visualCapture.js
 * Screenshot capture utilities for Pulse monitoring.
 * Provides full-page, element-level, and network-idle captures.
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-setuid-sandbox',
  '--no-first-run',
  '--no-zygote',
  '--disable-extensions',
];

const DEFAULT_TIMEOUT = 30000;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

function ensureDir(dir) {
  const d = path.dirname(dir);
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

async function launchBrowser(headless = true) {
  return chromium.launch({ headless, args: LAUNCH_ARGS });
}

async function newPage(context, timeout = DEFAULT_TIMEOUT) {
  const page = await context.newPage();
  page.setDefaultTimeout(timeout);
  return page;
}

/**
 * Capture a full-page screenshot of a URL.
 * @param {string} url - Page URL
 * @param {string} outputPath - Absolute path to save the PNG
 * @param {object} [options]
 * @param {number} [options.timeout=30000]
 * @param {object} [options.viewport]
 * @param {string} [options.waitUntil='networkidle']
 * @returns {Promise<CaptureResult>}
 */
async function captureFullPage(url, outputPath, options = {}) {
  const {
    timeout = DEFAULT_TIMEOUT,
    viewport = DEFAULT_VIEWPORT,
    waitUntil = 'networkidle',
  } = options;

  ensureDir(outputPath);

  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  const page = await newPage(context, timeout);

  const networkErrors = [];
  const consoleErrors = [];
  page.on('requestfailed', (r) => networkErrors.push({ url: r.url(), failure: r.failure()?.errorText }));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  const start = Date.now();
  let httpStatus = null;

  try {
    const response = await page.goto(url, { waitUntil, timeout });
    httpStatus = response ? response.status() : null;
    await page.screenshot({ path: outputPath, fullPage: true });
  } finally {
    await context.close();
    await browser.close();
  }

  const duration = Date.now() - start;
  const stat = fs.existsSync(outputPath) ? fs.statSync(outputPath) : null;

  return {
    url,
    outputPath,
    duration,
    httpStatus,
    fileSize: stat ? stat.size : 0,
    networkErrors: networkErrors.length,
    consoleErrors: consoleErrors.length,
    success: fs.existsSync(outputPath) && (stat?.size ?? 0) > 0,
  };
}

/**
 * Capture a screenshot of a specific element on a page.
 * @param {string} url - Page URL
 * @param {string} selector - CSS selector for the element
 * @param {string} outputPath - Absolute path to save the PNG
 * @param {object} [options]
 * @returns {Promise<CaptureResult>}
 */
async function captureElement(url, selector, outputPath, options = {}) {
  const {
    timeout = DEFAULT_TIMEOUT,
    viewport = DEFAULT_VIEWPORT,
    waitUntil = 'networkidle',
    scrollIntoView = true,
  } = options;

  ensureDir(outputPath);

  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  const page = await newPage(context, timeout);

  const start = Date.now();
  let httpStatus = null;
  let elementFound = false;
  let elementVisible = false;

  try {
    const response = await page.goto(url, { waitUntil, timeout });
    httpStatus = response ? response.status() : null;

    const element = await page.$(selector);
    if (!element) {
      throw new Error(`Element not found: "${selector}" on ${url}`);
    }

    elementFound = true;
    elementVisible = await element.isVisible();

    if (scrollIntoView) {
      await element.scrollIntoViewIfNeeded();
      // Small wait for any scroll-triggered animations
      await page.waitForTimeout(300);
    }

    await element.screenshot({ path: outputPath });
  } finally {
    await context.close();
    await browser.close();
  }

  const duration = Date.now() - start;
  const stat = fs.existsSync(outputPath) ? fs.statSync(outputPath) : null;

  return {
    url,
    selector,
    outputPath,
    duration,
    httpStatus,
    elementFound,
    elementVisible,
    fileSize: stat ? stat.size : 0,
    success: fs.existsSync(outputPath) && (stat?.size ?? 0) > 0,
  };
}

/**
 * Capture a screenshot after waiting for network to be idle.
 * More reliable for SPAs and pages with heavy async loading.
 * @param {string} url - Page URL
 * @param {string} outputPath - Absolute path to save the PNG
 * @param {number} [timeoutMs=30000] - Max wait time
 * @param {object} [options]
 * @returns {Promise<CaptureResult>}
 */
async function captureWithNetworkIdle(url, outputPath, timeoutMs = DEFAULT_TIMEOUT, options = {}) {
  const {
    viewport = DEFAULT_VIEWPORT,
    idleTime = 500,
    fullPage = true,
    waitForSelector = null,
  } = options;

  ensureDir(outputPath);

  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors: true });
  const page = await newPage(context, timeoutMs);

  const pendingRequests = new Set();
  let idleTimer = null;
  let networkIdleResolved = false;

  const networkIdlePromise = new Promise((resolve) => {
    function checkIdle() {
      if (pendingRequests.size === 0) {
        idleTimer = setTimeout(() => {
          networkIdleResolved = true;
          resolve();
        }, idleTime);
      }
    }

    page.on('request', (req) => {
      pendingRequests.add(req.url());
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    });

    page.on('requestfinished', (req) => {
      pendingRequests.delete(req.url());
      checkIdle();
    });

    page.on('requestfailed', (req) => {
      pendingRequests.delete(req.url());
      checkIdle();
    });

    // Also resolve on timeout
    setTimeout(resolve, timeoutMs);
  });

  const start = Date.now();
  let httpStatus = null;

  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    httpStatus = response ? response.status() : null;

    // Wait for network idle or specific selector
    const waitPromises = [networkIdlePromise];
    if (waitForSelector) {
      waitPromises.push(
        page.waitForSelector(waitForSelector, { timeout: timeoutMs }).catch(() => null)
      );
    }

    await Promise.race([
      Promise.all(waitPromises),
      page.waitForTimeout(timeoutMs),
    ]);

    await page.screenshot({ path: outputPath, fullPage });
  } finally {
    await context.close();
    await browser.close();
  }

  const duration = Date.now() - start;
  const stat = fs.existsSync(outputPath) ? fs.statSync(outputPath) : null;

  return {
    url,
    outputPath,
    duration,
    httpStatus,
    fileSize: stat ? stat.size : 0,
    networkIdleReached: networkIdleResolved,
    success: fs.existsSync(outputPath) && (stat?.size ?? 0) > 0,
  };
}

/**
 * Capture multiple URLs in sequence and return all results.
 * @param {Array<{url: string, outputPath: string, type?: 'full'|'idle'}>} captures
 * @param {object} [options]
 * @returns {Promise<CaptureResult[]>}
 */
async function captureBatch(captures, options = {}) {
  const results = [];
  for (const capture of captures) {
    try {
      let result;
      if (capture.type === 'idle') {
        result = await captureWithNetworkIdle(capture.url, capture.outputPath, options.timeout, options);
      } else if (capture.selector) {
        result = await captureElement(capture.url, capture.selector, capture.outputPath, options);
      } else {
        result = await captureFullPage(capture.url, capture.outputPath, options);
      }
      results.push(result);
    } catch (err) {
      results.push({
        url: capture.url,
        outputPath: capture.outputPath,
        success: false,
        error: err.message,
        duration: 0,
        fileSize: 0,
      });
    }
  }
  return results;
}

// CLI: node visualCapture.js <mode> <url> <outputPath> [selector]
// Modes: full, element, idle
if (require.main === module) {
  const [, , mode, url, outputPath, selector] = process.argv;

  if (!mode || !url || !outputPath) {
    console.error('Usage: node visualCapture.js <full|element|idle> <url> <outputPath> [selector]');
    process.exit(1);
  }

  const run = async () => {
    if (mode === 'element') {
      if (!selector) { console.error('selector required for element mode'); process.exit(1); }
      return captureElement(url, selector, outputPath);
    } else if (mode === 'idle') {
      return captureWithNetworkIdle(url, outputPath);
    } else {
      return captureFullPage(url, outputPath);
    }
  };

  run()
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.success ? 0 : 1);
    })
    .catch((err) => {
      console.error('Fatal:', err.message);
      process.exit(1);
    });
}

module.exports = { captureFullPage, captureElement, captureWithNetworkIdle, captureBatch };
