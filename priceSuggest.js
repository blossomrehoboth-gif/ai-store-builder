// Price suggestions: proposes a small price change from recent sales. Nothing changes until the seller approves.
// Hook up in server.js with: require('./priceSuggest')(app, db, requireUser);
const DAY = 24 * 60 * 60 * 1000;
const WAIT_DAYS = 14;
const API = '2024-10';

// Lowest price that still leaves about $1 after estimated shipping ($4), card fee (2.9% + $0.30),
// ads (20%) and the app fee (5%).
const floorPrice = (cost) => Math.ceil(((cost + 4 + 0.3 + 1) / (1 - 0.029 - 0.2 - 0.05)) * 100) / 100;
const cents = (n) => Math.round(n * 100) / 100;

function suggest({ price, cost, sold, ageDays }) {
  if (!(cost > 0) || !(price > 0)) return { price: null, why: 'Supplier cost is unknown.' };
  const floor = floorPrice(cost);
  if (price < floor) return { price: floor, why: 'You may lose money at this price. Suggested: raise it (estimate).' };
  if (!(ageDays >= WAIT_DAYS)) return { price: null, why: `Wait ${WAIT_DAYS} days after adding or changing a price.` };
  if (sold >= 5) return { price: cents(price * 1.05), why: `${sold} sold in ${WAIT_DAYS} days. Try 5% higher.` };
  if (sold === 0) {
    const lower = Math.max(floor, cents(price * 0.95));
    if (lower < price) return { price: lower, why: `No sales in ${WAIT_DAYS} days. You can try a lower price.` };
    return { price: null, why: 'No sales, but a lower price would risk a loss. Check your ads and photos.' };
  }
  return { price: null, why: `${sold} sold in ${WAIT_DAYS} days. Keep this price.` };
}

async function graphql(shop, token, query, variables) {
  const r = await fetch(`https://${shop}/admin/api/${API}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables }),
  });
  return r.json();
}

async function build(db, userId) {
  const [mappings, orders] = await Promise.all([db.getAllProductMappings(userId), db.getOrders(userId)]);
  const byShop = new Map();
  for (const m of mappings) byShop.set(m[1].shop, [...(byShop.get(m[1].shop) || []), m]);
  const items = [];
  for (const [shop, list] of byShop) {
    const token = await db.getShopTokenForUser(shop, userId);
    if (!token) continue;
    for (let i = 0; i < list.length; i += 50) {
      const part = list.slice(i, i + 50);
      const d = await graphql(shop, token,
        `query($ids: [ID!]!) {
          shop { currencyCode }
          nodes(ids: $ids) { ... on Product { id createdAt featuredImage { url } variants(first: 100) { nodes { id price } } } }
        }`,
        { ids: part.map(([id]) => id) });
      if (!d?.data?.nodes) throw new Error('Shopify did not answer for ' + shop);
      for (const [id, info] of part) {
        const product = d.data.nodes.find((n) => n && n.id === id);
        const variant = product?.variants?.nodes?.find((v) => v.id === info.variantId);
        if (!variant) continue; // deleted in Shopify
        const price = Number(variant.price);
        const since = info.priceChangedAt || product.createdAt;
        const from = Math.max(Date.now() - WAIT_DAYS * DAY, new Date(since).getTime());
        const sold = orders
          .filter((o) => o.shop === shop && new Date(o.receivedAt).getTime() >= from)
          .reduce((n, o) => n + (o.lineItems || [])
            .filter((li) => info.cjPid && li.cjPid === info.cjPid)
            .reduce((a, li) => a + (Number(li.quantity) || 0), 0), 0);
        const s = d.data.shop.currencyCode !== 'USD'
          ? { price: null, why: 'Suggestions only work for stores that use US dollars.' }
          : suggest({ price, cost: Number(info.lastKnownCost), sold, ageDays: (Date.now() - new Date(since).getTime()) / DAY });
        items.push({ id, shop, image: product.featuredImage?.url || null, title: info.title, price, sold, suggested: s.price, why: s.why, token, info });
      }
    }
  }
  return items;
}

module.exports = function registerPriceSuggest(app, db, requireUser) {
  app.get('/api/price-suggestions', requireUser, async (req, res) => {
    try {
      const items = await build(db, req.user.id);
      res.json({ items: items.map(({ token, info, ...x }) => x) });
    } catch (e) {
      console.error('Price suggestions failed:', e);
      res.status(500).json({ error: 'Could not load price suggestions. Try again later.' });
    }
  });

  app.post('/api/price-suggestions/apply', requireUser, async (req, res) => {
    try {
      const item = (await build(db, req.user.id)).find((x) => x.id === req.body.id);
      // Only the price we suggest right now can be applied, never a number sent by the browser.
      if (!item || item.suggested == null || item.suggested !== Number(req.body.price)) {
        return res.status(409).json({ error: 'This suggestion has changed. Reload the page.' });
      }
      const d = await graphql(item.shop, item.token,
        `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { field message } }
        }`,
        { productId: item.id, variants: [{ id: item.info.variantId, price: item.suggested.toFixed(2) }] });
      const result = d?.data?.productVariantsBulkUpdate;
      if (d?.errors || !result || result.userErrors.length) {
        console.error('Price change refused:', JSON.stringify(d?.errors || result).slice(0, 300));
        return res.status(502).json({ error: 'Shopify did not change the price.' });
      }
      await db.setProductMapping(item.id, { ...item.info, shopifyPrice: item.suggested, priceChangedAt: new Date().toISOString() });
      res.json({ ok: true });
    } catch (e) {
      console.error('Price change failed:', e);
      res.status(500).json({ error: 'Could not change the price. Check the product in Shopify.' });
    }
  });
};
module.exports.suggest = suggest;
