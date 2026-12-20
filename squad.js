// Squad payments for Winner Finder: one payment = 30 days of access.
//
// Render > Environment:
//   SQUAD_SECRET_KEY   your Squad secret key (sandbox key while testing). Never put it in GitHub.
//   SQUAD_BASE         optional. Sandbox (default): https://sandbox-api-d.squadco.com   Live: https://api-d.squadco.com
//   SQUAD_AMOUNT       optional price per 30 days in normal units, default 40
//   SQUAD_CURRENCY     optional, default USD (use NGN if your Squad account charges in naira)
//   REQUIRE_PAYMENT    set to true to lock the app until a person has paid
//   ADMIN_EMAILS       your own Google email(s), comma separated. They never need to pay.
//   PUBLIC_URL         optional, https://winner-product.onrender.com
const crypto = require('crypto');
const express = require('express');
const db = require('./db');

module.exports = function (app) {
  const KEY = (process.env.SQUAD_SECRET_KEY || '').trim();
  const BASE = (process.env.SQUAD_BASE || 'https://sandbox-api-d.squadco.com').replace(/\/+$/, '');
  const AMOUNT = Number(process.env.SQUAD_AMOUNT || 40);
  const CURRENCY = (process.env.SQUAD_CURRENCY || 'USD').toUpperCase();
  const PAYWALL = process.env.REQUIRE_PAYMENT === 'true';
  const ADMINS = (process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  const DAYS = 30;
  const amountMinor = Math.round(AMOUNT * 100);
  const baseUrl = (req) => process.env.PUBLIC_URL || 'https://' + req.headers.host;
  const priceText = () => {
    try { return new Intl.NumberFormat('en', { style: 'currency', currency: CURRENCY, maximumFractionDigits: 0 }).format(AMOUNT) + ' per month'; }
    catch (e) { return AMOUNT + ' ' + CURRENCY + ' per month'; }
  };
  // Startup note in Render > Logs (shows variable NAMES only, never the key itself).
  console.log('Squad payments: key ' + (KEY ? 'FOUND' : 'MISSING') + ', ' + (PAYWALL ? 'app locked until paid' : 'app not locked') +
    ', Squad variables seen on this server: [' + Object.keys(process.env).filter((k) => /squad/i.test(k)).join(', ') + ']');
  const isAdmin = (email) => ADMINS.includes(String(email || '').toLowerCase());

  async function status(email) {
    if (!PAYWALL) return { billing: false, subscribed: true, price: priceText(), paymentsReady: !!KEY };
    if (isAdmin(email)) return { billing: true, subscribed: true, admin: true, price: priceText(), paymentsReady: !!KEY };
    let until = null;
    try { until = await db.getSubscription(email); } catch (e) { console.error('subscription lookup failed:', e.message || e); }
    const ok = !!until && new Date(until).getTime() > Date.now();
    return { billing: true, subscribed: ok, paidUntil: until, price: priceText(), paymentsReady: !!KEY };
  }
  app.locals.billingStatus = status;
  app.locals.billingPublic = () => ({ billing: PAYWALL });

  async function squad(method, path, body) {
    const r = await fetch(BASE + path, {
      method,
      headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    let j = {}; try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error((j && j.message) || 'Squad error (' + r.status + ')');
    return j;
  }

  // Asks Squad whether the payment really went through, then gives 30 days of access.
  async function confirm(ref) {
    const pay = await db.getPayment(ref);
    if (!pay) return { ok: false, reason: 'unknown payment' };
    if (pay.status === 'paid') return { ok: true, email: pay.email };
    const j = await squad('GET', '/transaction/verify/' + encodeURIComponent(ref));
    const d = (j && j.data) || {};
    const st = String(d.transaction_status || d.status || '').toLowerCase();
    const paid = Number(d.transaction_amount);
    const expected = Number(pay.amount_minor);
    const amountOk = paid === expected || paid * 100 === expected; // Squad may report minor or normal units
    if (st !== 'success' || !amountOk) return { ok: false, reason: 'not successful (' + (st || 'no status') + ')' };
    const out = await db.activatePayment(ref, DAYS);
    return { ok: true, email: out.email };
  }

  // Creates a payment and returns Squad's checkout page address.
  async function startPayment(req) {
    const ref = 'WF' + Date.now() + crypto.randomBytes(4).toString('hex');
    await db.createPayment(ref, req.userEmail, amountMinor, CURRENCY);
    const j = await squad('POST', '/transaction/initiate', {
      amount: amountMinor,
      email: req.userEmail,
      currency: CURRENCY,
      initiate_type: 'inline',
      transaction_ref: ref,
      callback_url: baseUrl(req) + '/billing/return',
      metadata: { product: 'Winner Finder 30 days', email: req.userEmail }
    });
    const url = j && j.data && (j.data.checkout_url || j.data.auth_url);
    if (!url) throw new Error('Squad did not return a payment page.');
    return url;
  }

  // "Start now" button: sign in if needed, then go straight to Squad's payment page.
  app.get('/pay', async (req, res) => {
    const page = (msg) => res.status(503).send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;background:#0f1115;color:#e8eaf0;padding:24px"><p>' + msg + '</p><p><a style="color:#6cb4ff" href="/landing.html">Back</a></p>');
    if (!req.userEmail) return res.redirect('/login.html'); // sign in first, then they tap Start now again
    if (!KEY) return page('Payments are not set up yet.');
    try {
      const st = await status(req.userEmail);
      if (PAYWALL && st.subscribed) return res.redirect('/app');
      res.redirect(await startPayment(req));
    } catch (e) {
      console.error('pay failed:', e.message || e);
      page('Could not start the payment: ' + String(e.message || e).replace(/[<>&]/g, '').slice(0, 160));
    }
  });

  // Same thing as a button call (returns the address instead of redirecting).
  app.post('/api/billing/checkout', async (req, res) => {
    if (!KEY) return res.status(503).json({ error: 'Payments are not set up yet (SQUAD_SECRET_KEY is missing on Render).' });
    if (!req.userEmail) return res.status(401).json({ error: 'Please sign in with Google first.' });
    try { res.json({ url: await startPayment(req) }); }
    catch (e) {
      console.error('checkout failed:', e.message || e);
      res.status(502).json({ error: 'Could not start the payment: ' + String(e.message || e).slice(0, 160) });
    }
  });

  // Squad sends the person back here after paying.
  app.get('/billing/return', async (req, res) => {
    const ref = String(req.query.reference || req.query.transaction_ref || req.query.trxref || '');
    try {
      const out = ref ? await confirm(ref) : { ok: false, reason: 'no reference' };
      if (!out.ok) console.warn('payment not confirmed:', ref, out.reason);
      res.redirect(out.ok ? '/app?paid=1' : '/app?paid=0');
    } catch (e) {
      console.error('payment check failed:', e.message || e);
      res.redirect('/app?paid=0');
    }
  });

  // Squad also tells us by webhook. We never trust the message itself: we re-check with Squad.
  app.post('/api/billing/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
      const sent = String(req.headers['x-squad-encrypted-body'] || '').toLowerCase();
      const want = crypto.createHmac('sha512', KEY).update(raw).digest('hex').toLowerCase();
      if (!KEY || sent.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(want))) return res.status(401).send('bad signature');
      const body = JSON.parse(raw.toString() || '{}');
      const ref = (body.Body && body.Body.transaction_ref) || body.transaction_ref || '';
      if (ref) await confirm(String(ref)).catch((e) => console.error('webhook confirm failed:', e.message || e));
      res.send('ok');
    } catch (e) {
      console.error('webhook failed:', e.message || e);
      res.status(400).send('bad request');
    }
  });

  // The "Manage billing" button: payments are monthly and manual, so there is nothing to manage.
  app.post('/api/billing/portal', (req, res) => res.json({ url: '/app' }));

  // Lock the app until paid (only when REQUIRE_PAYMENT=true).
  // Not paid: the video lists still show, but the product name and score are hidden,
  // and every action (Identify product, Winning analysis, Positive comments, ...) says "Please activate your subscription."
  if (PAYWALL) {
    const LIST_HIDDEN = ['/api/research/my-videos', '/api/research/youtube-viral', '/api/research/youtube-trending']; // shown without product name and score
    const ALWAYS_OPEN = ['/api/saved', '/api/searches', '/api/research/problem'];                                                            // the person's own saved items
    const HIDE = new Set(['product', 'confirmed', 'potential', 'analysis', 'winning', 'aliUrl', 'verdict', 'why']);
    const strip = (o) => {
      if (Array.isArray(o)) return o.map(strip);
      if (o && typeof o === 'object') {
        const c = {};
        for (const k of Object.keys(o)) if (!HIDE.has(k)) c[k] = strip(o[k]);
        return c;
      }
      return o;
    };
    app.use(async (req, res, next) => {
      const p = req.path;
      if (!p.startsWith('/api/') || p.startsWith('/api/auth/') || p.startsWith('/api/billing/') || p === '/api/version') return next();
      // Another of my apps may ask for a store design with the secret DESIGN_API_KEY (checked again in storebuilder.js)
      if (p === '/api/store-design-html' || p === '/api/research' || p === '/api/research/winners' || p === '/api/research/trending' || p === '/api/research/problem' || p === '/api/research/winning' || p === '/api/research/youtube-viral' || p === '/api/research/identify' || p === '/api/research/video-comments' || /^\/api\/research\/winners\/[a-z]+$/.test(p)) { // the Builder server may ask for winners and keyword search with the same secret key
        const k = process.env.DESIGN_API_KEY || '';
        const got = String(req.headers['x-design-key'] || '');
        if (k.length >= 20 && got.length === k.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(k))) return next();
      }
      if (!req.userEmail) return res.status(401).json({ error: 'Please sign in with Google.' });
      const st = await status(req.userEmail);
      if (st.subscribed) return next();
      if (ALWAYS_OPEN.includes(p)) return next();
      if (LIST_HIDDEN.includes(p)) {
        const send = res.json.bind(res);
        res.json = (body) => send(strip(body));
        return next();
      }
      res.status(402).json({ error: 'Please activate your subscription.' });
    });
  }
};
