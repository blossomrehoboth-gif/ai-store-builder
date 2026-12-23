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
  .catch((e) => { ready = null; throw e; }));

const text = (v, n) => String(v || '').slice(0, n);
const link = (v) => (/^https?:\/\//i.test(v || '') ? text(v, 1000) : '');

// Browser code for the dashboard and the two saved pages.
function browser() {
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
  const box = document.getElementById('list');
  async function load() {
    const r = await fetch('/api/saved');
    if (!r.ok) { if (box) box.innerHTML = '<div class="card">Could not load. Try again.</div>'; return; }
    const all = (await r.json()).items;
    document.querySelectorAll('a.view').forEach((a) => {
      const kind = a.getAttribute('href').includes('videos') ? 'video' : 'product';
      a.parentNode.querySelector('.n').textContent = all.filter((x) => x.kind === kind).length;
    });
    if (!box) return;
    const items = all.filter((x) => x.kind === box.dataset.kind);
    box.innerHTML = items.length ? items.map((x) => '<div class="card" style="margin-bottom:12px">' +
      (x.image ? '<img src="' + esc(x.image) + '" alt="" style="width:100%;border-radius:10px">' : '') +
      '<p><a href="' + esc(x.url) + '" target="_blank" rel="noopener">' + esc(x.title) + '</a></p>' +
      '<p>' + esc(x.info) + '</p><button type="button" data-del="' + x.id + '">Remove</button></div>').join('')
      : '<div class="card">Nothing saved yet.</div>';
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-del]');
    if (!b) return;
    b.disabled = true;
    await fetch('/api/saved/' + b.dataset.del, { method: 'DELETE' });
    load();
  });
  load();
}

module.exports = (app, requireUser) => {
  app.get('/saved-list.js', (req, res) => res.type('js').send('(' + browser.toString() + ')();'));

  const run = (fn) => async (req, res) => {
    try { await init(); await fn(req, res, String(req.user.id)); }
    catch (e) { console.error('saved:', e.message); res.status(500).json({ error: 'Could not reach saved items.' }); }
  };

  app.get('/api/saved', requireUser, run(async (req, res, uid) => {
    const r = await pool.query('SELECT id, kind, title, url, image, info FROM sb_saved WHERE user_id=$1 ORDER BY id DESC LIMIT 500', [uid]);
    res.json({ items: r.rows });
  }));

  app.post('/api/saved', requireUser, run(async (req, res, uid) => {
    const b = req.body || {};
    if (!['video', 'product'].includes(b.kind) || !b.title || !link(b.url)) return res.status(400).json({ error: 'Nothing to save.' });
    await pool.query('INSERT INTO sb_saved (user_id, kind, title, url, image, info) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [uid, b.kind, text(b.title, 300), link(b.url), link(b.image), text(b.info, 500)]);
    res.json({ ok: true });
  }));

  app.delete('/api/saved/:id', requireUser, run(async (req, res, uid) => {
    await pool.query('DELETE FROM sb_saved WHERE id=$1 AND user_id=$2', [parseInt(req.params.id, 10) || 0, uid]);
    res.json({ ok: true });
  }));
};
