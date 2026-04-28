# Pulse — 24/7 Shopify Store Monitoring Agent

Pulse is a production-ready AI monitoring system that silently watches your Shopify stores around the clock, detects issues before customers do, and delivers intelligent alerts with root-cause analysis.

---

## What it detects

| Category | Checks |
|---|---|
| **Synthetic Testing** | Broken homepage, add-to-cart failures, checkout errors, infinite loading, disabled buttons |
| **Price Anomalies** | Price = $0, inverted compare-at pricing, >50% sudden drop, Z-score deviation |
| **Frontend Errors** | JS exceptions (TypeError, ReferenceError, uncaught promises), script load failures |
| **Visual Regressions** | Screenshot diff vs baseline after theme updates (pixelmatch) |
| **Inventory Issues** | Negative inventory, missing images, empty product titles |
| **Performance** | Page load > 5s (warning), > 10s (critical) |

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│                   Pulse System                       │
│                                                       │
│  ┌──────────┐    ┌──────────┐    ┌──────────────┐   │
│  │ Backend  │───▶│  Redis   │◀───│   Workers    │   │
│  │ (Node.js)│    │ (BullMQ) │    │  (BullMQ)    │   │
│  │ REST API │    └──────────┘    │              │   │
│  └──────────┘                    │ ┌──────────┐ │   │
│       │                          │ │Playwright│ │   │
│       ▼                          │ │Synthetic │ │   │
│  ┌──────────┐                    │ │ Tests    │ │   │
│  │  MySQL   │◀───────────────────│ └──────────┘ │   │
│  │  (Data)  │                    │ ┌──────────┐ │   │
│  └──────────┘                    │ │ Shopify  │ │   │
│                                  │ │   Scan   │ │   │
│  ┌──────────┐                    │ └──────────┘ │   │
│  │    AI    │◀───────────────────│ ┌──────────┐ │   │
│  │ Engine   │                    │ │ AI Anal. │ │   │
│  │(FastAPI) │                    │ └──────────┘ │   │
│  └──────────┘                    │ ┌──────────┐ │   │
│                                  │ │  Alerts  │ │   │
│  ┌──────────┐◀───────────────────│ │ Dispatch │ │   │
│  │  Slack   │                    │ └──────────┘ │   │
│  │  Email   │                    └──────────────┘   │
│  └──────────┘                                        │
└─────────────────────────────────────────────────────┘
```

### Components

| Service | Technology | Purpose |
|---|---|---|
| `backend/` | Node.js + Express | REST API, webhook receiver, job scheduler |
| `workers/` | Node.js + BullMQ | Background job processors |
| `ai-engine/` | Python + FastAPI | Anomaly detection, root-cause analysis |
| `playwright/` | Playwright | Synthetic browser testing scripts |

### Queue Architecture

```
syntheticTest  → Playwright full-flow checks     (concurrency: 2)
shopifyScan    → Shopify API product/price scans  (concurrency: 5)
aiAnalysis     → AI engine anomaly analysis       (concurrency: 3)
alertDispatch  → Slack + email alert sending      (concurrency: 10)
```

---

## Quick Start

### Prerequisites
- Docker + Docker Compose
- Node.js 18+
- Python 3.11+ (if running AI engine locally)

### 1. Start infrastructure

```bash
cd pulse
docker-compose up -d mysql redis
```

### 2. Configure environment

```bash
cp backend/.env.example backend/.env
cp workers/.env.example workers/.env
# Edit both .env files with your credentials
```

### 3. Run database migrations

```bash
cd backend
npm install
npm run migrate
```

### 4. Start all services

```bash
# Option A: Docker Compose (recommended)
docker-compose up

# Option B: Local development
# Terminal 1 — Backend
cd backend && npm run dev

# Terminal 2 — Workers
cd workers && npm run dev

# Terminal 3 — AI Engine
cd ai-engine && pip install -r requirements.txt && uvicorn main:app --reload
```

### 5. Register your first store

```bash
curl -X POST http://localhost:3000/api/stores \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "My Shopify Store",
    "domain": "my-store.myshopify.com",
    "access_token": "shpat_xxxx"
  }'
```

---

## API Reference

### Stores

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/stores` | Register a new store |
| `GET` | `/api/stores` | List all monitored stores |
| `GET` | `/api/stores/:id` | Get store details |
| `PUT` | `/api/stores/:id` | Update store config |
| `DELETE` | `/api/stores/:id` | Deactivate store |
| `POST` | `/api/stores/:id/check` | Trigger manual check |

