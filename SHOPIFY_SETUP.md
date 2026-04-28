# Shopify Access Setup for Pulse

## Store: HamzaLearning (hamzalearning.myshopify.com)

The current access token (`shpca_...`) only has `read_shop` scope.
Pulse needs additional scopes to monitor products, prices, themes, and webhooks.

---

## Required Scopes

| Scope | Why Pulse needs it |
|---|---|
| `read_products` | Scan product prices, variants, images |
| `read_inventory` | Detect negative/zero inventory |
| `read_themes` | Monitor theme changes, trigger re-checks |
| `write_script_tags` | Inject frontend error tracker JS |
| `read_orders` | Detect checkout abandonment spikes |
| `write_webhooks` | Register webhooks for product/theme changes |

---

## How to Fix — Grant Scopes in Shopify Admin

### Step 1 — Go to your Custom App
1. Open: https://admin.shopify.com/store/hamzalearning/settings/apps/development
2. Click on your existing custom app (or create a new one named **Pulse Monitor**)

### Step 2 — Edit API permissions
Click **"Configure Admin API scopes"** and enable:

```
✅ read_products
✅ read_inventory
✅ read_themes
✅ write_script_tags
✅ read_orders
✅ write_webhooks
```

### Step 3 — Reinstall / regenerate token
After saving scopes, click **"Install app"** — this regenerates the access token.
Copy the new token and update your `.env` files:

```bash
# backend/.env and workers/.env
SHOPIFY_ACCESS_TOKEN=shpat_NEW_TOKEN_HERE
```

---

## Current Status

| Check | Status |
|---|---|
| Credentials valid | ✅ Connected (`HamzaLearning`) |
| Store currency | MAD (Moroccan Dirham) |
| Active theme | Horizon (id: 184725111089) |
| Backup theme | Taste (id: 184725274929) |
| read_products | ❌ Need to grant |
| read_inventory | ❌ Need to grant |
| read_themes | ❌ Need to grant |
| write_webhooks | ❌ Need to grant |
| write_script_tags | ❌ Need to grant |

---

## After Granting Scopes

Run this to verify all scopes work:

```bash
node -e "
const axios = require('axios');
const token = process.env.SHOPIFY_ACCESS_TOKEN;
const domain = process.env.SHOPIFY_SHOP_DOMAIN;

const endpoints = ['products', 'themes', 'webhooks', 'inventory_levels'];
Promise.all(endpoints.map(e =>
  axios.get(\`https://\${domain}/admin/api/2024-01/\${e}.json?limit=1\`, {
    headers: { 'X-Shopify-Access-Token': token }
  }).then(() => console.log('✅', e)).catch(() => console.log('❌', e))
));
" 
```

---

## Register Webhooks (after scopes granted)

Once the token has `write_webhooks`, Pulse will automatically register these via the API:

```
products/update  → https://your-pulse-host/api/webhooks/shopify/{storeId}
themes/publish   → https://your-pulse-host/api/webhooks/shopify/{storeId}
themes/update    → https://your-pulse-host/api/webhooks/shopify/{storeId}
app/uninstalled  → https://your-pulse-host/api/webhooks/shopify/{storeId}
```

Or register manually now:

```bash
curl -X POST \
  -H "X-Shopify-Access-Token: YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  "https://hamzalearning.myshopify.com/admin/api/2024-01/webhooks.json" \
  -d '{
    "webhook": {
      "topic": "products/update",
      "address": "https://your-pulse-host/api/webhooks/shopify/STORE_ID",
      "format": "json"
    }
  }'
```
