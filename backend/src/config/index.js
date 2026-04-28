require('dotenv').config();

module.exports = {
  server: {
    port: parseInt(process.env.PORT) || 3000,
    env: process.env.NODE_ENV || 'development',
    apiSecret: process.env.API_SECRET || 'change-me',
  },
  db: {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT) || 3306,
    database: process.env.DB_NAME || 'pulse_db',
    user: process.env.DB_USER || 'pulse_user',
    password: process.env.DB_PASSWORD || 'pulse_password',
    connectionLimit: 20,
    waitForConnections: true,
    queueLimit: 0,
  },
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT) || 6379,
    password: process.env.REDIS_PASSWORD || undefined,
    maxRetriesPerRequest: null,
  },
  shopify: {
    shopDomain: process.env.SHOPIFY_SHOP_DOMAIN,
    accessToken: process.env.SHOPIFY_ACCESS_TOKEN,
    apiVersion: process.env.SHOPIFY_API_VERSION || '2024-01',
  },
  slack: {
    botToken: process.env.SLACK_BOT_TOKEN,
    channelId: process.env.SLACK_CHANNEL_ID,
  },
  email: {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.SMTP_PORT) || 587,
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    from: process.env.ALERT_EMAIL_FROM || 'pulse@yourcompany.com',
    to: process.env.ALERT_EMAIL_TO || 'team@yourcompany.com',
  },
  aiEngine: {
    url: process.env.AI_ENGINE_URL || 'http://localhost:8000',
    timeout: 30000,
  },
  screenshots: {
    dir: process.env.SCREENSHOT_DIR || '/tmp/pulse/screenshots',
  },
  checks: {
    syntheticIntervalMs: 5 * 60 * 1000,   // 5 min
    shopifyScanIntervalMs: 15 * 60 * 1000, // 15 min
    maxRetries: 3,
    retryDelayMs: 5000,
  },
  alerting: {
    groupingWindowMs: 10 * 60 * 1000, // 10 min dedup window
    cooldownMs: 30 * 60 * 1000,       // 30 min cooldown per issue type
  },
};
