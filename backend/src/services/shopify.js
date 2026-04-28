/**
 * Shopify REST API service.
 *
 * Usage:
 *   const client = new ShopifyService(store.domain, store.access_token);
 *   const products = await client.getProducts();
 */

const axios = require('axios');
const config = require('../config');
const logger = require('../utils/logger');

const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1000; // exponential back-off base

class ShopifyService {
  /**
   * @param {string} domain      - e.g. "my-store.myshopify.com"
   * @param {string} accessToken - Shopify Admin API access token
   */
  constructor(domain, accessToken) {
    if (!domain || !accessToken) {
      throw new Error('ShopifyService requires domain and accessToken');
    }

    this.domain = domain.replace(/^https?:\/\//, '').replace(/\/$/, '');
    this.accessToken = accessToken;
    this.apiVersion = config.shopify.apiVersion;
    this.baseUrl = `https://${this.domain}/admin/api/${this.apiVersion}`;

    this._client = axios.create({
      baseURL: this.baseUrl,
      headers: {
        'X-Shopify-Access-Token': this.accessToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: 20000,
    });

    // Track the last known rate-limit headers
    this._rateLimitInfo = null;

    // Attach response interceptor to capture rate-limit headers
    this._client.interceptors.response.use(
      (response) => {
        this._parseRateLimitHeaders(response.headers);
        return response;
      },
      (error) => {
        if (error.response) {
          this._parseRateLimitHeaders(error.response.headers);
        }
        return Promise.reject(error);
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  _parseRateLimitHeaders(headers) {
    const callLimit = headers['x-shopify-shop-api-call-limit']; // "n/m"
    if (callLimit) {
      const [used, max] = callLimit.split('/').map(Number);
      this._rateLimitInfo = { used, max, remaining: max - used };
    }
  }

  /**
   * Make a GET request with automatic retry + exponential back-off.
   * Handles 429 (rate limit) by waiting for the Retry-After header value.
   */
  async _get(path, params = {}) {
    let attempt = 0;

    while (attempt <= MAX_RETRIES) {
      try {
        const response = await this._client.get(path, { params });
        return response;
      } catch (err) {
        const status = err.response?.status;
        const isRetryable = status === 429 || status === 503 || !status;

        if (!isRetryable || attempt === MAX_RETRIES) {
          this._throwNormalized(err);
        }

        let delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt);

        if (status === 429) {
          const retryAfter = parseFloat(err.response.headers['retry-after'] || '2');
          delay = retryAfter * 1000;
          logger.warn(`[Shopify] Rate limited on ${this.domain}. Waiting ${delay}ms`, {
            path,
            attempt,
          });
        } else {
          logger.warn(`[Shopify] Request error (${status}), retrying in ${delay}ms`, {
            path,
            attempt,
            error: err.message,
          });
        }

        await this._sleep(delay);
        attempt++;
      }
    }
  }

  _throwNormalized(err) {
    const status = err.response?.status;
    const shopifyErrors = err.response?.data?.errors;
    const message = shopifyErrors
      ? JSON.stringify(shopifyErrors)
      : err.message;

    const normalized = new Error(`Shopify API error (${status}): ${message}`);
    normalized.status = status;
    normalized.shopifyErrors = shopifyErrors;
    throw normalized;
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Follow Shopify's Link header pagination and collect all pages.
   * @param {string} path    - API path (e.g. '/products.json')
   * @param {string} dataKey - Root key in the JSON response (e.g. 'products')
   * @param {object} params  - Query parameters
   * @param {number} limit   - Items per page (max 250)
   */
  async _getAll(path, dataKey, params = {}, limit = 250) {
    const results = [];
    let nextPageInfo = null;
    let isFirstPage = true;

    while (isFirstPage || nextPageInfo) {
      const queryParams = isFirstPage
        ? { ...params, limit }
        : { limit, page_info: nextPageInfo };

      const response = await this._get(path, queryParams);
      const items = response.data[dataKey] || [];
      results.push(...items);

      // Parse Link header for cursor-based pagination
      nextPageInfo = this._extractNextPageInfo(response.headers['link']);
      isFirstPage = false;
    }

    return results;
  }

  /**
   * Parse Shopify's Link header and extract the next page_info cursor.
   * Example: <https://...?page_info=abc&limit=250>; rel="next"
   */
  _extractNextPageInfo(linkHeader) {
    if (!linkHeader) return null;

    const parts = linkHeader.split(',');
    for (const part of parts) {
      const [urlPart, relPart] = part.trim().split(';');
      if (relPart && relPart.trim() === 'rel="next"') {
        const match = urlPart.match(/[?&]page_info=([^&>]+)/);
        if (match) return match[1];
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Public API methods
  // ---------------------------------------------------------------------------

  /**
   * Get all products (paginated).
   * @param {object} [filters] - Optional Shopify product filters (status, vendor, etc.)
   * @returns {Promise<object[]>} Normalized product list
   */
  async getProducts(filters = {}) {
    logger.debug(`[Shopify] getProducts ${this.domain}`, { filters });
    const raw = await this._getAll('/products.json', 'products', filters);
    return raw.map(this._normalizeProduct);
  }

  /**
   * Get a single product by ID.
   * @param {string|number} id
   * @returns {Promise<object>} Normalized product
   */
  async getProduct(id) {
    logger.debug(`[Shopify] getProduct ${this.domain} id=${id}`);
    const response = await this._get(`/products/${id}.json`);
    return this._normalizeProduct(response.data.product);
  }

  /**
   * Get all variants for a product.
   * @param {string|number} productId
   * @returns {Promise<object[]>}
   */
  async getVariants(productId) {
    logger.debug(`[Shopify] getVariants ${this.domain} productId=${productId}`);
    const raw = await this._getAll(
      `/products/${productId}/variants.json`,
      'variants'
    );
    return raw.map(this._normalizeVariant);
  }

  /**
   * Get all custom collections + smart collections.
   * @returns {Promise<object[]>}
   */
  async getCollections() {
    logger.debug(`[Shopify] getCollections ${this.domain}`);
    const [custom, smart] = await Promise.all([
      this._getAll('/custom_collections.json', 'custom_collections'),
      this._getAll('/smart_collections.json', 'smart_collections'),
    ]);

    return [
      ...custom.map((c) => this._normalizeCollection(c, 'custom')),
      ...smart.map((c) => this._normalizeCollection(c, 'smart')),
    ];
  }

  /**
   * Get inventory levels for all locations.
   * @returns {Promise<object[]>}
   */
  async getInventoryLevels() {
    logger.debug(`[Shopify] getInventoryLevels ${this.domain}`);
    const raw = await this._getAll('/inventory_levels.json', 'inventory_levels');
    return raw;
  }

  /**
   * Get shop info.
   * @returns {Promise<object>}
   */
  async getShop() {
    logger.debug(`[Shopify] getShop ${this.domain}`);
    const response = await this._get('/shop.json');
    return response.data.shop;
  }

  /**
   * Get recent orders.
   * @param {object} [params] - e.g. { status: 'any', limit: 50 }
   * @returns {Promise<object[]>}
   */
  async getOrders(params = { status: 'any' }) {
    logger.debug(`[Shopify] getOrders ${this.domain}`, { params });
    return this._getAll('/orders.json', 'orders', params);
  }

  /**
   * Returns current rate limit status.
   * Triggers a lightweight call if no data cached yet.
   * @returns {Promise<{ used: number, max: number, remaining: number }>}
   */
  async checkRateLimit() {
    if (!this._rateLimitInfo) {
      // Make a cheap call to populate the header info
      await this._get('/shop.json');
    }
    return this._rateLimitInfo || { used: 0, max: 40, remaining: 40 };
  }

  // ---------------------------------------------------------------------------
  // Normalisers — strip Shopify clutter, keep what Pulse needs
  // ---------------------------------------------------------------------------

  _normalizeProduct(p) {
    return {
      id: String(p.id),
      title: p.title,
      handle: p.handle,
      vendor: p.vendor,
      productType: p.product_type,
      status: p.status, // 'active' | 'draft' | 'archived'
      tags: p.tags ? p.tags.split(', ').filter(Boolean) : [],
      publishedAt: p.published_at,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
      variantCount: (p.variants || []).length,
      variants: (p.variants || []).map(ShopifyService.prototype._normalizeVariant),
      images: (p.images || []).map((img) => ({
        id: String(img.id),
        src: img.src,
        altText: img.alt,
        position: img.position,
      })),
      options: p.options || [],
    };
  }

  _normalizeVariant(v) {
    return {
      id: String(v.id),
      productId: String(v.product_id),
      title: v.title,
      sku: v.sku,
      price: parseFloat(v.price),
      compareAtPrice: v.compare_at_price ? parseFloat(v.compare_at_price) : null,
      inventoryQuantity: v.inventory_quantity,
      inventoryManagement: v.inventory_management,
      inventoryPolicy: v.inventory_policy,
      weight: v.weight,
      weightUnit: v.weight_unit,
      requiresShipping: v.requires_shipping,
      taxable: v.taxable,
      barcode: v.barcode,
      position: v.position,
      option1: v.option1,
      option2: v.option2,
      option3: v.option3,
      createdAt: v.created_at,
      updatedAt: v.updated_at,
    };
  }

  _normalizeCollection(c, type) {
    return {
      id: String(c.id),
      type,
      title: c.title,
      handle: c.handle,
      publishedAt: c.published_at,
      updatedAt: c.updated_at,
      sortOrder: c.sort_order,
      bodyHtml: c.body_html,
      image: c.image ? c.image.src : null,
    };
  }
}

module.exports = ShopifyService;
