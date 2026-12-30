// server.js — AI Store Builder backend
//
// Takes { product, audience, tone } from the frontend, asks Groq for a
// store concept (name, tagline, spotlight product page content, sample
// products, ad line), and returns it as JSON. Also handles the Shopify
// app install (OAuth) so a seller can connect their real store.
// Product data (search, photos, prices, stock) now comes from the CJ
// Dropshipping API — AliExpress is no longer used.
//
// Persistent data (connected shops, CJ<->Shopify product
// mappings, incoming orders) now lives in Postgres via db.js, so it
// survives server restarts/redeploys instead of resetting each time.

const express = require('express');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();
require('./cjproxy'); // sends CJ requests through a private-IP proxy, only if CJ_PROXY_URL is set
try {
  require('./retention').startRetention(); // erases shopper details from orders older than RETENTION_DAYS (default 180)
} catch (e) {
  console.error('retention.js could not start (the app keeps running):', e);
}
const db = require('./db');
const auth = require('./auth');
const { requireUser, requireCjKey } = auth;

const app = express();
app.set('trust proxy', 1); // behind Render's proxy: needed for HTTPS cookies and correct IPs
app.use((req, res, next) => {
  if (req.path.startsWith('/webhooks/')) return next(); // webhooks need the raw body for signature checks
  express.json()(req, res, next);
});
app.use(auth.attachUser);   // who is logged in?
app.use(auth.gatePages);    // builder / orders / account pages need a login
app.use(express.static(path.join(__dirname, 'public')));
require('./saved')(app, requireUser); // saved videos and products
require('./priceSuggest')(app, db, requireUser); // suggested price changes, applied only when the seller approves
auth.registerAuthRoutes(app);

app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/account', (req, res) => res.sendFile(path.join(__dirname, 'public', 'account.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));

// Clean URL for the orders page (the file itself is public/orders.html).
app.get('/orders', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'orders.html'));
});

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const PORT = process.env.PORT || 3000;

// Stops one account from using up the AI quota (resets on restart / each day).
const generateUsage = new Map();
function overGenerateLimit(userId) {
  const day = new Date().toISOString().slice(0, 10);
  const rec = generateUsage.get(userId);
  const limit = Number(process.env.GENERATE_LIMIT || 30);
  if (!rec || rec.day !== day) { generateUsage.set(userId, { day, count: 1 }); return false; }
  rec.count += 1;
  return rec.count > limit;
}

app.post('/api/generate', requireUser, async (req, res) => {
  try {
    if (overGenerateLimit(req.user.id)) {
      return res.status(429).json({ error: 'Daily generation limit reached. Try again tomorrow.' });
    }
    if (!GROQ_API_KEY) {
      return res.status(500).json({ error: 'Server is missing GROQ_API_KEY.' });
    }

    const product = (req.body.product || '').trim();
    const audience = (req.body.audience || '').trim() || 'general online shoppers';
    const tone = (req.body.tone || '').trim() || 'Premium';

    if (!product) {
      return res.status(400).json({ error: 'A product or niche is required.' });
    }

    const prompt = `You are building a single-product landing page for a dropshipping seller, in the style of a high-converting DTC product page: big headline, feature checklist, a "why choose us" comparison table, a short usage guide, and sample customer reviews.

Product or niche: ${product}
Target audience: ${audience}
Brand tone: ${tone}

Return ONLY a JSON object, with no markdown fences and no commentary, matching exactly this shape:
{
  "storeName": "short brandable store name, 1-3 words",
  "domainHint": "storename.com style lowercase slug, no spaces",
  "tagline": "one line, under 8 words",
  "heroHeadline": "a punchy headline for the spotlight product, under 12 words",
  "brandStory": "two sentences about why this store exists, written in the given tone",
  "accentColor": "a single hex color that fits the tone and product, e.g. #7A5CFA",
  "featureChecklist": ["short benefit phrase", "short benefit phrase", "short benefit phrase", "short benefit phrase"],
  "comparisonTable": [
    {"category": "Setup", "us": "short phrase, e.g. 'No tools needed'", "them": "short phrase, e.g. 'Complicated setup'"},
    {"category": "Results", "us": "short phrase", "them": "short phrase"},
    {"category": "Durability", "us": "short phrase", "them": "short phrase"}
  ],
  "usageSteps": [
    {"title": "short step title, 2-4 words", "detail": "one sentence"},
    {"title": "short step title, 2-4 words", "detail": "one sentence"},
    {"title": "short step title, 2-4 words", "detail": "one sentence"},
    {"title": "short step title, 2-4 words", "detail": "one sentence"}
  ],
  "reviews": [
    {"name": "First name + last initial", "rating": 5, "quote": "a short, specific, believable customer quote, under 25 words"},
    {"name": "First name + last initial", "rating": 5, "quote": "a short, specific, believable customer quote, under 25 words"},
    {"name": "First name + last initial", "rating": 4, "quote": "a short, specific, believable customer quote, under 25 words"}
  ],
  "products": [
    {"name": "product name", "description": "one sentence, under 20 words", "price": "price like $24.99"},
    {"name": "product name", "description": "one sentence, under 20 words", "price": "price like $24.99"},
    {"name": "product name", "description": "one sentence, under 20 words", "price": "price like $24.99"}
  ],
  "adLine": "one short ad headline for a social ad, under 10 words",
  "announcementText": "a short urgency/shipping line for a scrolling top banner, under 8 words, e.g. 'FREE TRACKED DELIVERY \u00b7 LIMITED STOCK'",
  "faq": [
    {"question": "a real customer question about this product, under 12 words", "answer": "a clear one-sentence answer"},
    {"question": "a real customer question about this product, under 12 words", "answer": "a clear one-sentence answer"},
    {"question": "a real customer question about this product, under 12 words", "answer": "a clear one-sentence answer"},
    {"question": "a real customer question about this product, under 12 words", "answer": "a clear one-sentence answer"}
  ]
}`;

    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${GROQ_API_KEY}`
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b',
        max_tokens: 2800,
        messages: [{ role: 'user', content: prompt }]
      })
    });

    if (!response.ok) {
      const detail = await response.text();
      console.error('Groq API error:', detail);
      return res.status(502).json({ error: 'The AI request failed.', detail });
    }

    const data = await response.json();
    const text = data.choices?.[0]?.message?.content ?? '';
    let cleaned = text.replace(/```json|```/g, '').trim();

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (e) {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start !== -1 && end !== -1 && end > start) {
        try {
          parsed = JSON.parse(cleaned.slice(start, end + 1));
        } catch (e2) {
          return res.status(502).json({ error: 'Could not parse the AI response as JSON.' });
        }
      } else {
        return res.status(502).json({ error: 'Could not parse the AI response as JSON.' });
      }
    }

    res.json(parsed);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server.' });
  }
});

// ---------- Shopify install / OAuth ----------
const SHOPIFY_API_KEY = process.env.SHOPIFY_API_KEY;
const SHOPIFY_API_SECRET = process.env.SHOPIFY_API_SECRET;
const SHOPIFY_SCOPES = 'read_products,write_products,read_publications,write_publications,read_orders';
const APP_URL = (process.env.APP_URL || '').replace(/\/$/, '');

// OAuth state only needs to survive a few seconds during the install
// flow, so this one stays in memory — nothing important is lost if it resets.
const pendingStates = new Map();

function validShop(shop) {
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop || '');
}

function validHmac(query) {
  const { hmac, ...rest } = query;
  if (!hmac) return false;
  const message = Object.keys(rest)
    .sort()
    .map((k) => `${k}=${rest[k]}`)
    .join('&');
  // Accept the current secret, and the previous one (SHOPIFY_API_SECRET_PREV) while it is still active in Shopify.
  const secrets = [SHOPIFY_API_SECRET, process.env.SHOPIFY_API_SECRET_PREV].filter(Boolean);
  return secrets.some((secret) => {
    const digest = crypto.createHmac('sha256', secret).update(message).digest('hex');
    const a = Buffer.from(digest);
    const b = Buffer.from(String(hmac));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

app.get('/auth', requireUser, (req, res) => {
  const shop = req.query.shop;
  if (!validShop(shop)) return res.status(400).send('Invalid shop.');
  const state = crypto.randomBytes(16).toString('hex');
  pendingStates.set(state, { shop, userId: req.user.id });
  const redirectUri = encodeURIComponent(`${APP_URL}/auth/callback`);
  res.redirect(
    `https://${shop}/admin/oauth/authorize?client_id=${SHOPIFY_API_KEY}` +
      `&scope=${SHOPIFY_SCOPES}&redirect_uri=${redirectUri}&state=${state}`
  );
});