### Alerts

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/alerts` | List alerts (filter: store, severity, status) |
| `GET` | `/api/alerts/:id` | Get alert detail |
| `PUT` | `/api/alerts/:id/acknowledge` | Acknowledge alert |

### Checks

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/checks` | Check history |
| `GET` | `/api/checks/:id` | Check detail + result |
| `GET` | `/api/checks/stats` | Statistics per store |

### Webhooks

```
POST /api/webhooks/shopify/:storeId
```
Receives Shopify webhooks (theme updates, product changes). Validates HMAC, triggers re-checks automatically.

---

## Alert Format

### Slack (Block Kit)

```
🔴 CRITICAL — my-store.myshopify.com

Add to cart button not working
JavaScript error in product-form.js line 87

Root cause: Undefined variable 'variantId' in addToCart handler
Fix: Declare variantId before the addToCart function, or pass it as a parameter

Impact: Users cannot complete purchases
Check ID: chk_01HXK... | 2024-01-15 14:32:01 UTC
```

### AI Analysis Response

```json
{
  "issue": "Add to cart button not working",
  "severity": "critical",
  "cause": "JavaScript error in product-form.js line 87",
  "impact": "Users cannot complete purchases",
  "fix": "Fix undefined variable 'variantId' in addToCart handler",
  "confidence": 0.94,
  "tags": ["javascript", "cart", "product-form"]
}
```

---

## Database Schema

```
stores           — monitored store registry
checks           — check run history + results
issues           — detected anomalies (deduplicated by fingerprint)
alerts           — dispatched alert records
frontend_errors  — JS error events from injected tracker
metrics          — time-series metric snapshots (for trend analysis)
screenshots      — visual diff baseline + captures
webhook_events   — incoming Shopify webhook log
```

---

## Configuration

### Per-store config (JSON field)

```json
{
  "syntheticEnabled": true,
  "shopifyScanEnabled": true,
  "syntheticIntervalMs": 300000,
  "alertChannels": ["slack", "email"],
  "priceDropThresholdPct": 50,
  "visualDiffThreshold": 0.10
}
```

### Alert cooldowns

- Same issue type: 30-minute cooldown (no spam)
- Error grouping: issues are deduplicated by `SHA256(storeId + issueType)`
- First occurrence always alerts; subsequent within cooldown window are grouped

---

## Multi-store Support

Pulse is built multi-tenant from the ground up:
- Every record is scoped to `store_id`
- Each store has its own Shopify API credentials
- Checks run independently per store with isolated job IDs
- Alerts include store context (name + domain)

---

## Screenshot Diff System

Pulse captures baseline screenshots on first run and compares on every subsequent check using `pixelmatch`:

```
diff_score: 0.0  → identical
diff_score: 0.1  → 10% pixels changed (warning threshold)
diff_score: 0.3  → 30% pixels changed (critical — theme likely broken)
```

Baseline is automatically updated after acknowledged changes.

---

## Retry Logic

All jobs retry up to 3 times with exponential backoff:
- Attempt 1: immediate
- Attempt 2: 5s delay
- Attempt 3: 25s delay

After 3 failures, the job moves to the failed queue and an error-level alert is sent.

---

## Frontend Error Tracker

Inject the following snippet into your Shopify theme to capture JS errors in real-time:

```html
<script>
(function() {
  var PULSE_STORE_ID = '{{ shop.permanent_domain }}';
  var PULSE_ENDPOINT = 'https://your-pulse-instance.com/api/frontend-errors';

  function send(data) {
    navigator.sendBeacon(PULSE_ENDPOINT, JSON.stringify(
      Object.assign({ storeId: PULSE_STORE_ID, ts: Date.now() }, data)
    ));
  }

  window.onerror = function(msg, src, line, col, err) {
    send({ type: 'uncaught', message: msg, source: src, line: line, col: col,
           stack: err ? err.stack : null, url: location.href });
  };

  window.addEventListener('unhandledrejection', function(e) {
    send({ type: 'unhandledrejection', message: String(e.reason),
           stack: e.reason && e.reason.stack, url: location.href });
  });
})();
</script>
```

---

## Docker Services

```yaml
mysql:8.0       → port 3306  (data persistence via volume)
redis:7.2       → port 6379  (AOF persistence)
backend         → port 3000  (REST API)
workers         → internal   (BullMQ processors)
ai-engine       → port 8000  (FastAPI anomaly detection)
adminer         → port 8080  (DB UI, --profile tools)
```

Start with DB tools:
```bash
docker-compose --profile tools up
```
