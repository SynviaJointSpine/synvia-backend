const fs = require('fs');
const path = require('path');
const { validateConsultation, PAIN_LABELS } = require('./validate');
const { createStore, defaultDataDir } = require('./store');
const { secretFrom, verifyStaffLink } = require('./staff-link');
const { deliverRecord, due } = require('./deliver');

const SUCCESS = 'The SYNVIA team will contact you to arrange a time.';
const PAGE = path.join(__dirname, 'public', 'index.html');
const HERO = path.join(__dirname, 'public', 'sled-hero.jpg');

function publicBase(req, env) {
  if (env.PUBLIC_BASE_URL) return env.PUBLIC_BASE_URL.replace(/\/$/, '');
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  const host = (req.get('x-forwarded-host') || req.get('host') || 'localhost').split(',')[0].trim();
  return `${proto}://${host}`;
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function deniedPage() {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Link unavailable</title><body style="font-family:Georgia,serif;background:#f7f9fc;color:#173658;padding:48px"><p>This link is not valid.</p></body></html>`;
}

function detailsPage(record) {
  const s = record.submission;
  const rows = [
    ['Name', s.name],
    ['Phone', s.phoneDisplay || s.phone],
    ['Email', s.email],
    ['Pain location', (s.painLocations || []).map((item) => PAIN_LABELS[item] || item).join(', ')],
    ['Duration', s.duration],
    ['Previous treatments', (s.previousTreatments || []).join(', ')],
    ['Other treatment', s.otherTreatment || '—'],
    ['Submitted', record.createdAt],
    ['System test', s.synthetic ? 'Yes — outreach suppressed' : 'No'],
  ];
  const channels = ['email', 'sandy', 'ghl'].map((name) => {
    const delivery = record.deliveries[name] || {};
    const extra = delivery.result && delivery.result.contactId
      ? ` Contact ${delivery.result.contactId}. Opportunity ${delivery.result.opportunityId || '—'}.`
      : '';
    const workflow = name === 'ghl' && delivery.workflow
      ? ` Workflow ${delivery.workflow.status}: ${delivery.workflow.error}.`
      : '';
    return `<li><strong>${escapeHtml(name)}</strong> — ${escapeHtml(delivery.status || 'pending')}${delivery.error ? `: ${escapeHtml(delivery.error)}` : ''}${escapeHtml(extra)}${escapeHtml(workflow)}</li>`;
  }).join('');
  const body = rows.map(([label, value]) =>
    `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`
  ).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Consultation request</title>
    <style>body{margin:0;background:#f7f9fc;color:#19283e;font:16px/1.5 Georgia,serif}main{max-width:720px;margin:auto;padding:28px 18px 48px}h1{font-size:32px;line-height:1.1;color:#173658}dl{display:grid;gap:12px;background:#fff;border:1px solid #dbe4ef;border-radius:18px;padding:18px}div{display:grid;grid-template-columns:160px 1fr;gap:8px}dt{color:#70582f;font-family:system-ui,sans-serif;font-size:13px}dd{margin:0}ul{padding-left:18px}</style></head>
    <body><main><p>SYNVIA staff</p><h1>${escapeHtml(s.name)}</h1><dl>${body}</dl><h2>Delivery</h2><ul>${channels}</ul></main></body></html>`;
}

function install(app, options = {}) {
  const env = options.env || process.env;
  const dataDir = options.dataDir || defaultDataDir();
  const store = options.store || createStore(dataDir);
  const staffSecret = options.staffSecret || secretFrom(env, dataDir);
  const fetcher = options.fetcher || fetch;
  const mailer = options.mailer || require('@sendgrid/mail');
  const hits = new Map();
  const inflight = new Set();

  async function runDelivery(record, req) {
    if (inflight.has(record.id)) {
      while (inflight.has(record.id)) await new Promise((resolve) => setTimeout(resolve, 25));
      return store.get(record.id);
    }
    inflight.add(record.id);
    try {
      const current = store.get(record.id) || record;
      await deliverRecord(current, deps(req));
      await store.save(current);
      return current;
    } finally {
      inflight.delete(record.id);
    }
  }

  function deps(req) {
    return {
      env,
      fetcher,
      mailer,
      ghl: options.ghl || null,
      staffSecret,
      baseUrl: req ? publicBase(req, env) : (env.PUBLIC_BASE_URL || 'http://127.0.0.1'),
    };
  }

  app.get(['/consultation', '/consultation/'], (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.type('html').send(fs.readFileSync(PAGE));
  });

  app.get('/consultation/sled-hero.jpg', (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('jpg').send(fs.readFileSync(HERO));
  });

  app.post('/api/consultation', async (req, res) => {
    try {
      if (options.rateLimit !== false) {
        const ip = req.ip || req.socket?.remoteAddress || 'local';
        const now = Date.now();
        const recent = (hits.get(ip) || []).filter((time) => now - time < 600000);
        recent.push(now);
        hits.set(ip, recent);
        if (recent.length > 40) return res.status(429).json({ ok: false, message: 'Please wait a moment and try again.' });
      }
      if (req.body && String(req.body.website || '').trim()) {
        return res.json({ ok: true, message: SUCCESS });
      }
      const validated = validateConsultation({
        ...(req.body || {}),
        idempotencyKey: req.get('Idempotency-Key') || req.body?.idempotencyKey,
      });
      if (!validated.ok) return res.status(400).json({ ok: false, errors: validated.errors });
      const { record, created } = await store.create(validated.value);
      await runDelivery(record, req);
      res.status(created ? 201 : 200).json({ ok: true, message: SUCCESS });
    } catch (err) {
      console.error('[consultation] submit failed', err.message);
      res.status(500).json({ ok: false, message: "We couldn't send your request. Please try again." });
    }
  });

  app.get('/consultation/requests/:id', (req, res) => {
    const payload = verifyStaffLink(String(req.query.t || ''), staffSecret);
    if (!payload || payload.id !== req.params.id) return res.status(401).type('html').send(deniedPage());
    const record = store.get(req.params.id);
    if (!record) return res.status(404).type('html').send(deniedPage());
    res.set('Cache-Control', 'no-store, private');
    res.type('html').send(detailsPage(record));
  });

  async function retryPending() {
    for (const item of store.pending()) {
      if (!due(item)) continue;
      const record = store.get(item.id);
      if (!record) continue;
      await runDelivery(record, null);
    }
  }

  if (options.schedule !== false) {
    const timer = setInterval(() => {
      retryPending().catch((err) => console.error('[consultation] retry', err.message));
    }, 60000);
    if (timer.unref) timer.unref();
    retryPending().catch((err) => console.error('[consultation] retry', err.message));
  }

  return { store, retryPending, dataDir };
}

module.exports = { install, SUCCESS };