app.get('/auth/callback', async (req, res) => {
  try {
    const { shop, code, state } = req.query;
    if (!validShop(shop)) return res.status(400).send('Invalid shop.');

    // Shopify can open the app without an install code; send those through /auth.
    if (!code) return res.redirect(`/auth?shop=${encodeURIComponent(shop)}`);

    if (!validHmac(req.query)) return res.status(400).send('Invalid signature.');
    const pending = pendingStates.get(state);
    if (!pending || pending.shop !== shop) return res.status(400).send('Invalid state. Start again from the Account page.');
    pendingStates.delete(state);

    const r = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: SHOPIFY_API_KEY,
        client_secret: SHOPIFY_API_SECRET,
        code,
        expiring: 1, // Shopify requires expiring tokens for new public apps (db.js renews them)
      }),
    });
    const data = await r.json();
    if (!data.access_token) {
      console.error('Token exchange failed:', data);
      return res.status(502).send('Could not connect to Shopify.');
    }

    // The store now belongs to the user who started the connection.
    await db.setShopToken(shop, data.access_token, pending.userId, {
      refreshToken: data.refresh_token,
      expiresIn: data.expires_in,
      refreshExpiresIn: data.refresh_token_expires_in,
    });
    console.log('Connected shop:', shop, 'for user', pending.userId);
    ensureUninstallWebhook(shop, data.access_token); // so we clear everything the moment the store disconnects
    const doneUrl = `/account?connected=${encodeURIComponent(shop)}`;
    // Billing (off unless BILLING_ENABLED=true): ask Shopify to show the seller the "Approve charge" screen.
    try {
      const approveUrl = await require('./billing').startSubscription(shop, data.access_token, `${APP_URL}${doneUrl}`);
      if (approveUrl) return res.redirect(approveUrl);
    } catch (billingErr) {
      console.error('Billing setup failed (the store is still connected):', billingErr);
    }
    res.redirect(doneUrl);
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});
// ---------- end Shopify install / OAuth ----------

