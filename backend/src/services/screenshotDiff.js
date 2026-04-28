/**
 * Screenshot Diff Service
 *
 * Uses pixelmatch + pngjs to compare screenshots and generate red-highlight diff images.
 * Baselines and diffs are stored on disk under config.screenshots.dir.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PNG } = require('pngjs');
const pixelmatch = require('pixelmatch');
const sharp = require('sharp');
const { v4: uuidv4 } = require('uuid');

const config = require('../config');
const { query } = require('../db/connection');
const logger = require('../utils/logger');

class ScreenshotDiffService {
  constructor() {
    this._dir = config.screenshots.dir;
    this._ensureDir(this._dir);
    this._ensureDir(path.join(this._dir, 'baselines'));
    this._ensureDir(path.join(this._dir, 'diffs'));
  }

  _ensureDir(dir) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  // ---------------------------------------------------------------------------
  // URL → stable filename key
  // ---------------------------------------------------------------------------

  _urlKey(url) {
    return crypto.createHash('sha256').update(url).digest('hex').slice(0, 32);
  }

  // ---------------------------------------------------------------------------
  // Save a baseline screenshot to disk and record in DB
  // ---------------------------------------------------------------------------

  /**
   * Save a PNG buffer as the current baseline for (storeId, url).
   *
   * @param {string} storeId
   * @param {string} url
   * @param {Buffer} screenshotBuffer  - Raw PNG bytes
   * @param {string|null} [checkId]
   * @returns {Promise<{ id: string, filePath: string }>}
   */
  async saveBaseline(storeId, url, screenshotBuffer, checkId = null) {
    const urlKey = this._urlKey(url);
    const filename = `baseline_${storeId}_${urlKey}_${Date.now()}.png`;
    const filePath = path.join(this._dir, 'baselines', filename);

    // Convert to PNG (in case it's JPEG or WebP) then save
    await sharp(screenshotBuffer).png().toFile(filePath);

    const id = uuidv4();
    await query(
      `INSERT INTO screenshots (id, store_id, check_id, url, file_path, is_baseline, captured_at)
       VALUES (?, ?, ?, ?, ?, 1, NOW())`,
      [id, storeId, checkId, url, filePath]
    );

    logger.debug('[ScreenshotDiff] Baseline saved', { storeId, url, filePath });
    return { id, filePath };
  }

  // ---------------------------------------------------------------------------
  // Load the latest baseline from disk
  // ---------------------------------------------------------------------------

  /**
   * Retrieve the latest baseline PNG buffer for (storeId, url).
   *
   * @param {string} storeId
   * @param {string} url
   * @returns {Promise<{ id: string, filePath: string, buffer: Buffer } | null>}
   */
  async getBaseline(storeId, url) {
    const rows = await query(
      `SELECT id, file_path FROM screenshots
       WHERE store_id = ? AND url = ? AND is_baseline = 1
       ORDER BY captured_at DESC
       LIMIT 1`,
      [storeId, url]
    );

    if (!rows.length) return null;

    const { id, file_path: filePath } = rows[0];

    if (!fs.existsSync(filePath)) {
      logger.warn('[ScreenshotDiff] Baseline file missing on disk', { storeId, url, filePath });
      return null;
    }

    const buffer = fs.readFileSync(filePath);
    return { id, filePath, buffer };
  }

  // ---------------------------------------------------------------------------
  // Generate diff image with red highlights
  // ---------------------------------------------------------------------------

  /**
   * Create a diff PNG highlighting changed pixels in red.
   *
   * @param {Buffer} baselineBuffer  - Baseline PNG bytes
   * @param {Buffer} currentBuffer   - Current screenshot PNG bytes
   * @returns {Promise<{ diffBuffer: Buffer, pixelsDiff: number, totalPixels: number }>}
   */
  async generateDiffImage(baselineBuffer, currentBuffer) {
    // Decode both PNGs
    const baseline = PNG.sync.read(baselineBuffer);
    let current = PNG.sync.read(currentBuffer);

    // Resize current to match baseline dimensions if they differ
    if (baseline.width !== current.width || baseline.height !== current.height) {
      logger.debug('[ScreenshotDiff] Resizing current screenshot to match baseline', {
        baselineW: baseline.width, baselineH: baseline.height,
        currentW: current.width, currentH: current.height,
      });

      const resizedBuf = await sharp(currentBuffer)
        .resize(baseline.width, baseline.height, { fit: 'fill' })
        .png()
        .toBuffer();

      current = PNG.sync.read(resizedBuf);
    }

    const { width, height } = baseline;
    const totalPixels = width * height;

    const diff = new PNG({ width, height });

    const pixelsDiff = pixelmatch(
      baseline.data,
      current.data,
      diff.data,
      width,
      height,
      {
        threshold: 0.1,      // sensitivity (0=strict, 1=loose)
        includeAA: false,    // ignore anti-aliasing differences
        diffColor: [229, 62, 62], // red highlight (#e53e3e)
        alpha: 0.3,
      }
    );

    const diffBuffer = PNG.sync.write(diff);

    return { diffBuffer, pixelsDiff, totalPixels };
  }

  // ---------------------------------------------------------------------------
  // Compare two screenshots end-to-end
  // ---------------------------------------------------------------------------

  /**
   * Compare a baseline and a current screenshot.
   *
   * @param {Buffer} baselineBuffer
   * @param {Buffer} currentBuffer
   * @param {object} [options]
   * @param {string} [options.storeId]  - Used to build the diff filename
   * @param {string} [options.checkId]
   * @returns {Promise<{
   *   diffScore: number,       // 0 (identical) – 1 (completely different)
   *   diffImagePath: string | null,
   *   pixelsDiff: number,
   *   totalPixels: number,
   *   changed: boolean,        // true if diffScore > threshold
   * }>}
   */
  async compareScreenshots(baselineBuffer, currentBuffer, options = {}) {
    const { storeId = 'unknown', checkId = null } = options;
    const CHANGE_THRESHOLD = 0.02; // flag if > 2% pixels changed

    const { diffBuffer, pixelsDiff, totalPixels } =
      await this.generateDiffImage(baselineBuffer, currentBuffer);

    const diffScore = totalPixels > 0 ? pixelsDiff / totalPixels : 0;

    let diffImagePath = null;

    if (pixelsDiff > 0) {
      const filename = `diff_${storeId}_${checkId || uuidv4()}_${Date.now()}.png`;
      diffImagePath = path.join(this._dir, 'diffs', filename);
      fs.writeFileSync(diffImagePath, diffBuffer);

      logger.debug('[ScreenshotDiff] Diff image saved', {
        storeId,
        diffImagePath,
        pixelsDiff,
        diffScore: diffScore.toFixed(4),
      });
    }

    return {
      diffScore,
      diffImagePath,
      pixelsDiff,
      totalPixels,
      changed: diffScore > CHANGE_THRESHOLD,
    };
  }

  // ---------------------------------------------------------------------------
  // Compare against stored baseline for a store + URL
  // ---------------------------------------------------------------------------

  /**
   * High-level helper: fetch baseline from DB, compare, optionally promote current
   * to new baseline if nothing was stored before.
   *
   * @param {string} storeId
   * @param {string} url
   * @param {Buffer} currentBuffer   - Current screenshot PNG
   * @param {string|null} [checkId]
   * @returns {Promise<{ diffScore, diffImagePath, pixelsDiff, totalPixels, changed, baselineId, isFirstRun }>}
   */
  async compareWithStoredBaseline(storeId, url, currentBuffer, checkId = null) {
    const baseline = await this.getBaseline(storeId, url);

    if (!baseline) {
      // No baseline yet — save current as baseline and return clean result
      const saved = await this.saveBaseline(storeId, url, currentBuffer, checkId);
      logger.info('[ScreenshotDiff] No baseline found; current set as baseline', {
        storeId,
        url,
        baselineId: saved.id,
      });

      return {
        diffScore: 0,
        diffImagePath: null,
        pixelsDiff: 0,
        totalPixels: 0,
        changed: false,
        baselineId: saved.id,
        isFirstRun: true,
      };
    }

    const result = await this.compareScreenshots(baseline.buffer, currentBuffer, {
      storeId,
      checkId,
    });

    // Update screenshots table with diff score for the baseline record
    if (baseline.id && result.diffScore > 0) {
      await query(
        `UPDATE screenshots SET diff_score = ? WHERE id = ?`,
        [result.diffScore, baseline.id]
      );
    }

    return {
      ...result,
      baselineId: baseline.id,
      isFirstRun: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Promote a new baseline (e.g. after a planned redesign)
  // ---------------------------------------------------------------------------

  /**
   * Mark all existing baselines for a store+URL as non-baseline,
   * then save the new buffer as the canonical baseline.
   */
  async promoteBaseline(storeId, url, screenshotBuffer, checkId = null) {
    await query(
      `UPDATE screenshots SET is_baseline = 0 WHERE store_id = ? AND url = ? AND is_baseline = 1`,
      [storeId, url]
    );

    return this.saveBaseline(storeId, url, screenshotBuffer, checkId);
  }
}

module.exports = new ScreenshotDiffService();
