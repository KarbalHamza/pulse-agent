-- Pulse DB Schema v1

CREATE DATABASE IF NOT EXISTS pulse_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE pulse_db;

-- Stores being monitored
CREATE TABLE IF NOT EXISTS stores (
  id           VARCHAR(36)  NOT NULL PRIMARY KEY,
  name         VARCHAR(255) NOT NULL,
  domain       VARCHAR(255) NOT NULL UNIQUE,
  access_token VARCHAR(255) NOT NULL,
  plan         ENUM('starter','growth','enterprise') NOT NULL DEFAULT 'starter',
  active       TINYINT(1)   NOT NULL DEFAULT 1,
  config       JSON         NULL COMMENT 'Per-store config overrides',
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_domain (domain),
  INDEX idx_active (active)
) ENGINE=InnoDB;

-- Checks run against stores
CREATE TABLE IF NOT EXISTS checks (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  store_id    VARCHAR(36)  NOT NULL,
  type        ENUM('synthetic','shopify_scan','frontend_error','webhook') NOT NULL,
  status      ENUM('pending','running','passed','failed','error') NOT NULL DEFAULT 'pending',
  started_at  DATETIME     NULL,
  finished_at DATETIME     NULL,
  duration_ms INT          NULL,
  result      JSON         NULL COMMENT 'Full result payload',
  error       TEXT         NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_store_type (store_id, type),
  INDEX idx_status (status),
  INDEX idx_created (created_at),
  CONSTRAINT fk_checks_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Issues / anomalies detected
CREATE TABLE IF NOT EXISTS issues (
  id            VARCHAR(36)   NOT NULL PRIMARY KEY,
  store_id      VARCHAR(36)   NOT NULL,
  check_id      VARCHAR(36)   NULL,
  fingerprint   VARCHAR(64)   NOT NULL COMMENT 'SHA256 of issue type+details for deduplication',
  type          VARCHAR(100)  NOT NULL,
  severity      ENUM('critical','warning','info') NOT NULL,
  title         VARCHAR(500)  NOT NULL,
  description   TEXT          NULL,
  cause         TEXT          NULL,
  fix_suggestion TEXT         NULL,
  impact        TEXT          NULL,
  url           VARCHAR(2083) NULL,
  payload       JSON          NULL COMMENT 'Raw issue data',
  ai_analysis   JSON          NULL COMMENT 'AI engine analysis result',
  status        ENUM('open','acknowledged','resolved') NOT NULL DEFAULT 'open',
  first_seen    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  occurrence_count INT        NOT NULL DEFAULT 1,
  resolved_at   DATETIME      NULL,
  INDEX idx_store_status (store_id, status),
  INDEX idx_fingerprint (fingerprint),
  INDEX idx_severity (severity),
  INDEX idx_last_seen (last_seen),
  CONSTRAINT fk_issues_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE,
  CONSTRAINT fk_issues_check FOREIGN KEY (check_id) REFERENCES checks(id) ON DELETE SET NULL
) ENGINE=InnoDB;

-- Alert records (deduplication + rate limiting)
CREATE TABLE IF NOT EXISTS alerts (
  id           VARCHAR(36)  NOT NULL PRIMARY KEY,
  store_id     VARCHAR(36)  NOT NULL,
  issue_id     VARCHAR(36)  NOT NULL,
  channel      ENUM('slack','email','webhook') NOT NULL,
  status       ENUM('pending','sent','failed') NOT NULL DEFAULT 'pending',
  sent_at      DATETIME     NULL,
  error        TEXT         NULL,
  payload      JSON         NULL,
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_issue (issue_id),
  INDEX idx_store_channel (store_id, channel),
  CONSTRAINT fk_alerts_store  FOREIGN KEY (store_id)  REFERENCES stores(id)  ON DELETE CASCADE,
  CONSTRAINT fk_alerts_issue  FOREIGN KEY (issue_id)  REFERENCES issues(id)  ON DELETE CASCADE
) ENGINE=InnoDB;

-- Frontend error events from JS injection
CREATE TABLE IF NOT EXISTS frontend_errors (
  id          VARCHAR(36)   NOT NULL PRIMARY KEY,
  store_id    VARCHAR(36)   NOT NULL,
  session_id  VARCHAR(64)   NULL,
  error_type  VARCHAR(100)  NOT NULL,
  message     TEXT          NOT NULL,
  stack       TEXT          NULL,
  url         VARCHAR(2083) NULL,
  line_no     INT           NULL,
  col_no      INT           NULL,
  user_agent  TEXT          NULL,
  extra       JSON          NULL,
  occurred_at DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_store_type (store_id, error_type),
  INDEX idx_occurred (occurred_at),
  CONSTRAINT fk_fe_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Metric snapshots (for anomaly detection)
CREATE TABLE IF NOT EXISTS metrics (
  id         BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
  store_id   VARCHAR(36)  NOT NULL,
  metric     VARCHAR(100) NOT NULL COMMENT 'e.g. price.avg, inventory.count',
  value      DOUBLE       NOT NULL,
  tags       JSON         NULL,
  recorded_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_store_metric_time (store_id, metric, recorded_at),
  CONSTRAINT fk_metrics_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Screenshots for visual diff
CREATE TABLE IF NOT EXISTS screenshots (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  store_id    VARCHAR(36)  NOT NULL,
  check_id    VARCHAR(36)  NULL,
  url         VARCHAR(2083) NOT NULL,
  file_path   VARCHAR(1024) NOT NULL,
  is_baseline TINYINT(1)   NOT NULL DEFAULT 0,
  diff_score  DOUBLE       NULL COMMENT '0=identical, 1=completely different',
  captured_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_store_url (store_id, url(191)),
  INDEX idx_baseline (store_id, is_baseline),
  CONSTRAINT fk_screenshots_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Webhook event log
CREATE TABLE IF NOT EXISTS webhook_events (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  store_id    VARCHAR(36)  NOT NULL,
  topic       VARCHAR(100) NOT NULL,
  payload     JSON         NOT NULL,
  hmac        VARCHAR(64)  NULL,
  processed   TINYINT(1)   NOT NULL DEFAULT 0,
  received_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_store_topic (store_id, topic),
  INDEX idx_processed (processed),
  CONSTRAINT fk_webhook_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB;
