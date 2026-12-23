// Saved videos and products, kept per user in the database.
const { Pool } = require('pg');

const url = process.env.DATABASE_URL || '';
const cfg = { connectionString: url };
if (!/sslmode=/.test(url)) {
  const host = (url.split('@')[1] || '').split('/')[0].split(':')[0];
  if (host.includes('.') && host !== '127.0.0.1') cfg.ssl = { rejectUnauthorized: false };
}
const pool = new Pool(cfg);

let ready;
const init = () => ready || (ready = pool.query(`CREATE TABLE IF NOT EXISTS sb_saved (
  id SERIAL PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  title TEXT NOT NULL, url TEXT NOT NULL, image TEXT, info TEXT,
  created_at TIMESTAMPTZ DEFAULT now(), UNIQUE (user_id, kind, url, title))`)
  .then(() => pool.query('ALTER TABLE sb_saved ADD COLUMN IF NOT EXISTS data TEXT'))
  .catch((e) => { ready = null; throw e; }));

const text = (v, n) => String(v || '').slice(0, n);
const link = (v) => (/^https?:\/\//i.test(v || '') ? text(v, 1000) : '');

// Browser code: auto-saves what the two finder pages show, and shows saved items with the same design.
function browser() {
  const path = location.pathname;
  if (path.includes('saved-videos')) return location.replace('/video-research.html?saved=1');
  if (path.includes('saved-products')) return location.replace('/research.html?saved=1');

  const get = async () => {
    const r = await fetch('/api/saved');
    if (!r.ok) throw new Error('Could not load saved items.');
    return (await r.json()).items;
  };
  const make = window.card;
  if (!make) { // dashboard: show the counts
    const links = [...document.querySelectorAll('a.view')].map((a) => {
      const kind = a.getAttribute('href').includes('video') ? 'video' : 'product';
      a.setAttribute('href', (kind === 'video' ? '/video-research.html' : '/research.html') + '?saved=1'); // skip the old page
      return { a, kind };
    });
    get().then((all) => links.forEach(({ a, kind }) => {
      a.parentNode.querySelector('.n').textContent = all.filter((x) => x.kind === kind).length;
    })).catch(() => {});
    return;
  }

  const video = path.includes('video');
  if (!new URLSearchParams(location.search).has('saved')) {
    let queue = [];
    window.card = (x) => {
      if (!queue.length) setTimeout(() => {
        const items = queue; queue = [];
        fetch('/api/saved', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }) });
      }, 500);
      queue.push(video
        ? { kind: 'video', title: x.title, url: x.url, image: x.thumb, data: x }
        : { kind: 'product', title: x.name, url: productUrl(x), image: x.image, data: x });
      return make(x);
    };
    return;
  }

  const $id = (i) => document.getElementById(i);
  const name = video ? 'Saved videos' : 'Saved products';
  document.title = name;
  document.querySelector('h1').textContent = name;
  document.querySelector('.sub').textContent = 'Newest first.';
  document.querySelectorAll('.wrap > .row').forEach((e) => { e.style.display = 'none'; });
  const status = $id('status'), out = $id('out');
  status.textContent = 'Loading…';

  get().then((all) => {
    const items = all.filter((x) => x.kind === (video ? 'video' : 'product'));
    status.textContent = items.length ? items.length + ' saved' : 'Nothing saved yet.';
    for (const x of items) {
      let d = null;
      try { d = JSON.parse(x.data); } catch (e) {}
      if (!d) d = video
        ? { id: (x.url.match(/(?:v=|shorts\/|youtu\.be\/)([\w-]{11})/) || [])[1], title: x.title, url: x.url, thumb: x.image, channel: x.info }
        : { name: x.title, image: x.image };
      out.insertAdjacentHTML('beforeend', make(d));
      const el = out.lastElementChild;
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'chip'; del.textContent = 'Remove';
      del.style.marginTop = '8px';
      del.onclick = async () => {
        del.disabled = true;
        const r = await fetch('/api/saved/' + x.id, { method: 'DELETE' });
        if (r.ok) el.remove(); else del.disabled = false;
      };
      (el.querySelector('.vact') || el.querySelector('.wa-out').parentNode).appendChild(del);
    }
    if (!video && typeof io !== 'undefined' && io) out.querySelectorAll('.pso').forEach((p) => io.observe(p));
  }).catch((e) => { status.textContent = e.message; });
}

module.exports = (app, requireUser) => {
  app.get('/saved-list.js', (req, res) => res.type('js').send('(' + browser.toString() + ')();'));

  const run = (fn) => async (req, res) => {
    try { await init(); await fn(req, res, String(req.user.id)); }
    catch (e) { console.error('saved:', e.message); res.status(500).json({ error: 'Could not reach saved items.' }); }
  };

  app.get('/api/saved', requireUser, run(async (req, res, uid) => {
    const r = await pool.query('SELECT id, kind, title, url, image, info, data FROM sb_saved WHERE user_id=$1 ORDER BY id DESC LIMIT 500', [uid]);
    res.json({ items: r.rows });
  }));

  app.post('/api/saved', requireUser, run(async (req, res, uid) => {
    const list = Array.isArray(req.body && req.body.items) ? req.body.items.slice(0, 60) : [];
    for (const b of list) {
      if (!b || !['video', 'product'].includes(b.kind) || !b.title || !link(b.url)) continue;
      const data = JSON.stringify(b.data || null);
      await pool.query(`INSERT INTO sb_saved (user_id, kind, title, url, image, data) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (user_id, kind, url, title) DO UPDATE SET data = EXCLUDED.data, image = EXCLUDED.image`,
        [uid, b.kind, text(b.title, 300), link(b.url), link(b.image), data.length <= 8000 ? data : null]);
    }
    res.json({ ok: true });
  }));

  app.delete('/api/saved/:id', requireUser, run(async (req, res, uid) => {
    await pool.query('DELETE FROM sb_saved WHERE id=$1 AND user_id=$2', [parseInt(req.params.id, 10) || 0, uid]);
    res.json({ ok: true });
  }));
};