// ---------- Store disconnected (app uninstalled) ----------
// Asks Shopify to tell us the moment the store owner uninstalls the app, then we delete everything we hold for that store.
async function ensureUninstallWebhook(shop, token) {
  try {
    const r = await fetch(`https://${shop}/admin/api/2024-10/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({
        query: `mutation webhookSubscriptionCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
          webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
            webhookSubscription { id }
            userErrors { field message }
          }
        }`,
        variables: {
          topic: 'APP_UNINSTALLED',
          webhookSubscription: { callbackUrl: `${APP_URL}/webhooks/app-uninstalled`, format: 'JSON' },
        },
      }),
    });
    const data = await r.json();
    const errs = data?.data?.webhookSubscriptionCreate?.userErrors;
    if (errs && errs.length && !errs.some((e) => /already/i.test(e.message))) {
      console.error('Uninstall webhook registration issue:', errs);
    }
  } catch (err) {
    console.error('Could not register uninstall webhook:', err);
  }
}

// ---------- Order fulfillment ----------
// Registers a webhook so Shopify tells us immediately when a real
// order is placed. Safe to call every publish — Shopify just returns
// the existing one if it's already registered for this topic/address.
async function ensureOrderWebhook(shop, token) {
  try {
    const apiVersion = '2024-10';
    const address = `${APP_URL}/webhooks/orders-create`;
    const r = await fetch(`https://${shop}/admin/api/${apiVersion}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({
        query: `mutation webhookSubscriptionCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
          webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
            webhookSubscription { id }
            userErrors { field message }
          }
        }`,
        variables: {
          topic: 'ORDERS_CREATE',
          webhookSubscription: { callbackUrl: address, format: 'JSON' },
        },
      }),
    });
    const data = await r.json();
    const errs = data?.data?.webhookSubscriptionCreate?.userErrors;
    if (errs && errs.length && !errs.some((e) => /already/i.test(e.message))) {
      console.error('Webhook registration issue:', errs);
    }
  } catch (err) {
    console.error('Could not register order webhook:', err);
  }
}

// Verifies the request really came from Shopify, not someone else
// pretending to be Shopify.
function validWebhookHmac(rawBody, hmacHeader) {
  if (!hmacHeader) return false;
  // Stores connected through the OLD app sign their alerts with the old app's secret,
  // stores on the new app use the new one. Accept either, so both keep working.
  const secrets = [process.env.SHOPIFY_API_SECRET, process.env.SHOPIFY_API_SECRET_LEGACY].filter(Boolean);
  for (const secret of secrets) {
    const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
    try {
      if (crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmacHeader))) return true;
    } catch (e) {
      // lengths differ: not a match, try the next secret
    }
  }
  return false;
}

// Shopify posts here the moment a customer completes a real order.
// Raw body is needed (not the parsed JSON) to check the signature.
app.post('/webhooks/orders-create', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const hmac = req.get('X-Shopify-Hmac-Sha256');
    if (!validWebhookHmac(req.body, hmac)) {
      return res.status(401).send('Invalid signature.');
    }
    const shop = req.get('X-Shopify-Shop-Domain');
    const order = JSON.parse(req.body.toString('utf8'));

    const lineItems = await Promise.all(
      (order.line_items || []).map(async (li) => {
        const mapped = await db.getProductMapping(`gid://shopify/Product/${li.product_id}`);
        return {
          title: li.title,
          quantity: li.quantity,
          // Use the Shopify SKU if set, otherwise fall back to the CJ vid saved at publish time.
          sku: li.sku || mapped?.cjVid || null,
          cjPid: mapped?.cjPid || null,
          // aliLink / aliImage are kept as field names so the existing orders.html
          // keeps working; they now hold the CJ product link and photo.
          aliLink: mapped?.cjPid ? `https://cjdropshipping.com/product/p-${mapped.cjPid}.html` : null,
          aliImage: mapped?.image || null,
        };
      })
    );

    const newOrder = {
      shop,
      orderId: order.id,
      orderNumber: order.order_number || order.name,
      receivedAt: new Date().toISOString(),
      customerName: [order.shipping_address?.first_name, order.shipping_address?.last_name].filter(Boolean).join(' ') || order.customer?.first_name || 'Customer',
      address: order.shipping_address || null,
      lineItems,
      fulfilled: false,
      totalPrice: order.total_price != null ? parseFloat(order.total_price) : null,
      currency: order.currency || null,
    };
    await db.insertOrder(newOrder);

    console.log(`New order #${order.order_number} from ${shop} — ${lineItems.length} item(s)`);
    res.status(200).send('ok');

    // Add our fee for this order to the seller's Shopify bill (does nothing unless BILLING_ENABLED=true).
    db.getShopToken(shop)
      .then((tok) => tok && require('./billing').chargeOrder(shop, tok, newOrder))
      .catch((err) => console.error('Billing hook error:', err));

    // Fire off the CJ order right away — don't make Shopify wait for it.
    require('./cj').autoOrderWithCj(newOrder).catch((err) => {
      console.error(`CJ auto-order threw for order #${newOrder.orderNumber}:`, err);
    });
  } catch (err) {
    console.error('Webhook handling error:', err);
    res.status(200).send('ok'); // still 200 so Shopify doesn't retry forever
  }
});

// ---------- Shopify privacy (GDPR) webhooks ----------
// Shopify requires these three for every public app. Each one checks the
// signature first and answers 401 if it is not really from Shopify.
function privacyWebhook(handler) {
  return [
    express.raw({ type: 'application/json' }),
    async (req, res) => {
      try {
        if (!validWebhookHmac(req.body, req.get('X-Shopify-Hmac-Sha256'))) {
          return res.status(401).send('Invalid signature.');
        }
        const payload = JSON.parse(req.body.toString('utf8') || '{}');
        await handler(payload);
        res.status(200).send('ok');
      } catch (err) {
        console.error('Privacy webhook error:', err);
        res.status(500).send('error');
      }
    },
  ];
}

// A customer asked to see their data. Orders are the only place we keep it
// (name, address, items), and the store owner can already see them in Shopify.
app.post('/webhooks/customers-data-request', ...privacyWebhook(async (p) => {
  console.log('Privacy: data request from', p.shop_domain, 'for customer', p.customer?.id);
}));

// A customer asked to be erased: blank their name and address on their orders.
app.post('/webhooks/customers-redact', ...privacyWebhook(async (p) => {
  await db.redactCustomerOrders(p.shop_domain, p.orders_to_redact);
  console.log('Privacy: redacted customer', p.customer?.id, 'on', p.shop_domain);
}));

// A store uninstalled the app 48 hours ago: delete everything we hold for it.
app.post('/webhooks/shop-redact', ...privacyWebhook(async (p) => {
  await db.deleteShopData(p.shop_domain);
  console.log('Privacy: deleted all data for', p.shop_domain);
}));
// The store owner uninstalled (disconnected) the app: delete everything we hold for the store right away.
app.post('/webhooks/app-uninstalled', ...privacyWebhook(async (p) => {
  const shop = String(p.myshopify_domain || p.domain || '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) { console.error('app-uninstalled: no shop domain in the message'); return; }
  await db.deleteShopData(shop);
  console.log('Uninstalled: deleted all data for', shop);
}));
// ---------- end privacy webhooks ----------

// ---------- Price & inventory monitoring ----------
// Manual-trigger only (you tap a button). Checks CJ's current cost and stock
// for every published product. CJ allows ~1 request/second, so this takes
// about 2 seconds per product.
const { getCjProduct, getCjStock, sleep } = require('./cj');

app.post('/api/check-prices', requireUser, requireCjKey, async (req, res) => {
  try {
    const results = [];
    const entries = await db.getAllProductMappings(req.user.id);

    for (const [shopifyProductId, info] of entries) {
      const token = await db.getShopToken(info.shop);
      if (!token) {
        results.push({ title: info.title, ok: false, reason: 'shop-not-connected' });
        continue;
      }

      const product = info.cjPid ? await getCjProduct(req.cjKey, info.cjPid) : null;
      if (!product) {
        results.push({ title: info.title, ok: false, reason: 'not-found' });
        continue;
      }

      // Use the exact variant we sell, not just the default one.
      const variant = (product.variants || []).find((v) => v.vid === info.cjVid);
      const newCost = variant?.cost ?? product.cost;

      let inStock = null;
      if (info.cjVid) {
        const units = await getCjStock(req.cjKey, info.cjVid);
        inStock = units == null ? null : units > 0;
      }

      info.lastCheckedAt = new Date().toISOString();
      info.inStock = inStock;

      if (newCost == null || info.lastKnownCost == null) {
        info.lastKnownCost = newCost;
        await db.setProductMapping(shopifyProductId, info);
        results.push({ title: info.title, ok: true, changed: false, inStock });
        continue;
      }

      const costChanged = Math.abs(newCost - info.lastKnownCost) > 0.01;
      if (costChanged && info.variantId && info.shopifyPrice != null && info.lastKnownCost > 0) {
        // Keep the same markup: scale Shopify's price by the same ratio the cost moved.
        const newShopifyPrice = Math.max(0.01, info.shopifyPrice * (newCost / info.lastKnownCost));

        await fetch(`https://${info.shop}/admin/api/2024-10/graphql.json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
          body: JSON.stringify({
            query: `mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
              productVariantsBulkUpdate(productId: $productId, variants: $variants) {
                userErrors { field message }
              }
            }`,
            variables: {
              productId: shopifyProductId,
              variants: [{ id: info.variantId, price: newShopifyPrice.toFixed(2) }],
            },
          }),
        });

        const oldCost = info.lastKnownCost;
        info.shopifyPrice = newShopifyPrice;
        info.lastKnownCost = newCost;
        await db.setProductMapping(shopifyProductId, info);
        // oldAliPrice / newAliPrice are kept as key names so the current orders.html still reads them.
        results.push({ title: info.title, ok: true, changed: true, oldAliPrice: oldCost, newAliPrice: newCost, newShopifyPrice, inStock });
      } else {
        await db.setProductMapping(shopifyProductId, info);
        results.push({ title: info.title, ok: true, changed: false, inStock });
      }
    }

    res.json({ results });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong checking prices.' });
  }
});

app.get('/api/price-status', requireUser, async (req, res) => {
  const entries = await db.getAllProductMappings(req.user.id);
  // aliItemId / lastKnownAliPrice kept as aliases for the current orders.html.
  const items = entries.map(([shopifyProductId, info]) => ({
    shopifyProductId,
    ...info,
    aliItemId: info.cjPid,
    lastKnownAliPrice: info.lastKnownCost,
  }));
  res.json({ items });
});
// ---------- end price & inventory monitoring ----------

// ---------- Seller dashboard ----------
function orderStatus(o) {
  if (o.fulfilled) return 'fulfilled';
  if (o.cjOrderId) return 'sent';
  if (o.autoOrderResults?.[0]?.success === false) return 'failed';
  return 'processing';
}

app.get('/api/dashboard', requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const [shops, orders, mappings] = await Promise.all([
      db.getShopsForUser(userId),
      db.getOrders(userId),
      db.getAllProductMappings(userId),
    ]);

    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const money = {}; // currency -> { total, week }
    const counts = { total: 0, week: 0, sent: 0, fulfilled: 0, failed: 0, processing: 0 };
    const perShop = Object.fromEntries(shops.map((s) => [s, { shop: s, orders: 0, products: 0, revenue: 0 }]));

    for (const o of orders) {
      const st = orderStatus(o);
      counts.total += 1;
      counts[st] += 1;
      const recent = new Date(o.receivedAt).getTime() >= weekAgo;
      if (recent) counts.week += 1;
      if (o.totalPrice != null) {
        const cur = o.currency || 'USD';
        money[cur] = money[cur] || { total: 0, week: 0 };
        money[cur].total += o.totalPrice;
        if (recent) money[cur].week += o.totalPrice;
        if (perShop[o.shop]) perShop[o.shop].revenue += o.totalPrice;
      }
      if (perShop[o.shop]) perShop[o.shop].orders += 1;
    }

    const products = mappings.map(([id, m]) => {
      if (perShop[m.shop]) perShop[m.shop].products += 1;
      return {
        title: m.title,
        shop: m.shop,
        image: m.image,
        cost: m.lastKnownCost,
        price: m.shopifyPrice,
        profit: m.lastKnownCost != null && m.shopifyPrice != null ? m.shopifyPrice - m.lastKnownCost : null,
        inStock: m.inStock,
        lastCheckedAt: m.lastCheckedAt,
      };
    });

    // CJ balance. With the shared key it is the owner's money, so only admins see it.
    const shared = auth.keyMode() === 'shared';
    let cjBalance = null;
    try {
      let key = null;
      if (shared) {
        if (auth.isAdmin(req.user.email)) key = process.env.CJ_API_KEY || null;
      } else {
        key = auth.decrypt(await db.getUserCjKeyEnc(userId));
      }
      if (key) {
        const b = await require('./cj').cj(key, '/shopping/pay/getBalance');
        const amt = b?.data?.amount ?? b?.data?.balance ?? null;
        cjBalance = amt != null ? Number(amt) : null;
      }
    } catch (e) {
      console.error('CJ balance lookup failed:', e.message || e);
    }

    res.json({
      email: req.user.email,
      keyMode: auth.keyMode(),
      hasCjKey: shared ? true : req.user.hasCjKey,
      cjBalance,
      counts,
      money,
      shops: Object.values(perShop),
      products,
      outOfStock: products.filter((p) => p.inStock === false).length,
      orders: orders.slice(0, 10).map((o) => ({
        orderId: o.orderId,
        orderNumber: o.orderNumber,
        shop: o.shop,
        receivedAt: o.receivedAt,
        customerName: o.customerName,
        status: orderStatus(o),
        message: o.autoOrderResults?.[0]?.message || null,
        total: o.totalPrice,
        currency: o.currency,
        items: (o.lineItems || []).map((li) => `${li.quantity} × ${li.title}`),
      })),
    });
  } catch (err) {
    console.error('Dashboard failed:', err);
    res.status(500).json({ error: 'Could not load the dashboard.' });
  }
});
// ---------- end seller dashboard ----------

// Top winners results, saved per account.
app.get('/api/top-winners', requireUser, async (req, res) => {
  try { res.json({ items: await db.getTopWinners(req.user.id) }); }
  catch (e) { console.error('top winners load:', e.message); res.status(500).json({ error: 'Could not load saved results.' }); }
});
app.post('/api/top-winners', requireUser, async (req, res) => {
  const items = req.body && req.body.items;
  if (!items || typeof items !== 'object' || Array.isArray(items)) return res.status(400).json({ error: 'Nothing to save.' });
  try { await db.saveTopWinners(req.user.id, items); res.json({ ok: true }); }
  catch (e) { console.error('top winners save:', e.message); res.status(500).json({ error: 'Could not save results.' }); }
});

app.get('/api/orders', requireUser, async (req, res) => {
  res.json({ orders: await db.getOrders(req.user.id) });
});

app.post('/api/orders/:orderId/fulfilled', requireUser, async (req, res) => {
  if (!(await db.orderBelongsToUser(req.params.orderId, req.user.id))) {
    return res.json({ ok: false });
  }
  await db.updateOrder(req.params.orderId, { fulfilled: true });
  res.json({ ok: true });
});
// ---------- end order fulfillment ----------
require('./cj')(app); // CJ Dropshipping: product search/lookup, balance, SKU tools, manual retry route

// ---------- Features put back: tracking, product research, daily check ----------
try {
  require('./tracking')(app, auth, db); // CJ order status + tracking numbers ("Refresh tracking" button)
} catch (e) {
  console.error('tracking.js could not load (the app keeps running without it):', e);
}

// Product research / winner finder. These routes had no login check of their own,
// so only logged-in users may use them.
app.use('/api/research', requireUser);

// Winners and keyword search come from the Winner Finder website.
// Winner Finder uses AliExpress, so it does not have the CJ IP problem.
// These two routes are placed BEFORE research.js so they are used first.
const WINNER_FINDER_URL = (process.env.WINNER_FINDER_URL || 'https://winner-product.onrender.com').replace(/\/+$/, '');
async function fromWinnerFinder(pathAndQuery, res) {
  try {
    const headers = {};
    if (process.env.DESIGN_API_KEY) headers['x-design-key'] = process.env.DESIGN_API_KEY;
    if (process.env.WINNER_FINDER_PASSWORD) {
      headers.Authorization = 'Basic ' + Buffer.from('user:' + process.env.WINNER_FINDER_PASSWORD).toString('base64');
    }
    const r = await fetch(WINNER_FINDER_URL + pathAndQuery, { headers, signal: AbortSignal.timeout(100000) });
    let j = null;
    try { j = await r.json(); } catch (e) { j = null; }
    if (!r.ok || !j) {
      return res.status(502).json({ error: (j && j.error) ? ('Winner Finder says: ' + j.error + ' (code ' + r.status + ')') : ('Winner Finder did not answer (code ' + r.status + ').') });
    }
    res.json(j);
  } catch (e) {
    console.error('winner finder call failed:', e.message || e);
    res.status(502).json({ error: 'Could not reach Winner Finder. Wait a minute and try again.' });
  }
}
app.get('/api/research/winners', (req, res) => fromWinnerFinder('/api/research/trending', res)); // the Winner Finder website uses Top Picks (trending), so the Builder button uses it too
// Season winners, Problem-solving, Winning analysis and the YouTube video tools also come from Winner Finder (same secret key).
app.get('/api/research/trending', (req, res) => fromWinnerFinder('/api/research/trending', res));
app.get('/api/research/problem', (req, res) => fromWinnerFinder('/api/research/problem?name=' + encodeURIComponent(String(req.query.name || '').slice(0, 200)), res));
app.get('/api/research/winners/:season', (req, res) => {
  const season = String(req.params.season || '').toLowerCase();
  if (!/^[a-z]+$/.test(season)) return res.status(400).json({ error: 'Unknown season.' });
  fromWinnerFinder('/api/research/winners/' + season, res);
});
app.get('/api/research/winning', (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q.length < 2) return res.status(400).json({ error: 'Type a product name first.' });
  let qs = 'q=' + encodeURIComponent(q);
  ['cost', 'url', 'image', 'sold', 'rating', 'ship', 'adspct'].forEach((k) => {
    if (req.query[k] != null && req.query[k] !== '') qs += '&' + k + '=' + encodeURIComponent(String(req.query[k]).slice(0, 400));
  });
  fromWinnerFinder('/api/research/winning?' + qs, res);
});
app.get('/api/research/youtube-viral', (req, res) => fromWinnerFinder('/api/research/youtube-viral', res));
app.get('/api/research/identify', (req, res) => {
  const id = String(req.query.id || '');
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return res.status(400).json({ error: 'Bad video id.' });
  fromWinnerFinder('/api/research/identify?id=' + encodeURIComponent(id), res);
});
app.get('/api/research/video-comments', (req, res) => {
  const id = String(req.query.id || '');
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return res.status(400).json({ error: 'Bad video id.' });
  fromWinnerFinder('/api/research/video-comments?id=' + encodeURIComponent(id), res);
});

// One AliExpress product by item number, read through Winner Finder.
app.get('/api/ali-item/:id', requireUser, (req, res) => {
  const id = String(req.params.id || '').replace(/\D/g, '');
  if (id.length < 8) return res.status(400).json({ error: 'That is not a valid AliExpress item number.' });
  fromWinnerFinder('/api/research/ali-item?id=' + id, res);
});
app.get('/api/research', (req, res, next) => {
  const q = String(req.query.q || '').trim();
  if (!q) return next();
  fromWinnerFinder('/api/research?q=' + encodeURIComponent(q), res);
});
try {
  require('./research')(app);
} catch (e) {
  console.error('research.js could not load (the app keeps running without it):', e);
}

// Daily price & stock check. Render's free plan has no scheduler, so an outside timer
// (for example cron-job.org) opens this address once a day. It needs CRON_SECRET in Render.
let dailyCheckRunning = false;
app.get('/api/cron/daily-check', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).send('Daily check is off: CRON_SECRET is not set.');
  const given = Buffer.from(String(req.query.key || ''));
  const wanted = Buffer.from(secret);
  if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
    return res.status(401).send('Wrong key.');
  }
  if (dailyCheckRunning) return res.status(202).send('Already running.');
  res.status(202).send('Started.'); // answer first, the check takes a while
  dailyCheckRunning = true;
  try {
    const { runPriceCheckForAllShops } = require('./priceCheckJob');
    const summary = await runPriceCheckForAllShops();
    console.log('Daily check done:', JSON.stringify(summary.map((x) => ({
      shop: x.shop, ok: x.ok, reason: x.reason || null, products: (x.results || []).length,
    }))));
  } catch (e) {
    console.error('Daily check failed:', e);
  } finally {
    dailyCheckRunning = false;
  }
});
// ---------- end features put back ----------

// ---------- Publish generated concept to Shopify ----------
// Publishes a product to the Online Store using the GraphQL Admin API
// (Shopify requires GraphQL only for public apps). Needs the
// read_publications and write_publications scopes, which this app requests.
const SHOPIFY_API_VERSION = '2024-10';

async function shopGraphQL(shop, token, query, variables) {
  const r = await fetch(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables }),
  });
  return r.json();
}

function productGid(idOrGid) {
  const s = String(idOrGid);
  return s.startsWith('gid://') ? s : `gid://shopify/Product/${s}`;
}

const onlineStorePublicationIds = new Map(); // shop -> publication id (remembered so we only look it up once)

async function getOnlineStorePublicationId(shop, token) {
  if (onlineStorePublicationIds.has(shop)) return onlineStorePublicationIds.get(shop);
  const d = await shopGraphQL(shop, token, `{ publications(first: 20) { nodes { id name } } }`);
  const nodes = d?.data?.publications?.nodes || [];
  const online = nodes.find((n) => String(n.name).toLowerCase() === 'online store');
  if (!online) {
    console.error('Could not find the Online Store publication:', JSON.stringify(d?.errors || nodes).slice(0, 300));
    return null;
  }
  onlineStorePublicationIds.set(shop, online.id);
  return online.id;
}

async function publishProduct(shop, token, gidOrNumericId) {
  try {
    const publicationId = await getOnlineStorePublicationId(shop, token);
    if (!publicationId) return false;
    const d = await shopGraphQL(
      shop,
      token,
      `mutation publishablePublish($id: ID!, $input: [PublicationInput!]!) {
        publishablePublish(id: $id, input: $input) {
          userErrors { field message }
        }
      }`,
      { id: productGid(gidOrNumericId), input: [{ publicationId }] }
    );
    const errs = d?.data?.publishablePublish?.userErrors;
    if (d?.errors || (errs && errs.length)) {
      console.error(`Could not publish product ${gidOrNumericId}:`, JSON.stringify(d?.errors || errs).slice(0, 300));
      return false;
    }
    return true;
  } catch (e) {
    console.error(`Could not publish product ${gidOrNumericId}:`, e);
    return false;
  }
}

// Shows what actually exists in the shop: open /api/shop-products?shop=your-shop.myshopify.com
app.get('/api/shop-products', requireUser, async (req, res) => {
  try {
    const shop = req.query.shop;
    if (!validShop(shop)) return res.status(400).json({ error: 'Invalid shop.' });
    const token = await db.getShopTokenForUser(shop, req.user.id);
    if (!token) return res.status(403).json({ error: 'That store is not connected to your account.' });
    const d = await shopGraphQL(
      shop,
      token,
      `{ products(first: 50) { nodes { id title status publishedAt createdAt } } }`
    );
    const nodes = d?.data?.products?.nodes;
    const products = (nodes || []).map((n) => ({
      id: n.id, title: n.title, status: n.status, published_at: n.publishedAt, created_at: n.createdAt,
    }));
    res.json({ products, raw: nodes ? undefined : d });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// New products created through the API are NOT automatically in the theme's
// "Featured products" (Home page) collection, so they never show on the homepage.
// This adds a product to the default "Home page" collection (handle: frontpage).
async function addToHomepageCollection(shop, token, gidOrNumericId) {
  try {
    const found = await shopGraphQL(
      shop,
      token,
      `query($q: String!) { collections(first: 1, query: $q) { nodes { id } } }`,
      { q: 'handle:frontpage' }
    );
    const collectionId = found?.data?.collections?.nodes?.[0]?.id;
    if (!collectionId) return false;
    const d = await shopGraphQL(
      shop,
      token,
      `mutation collectionAddProducts($id: ID!, $productIds: [ID!]!) {
        collectionAddProducts(id: $id, productIds: $productIds) {
          userErrors { field message }
        }
      }`,
      { id: collectionId, productIds: [productGid(gidOrNumericId)] }
    );
    const errs = d?.data?.collectionAddProducts?.userErrors;
    return !d?.errors && !(errs && errs.length);
  } catch (e) {
    console.error('Could not add to Home page collection:', e);
    return false;
  }
}

function plainText(html, max) {
  const t = String(html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max).replace(/\s\S*$/, '') + '…' : t;
}

app.post('/api/publish', requireUser, requireCjKey, async (req, res) => {
  try {
    const { shop, concept } = req.body;
    if (!validShop(shop)) {
      return res.status(400).json({ error: 'Invalid shop.' });
    }
    const token = await db.getShopTokenForUser(shop, req.user.id);
    if (!token) {
      return res.status(403).json({ error: 'That store is not connected to your account. Connect it on the Account page first.' });
    }
    if (!concept || !Array.isArray(concept.products) || concept.products.length === 0) {
      return res.status(400).json({ error: 'Missing store concept or products to publish.' });
    }

    const apiVersion = '2024-10';
    const graphqlUrl = `https://${shop}/admin/api/${apiVersion}/graphql.json`;

    async function shopifyGraphQL(query, variables) {
      const r = await fetch(graphqlUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Access-Token': token,
        },
        body: JSON.stringify({ query, variables }),
      });
      return r.json();
    }

    const results = [];

    for (const p of concept.products) {
      const createData = await shopifyGraphQL(
        `mutation productCreate($input: ProductInput!) {
          productCreate(input: $input) {
            product {
              id
              title
              variants(first: 1) { edges { node { id } } }
            }
            userErrors { field message }
          }
        }`,
        {
          input: {
            title: p.name,
            descriptionHtml: p.description ? `<p>${p.description}</p>` : '',
            vendor: concept.storeName || 'AI Store Builder',
          },
        }
      );

      const createErrors = createData.data?.productCreate?.userErrors;
      if (createErrors && createErrors.length) {
        results.push({ name: p.name, ok: false, error: createErrors.map((e) => e.message).join(', ') });
        continue;
      }

      if (createData.errors || !createData.data?.productCreate?.product) {
        const detail = JSON.stringify(createData.errors || createData).slice(0, 300);
        console.error(`Shopify did not create "${p.name}":`, detail);
        results.push({ name: p.name, ok: false, error: `Shopify did not create it: ${detail}` });
        continue;
      }

      const product = createData.data?.productCreate?.product;
      const variantId = product?.variants?.edges?.[0]?.node?.id;

      // Look up the real CJ variant (vid) and cost for this product. The vid is
      // saved as the Shopify SKU so CJ orders work with no manual SKU step.
      let cj = null;
      if (p.cjPid) {
        try {
          cj = await getCjProduct(req.cjKey, p.cjPid);
        } catch (e) {
          console.error(`CJ lookup failed for ${p.cjPid}:`, e);
        }
      }

      let priceNumber = p.price ? parseFloat(String(p.price).replace(/[^0-9.]/g, '')) : null;
      if (cj?.price != null) priceNumber = cj.price; // always cost x markup, never below cost

      if (variantId && (priceNumber != null || cj?.vid)) {
        const variantInput = { id: variantId };
        if (priceNumber != null) variantInput.price = priceNumber.toFixed(2);
        if (cj?.vid) variantInput.inventoryItem = { sku: cj.vid };
        const upd = await shopifyGraphQL(
          `mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
            productVariantsBulkUpdate(productId: $productId, variants: $variants) {
              userErrors { field message }
            }
          }`,
          { productId: product.id, variants: [variantInput] }
        );
        const updErrors = upd.data?.productVariantsBulkUpdate?.userErrors;
        if (updErrors && updErrors.length) console.error('Variant update issue:', updErrors);
      }

      // Product photo from CJ.
      const imageSrc = cj?.image || p.cjImage;
      if (product?.id && imageSrc) {
        try {
          const img = await shopifyGraphQL(
            `mutation productCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
              productCreateMedia(productId: $productId, media: $media) {
                mediaUserErrors { field message }
              }
            }`,
            { productId: product.id, media: [{ originalSource: imageSrc, mediaContentType: 'IMAGE' }] }
          );
          const imgErrors = img.data?.productCreateMedia?.mediaUserErrors;
          if (img.errors || (imgErrors && imgErrors.length)) {
            console.error('Could not add product image:', JSON.stringify(img.errors || imgErrors).slice(0, 300));
          }
        } catch (e) {
          console.error('Could not add product image:', e);
        }
      }

      // Publishing the product alone doesn't make it visible on the
      // storefront — it has to be explicitly marked published.
      let publishedOk = false;
      if (product?.id) {
        publishedOk = await publishProduct(shop, token, product.id);
        await addToHomepageCollection(shop, token, product.id);
      }

      if (product?.id && p.cjPid) {
        await db.setProductMapping(product.id, {
          shop,
          variantId: variantId || null,
          cjPid: p.cjPid,
          cjVid: cj?.vid || null,
          image: imageSrc || null,
          title: p.name,
          lastKnownCost: cj?.cost ?? (p.cjCost != null ? p.cjCost : null),
          shopifyPrice: priceNumber,
          lastCheckedAt: null,
        });
      }

      const warning = !publishedOk
        ? 'Created in Shopify but could not be made visible on the Online Store (check the server logs).'
        : !p.cjPid
        ? 'No CJ product linked — set a CJ vid as the SKU before orders can be sent to CJ.'
        : !cj?.vid
        ? 'Could not read the CJ variant — set the CJ vid as the SKU manually.'
        : null;
      results.push({ name: p.name, ok: true, id: product?.id, warning });
    }

    // Make sure this shop is set up to notify us the moment a real
    // order comes in, so fulfillment info shows up automatically.
    await ensureOrderWebhook(shop, token);

    res.json({ results });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong publishing to Shopify.' });
  }
});
// One-time cleanup: publish every existing product in this shop to the
// Online Store channel (fixes products created before the fix above).
// Visit this URL once in your browser: /api/publish-existing?shop=your-shop.myshopify.com
app.get('/api/publish-existing', requireUser, async (req, res) => {
  try {
    const shop = req.query.shop;
    if (!validShop(shop)) return res.status(400).json({ error: 'Invalid shop.' });
    const token = await db.getShopTokenForUser(shop, req.user.id);
    if (!token) return res.status(403).json({ error: 'That store is not connected to your account.' });

    let count = 0;
    let cursor = null;
    let hasNext = true;
    while (hasNext) {
      const d = await shopGraphQL(
        shop,
        token,
        `query($after: String) { products(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } }`,
        { after: cursor }
      );
      const page = d?.data?.products;
      if (!page) {
        console.error('Could not list products:', JSON.stringify(d?.errors || d).slice(0, 300));
        break;
      }
      for (const p of page.nodes) {
        await publishProduct(shop, token, p.id);
        count++;
      }
      hasNext = page.pageInfo.hasNextPage;
      cursor = page.pageInfo.endCursor;
    }

    res.json({ ok: true, publishedCount: count });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
});
// ---------- end publish ----------


// ---------- Gemini store design (comes from the Winner Finder site) ----------
app.post('/api/gemini-design', requireUser, async (req, res) => {
  try {
    const key = process.env.DESIGN_API_KEY || '';
    if (!key) return res.status(500).json({ error: 'Server is missing DESIGN_API_KEY.' });
    const base = (process.env.DESIGN_API_URL || 'https://winner-product.onrender.com').replace(/\/+$/, '');
    const c = (req.body && req.body.concept) || {};
    const p0 = (Array.isArray(c.products) && c.products[0]) || {};
    const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
    const priceNum = parseFloat(String(p0.price || '').replace(/[^0-9.]/g, ''));
    const payload = {
      store: c.storeName, tagline: c.tagline, title: p0.name || c.heroHeadline,
      price: priceNum > 0 ? priceNum : 0,
      image: typeof p0.image === 'string' ? p0.image : '',
      buttonText: 'Buy now',
      seed: parseInt((req.body && req.body.seed), 10) || Math.floor(Math.random() * 900),
      page: {
        headline: c.heroHeadline, subheadline: c.brandStory,
        benefits: arr(c.featureChecklist, 4).map((x) => ({ title: String(x), text: '' })),
        steps: arr(c.usageSteps, 4).map((x) => ({ title: x && x.title, text: x && x.detail })),
        specs: [],
        compare: arr(c.comparisonTable, 5).map((x) => ({ feature: x && x.category, others: false })),
        faq: arr(c.faq, 4).map((x) => ({ q: x && x.question, a: x && x.answer })),
        closingTitle: c.tagline, closingText: ''
      }
      // no reviews on purpose: the design shows "Not enough reviews yet"
    };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 120000);
    let r;
    try {
      r = await fetch(base + '/api/store-design-html', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-design-key': key },
        body: JSON.stringify(payload),
        signal: ctl.signal
      });
    } finally { clearTimeout(timer); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.html) {
      console.error('gemini-design failed:', r.status, data && data.error);
      return res.status(502).json({ error: ((data && data.error) || 'The design server is busy. Try again in a minute.') + ' (code ' + r.status + ')' });
    }
    res.json({ html: data.html });
  } catch (err) {
    console.error('gemini-design error:', err && err.message ? err.message : err);
    res.status(500).json({ error: 'Could not get the design. Please try again.' });
  }
});
// ---------- end Gemini store design ----------


// Create the database tables (if they don't exist yet) before accepting traffic.
db.initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Store Builder running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Could not connect to the database on startup:', err);
    process.exit(1);
  });
