'use strict';

const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const security = require('../security');
const { createApp } = require('../server');

const TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature';
const STAFF_KEY = 'staff-key-0123456789abcdef';
const EHR_KEY = 'ehr-key-0123456789abcdef';
const SHARED = 'shared-secret-0123456789abcdef';

function baseEnv(overrides = {}) {
  return Object.assign({
    NODE_ENV: 'test',
    AUTH_ENFORCE: 'false',
    SUPABASE_URL: 'https://tuxqiqqwqahnrpflpfug.supabase.co',
    SUPABASE_ANON_KEY: 'sb_publishable_test_key',
    STAFF_API_KEY: '',
    EHR_API_KEY: '',
    SHARED_SECRET: '',
    STAFF_EMAILS: '',
    ALLOWED_ORIGINS: '',
    APPS_SCRIPT_URL: '',
    ANTHROPIC_API_KEY: '',
    GMAIL_INTAKE_WEBHOOK_URL: '',
    GMAIL_INTAKE_WEBHOOK_SECRET: '',
  }, overrides);
}

function userFetcher(user, calls) {
  return async function fetcher(url, options) {
    if (calls) calls.push({ url, options });
    if (String(url).includes('/auth/v1/user')) {
      const header = options && options.headers && options.headers.authorization;
      if (header === `Bearer ${TOKEN}`) {
        return { ok: true, json: async () => user };
      }
      return { ok: false, status: 401, json: async () => ({}) };
    }
    throw new Error(`unexpected network call ${url}`);
  };
}

async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    return await fn(server.address().port);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function hit(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test.beforeEach(() => security.clearAuthCache());

test('startup summary names the mode and never prints secret values', () => {
  const summary = security.startupSummary(baseEnv({
    AUTH_ENFORCE: 'false',
    NODE_ENV: 'production',
    STAFF_API_KEY: STAFF_KEY,
  }));
  assert.match(summary, /mode=log/);
  assert.match(summary, /production=true/);
  assert.match(summary, /STAFF_API_KEY/);
  assert.equal(summary.includes(STAFF_KEY), false);
  assert.match(summary, /AUTH_ENFORCE=true/);
  assert.match(security.startupSummary(baseEnv({ AUTH_ENFORCE: 'true' })), /mode=enforce/);
});

test('origin allowlist defaults to the clinic front ends and can be replaced', () => {
  const defaults = security.parseAllowedOrigins(baseEnv());
  for (const origin of security.DEFAULT_ORIGINS) assert.equal(defaults.has(origin), true);
  assert.equal(defaults.has('http://localhost:3000'), true);
  const production = security.parseAllowedOrigins(baseEnv({ NODE_ENV: 'production' }));
  assert.equal(production.has('http://localhost:3000'), false);
  const custom = security.parseAllowedOrigins(baseEnv({
    ALLOWED_ORIGINS: 'https://www.synviajointandspine.com/',
  }));
  assert.deepEqual([...custom], ['https://www.synviajointandspine.com']);
});

test('Twilio webhook signatures accept the signed body and reject tampering', () => {
  const params = { Body: 'YES', From: '+15551212' };
  const url = 'https://synvia-backend.onrender.com/inbound-sms';
  const token = 'twilio-auth-token';
  const signature = security.twilioSignature(token, url, params);
  assert.equal(security.twilioSignatureValid(token, signature, url, params), true);
  assert.equal(security.twilioSignatureValid(token, signature, url, { ...params, Body: 'NO' }), false);
  assert.equal(security.twilioSignatureValid('', signature, url, params), false);
});

test('Twilio webhook middleware fails closed only when enforcement is on', async () => {
  const params = { Body: 'YES', From: '+15551212' };
  const token = 'twilio-auth-token';
  async function boot(env) {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.post('/inbound-sms', security.requireTwilioSignature({ env }), (req, res) => {
      res.type('text/xml').send('<Response></Response>');
    });
    return withServer(app, async (port) => {
      const body = new URLSearchParams(params).toString();
      const signature = security.twilioSignature(token, `${env.PUBLIC_BASE_URL}/inbound-sms`, params);
      const signed = await hit(port, {
        method: 'POST',
        path: '/inbound-sms',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(body),
          'x-twilio-signature': signature,
        },
        body,
      });
      const unsigned = await hit(port, {
        method: 'POST',
        path: '/inbound-sms',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(body),
        },
        body,
      });
      return { signed, unsigned };
    });
  }
  const open = await boot(baseEnv({
    AUTH_ENFORCE: 'false',
    TWILIO_AUTH_TOKEN: token,
    PUBLIC_BASE_URL: 'https://synvia-backend.onrender.com',
  }));
  assert.equal(open.unsigned.status, 200);
  const closed = await boot(baseEnv({
    AUTH_ENFORCE: 'true',
    TWILIO_AUTH_TOKEN: token,
    PUBLIC_BASE_URL: 'https://synvia-backend.onrender.com',
  }));
  assert.equal(closed.signed.status, 200);
  assert.equal(closed.unsigned.status, 403);
  const unconfigured = await boot(baseEnv({ AUTH_ENFORCE: 'true', TWILIO_AUTH_TOKEN: '' }));
  assert.equal(unconfigured.unsigned.status, 503);
});

test('health stays public and CORS reflects only allowlisted origins', async () => {
  const app = createApp({ env: baseEnv(), fetcher: userFetcher({ id: 'u', email: 'a@synviajointandspine.com' }) });
  await withServer(app, async (port) => {
    const health = await hit(port, { path: '/' });
    assert.equal(health.status, 200);
    assert.equal(health.json.status.includes('SYNVIA'), true);
    assert.equal(health.headers['x-powered-by'], undefined);

    const allowed = await hit(port, {
      path: '/',
      headers: { origin: 'https://www.synviajointandspine.com' },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers['access-control-allow-origin'], 'https://www.synviajointandspine.com');

    const denied = await hit(port, {
      method: 'POST',
      path: '/send-sms',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ to: '+15555550123', body: 'hi' }),
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers['access-control-allow-origin'], undefined);

    const preflight = await hit(port, {
      method: 'OPTIONS',
      path: '/api/claude',
      headers: {
        origin: 'https://frabjous-dragon-78f880.netlify.app',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'https://frabjous-dragon-78f880.netlify.app');
    assert.match(preflight.headers['access-control-allow-headers'], /authorization/i);
  });
});

test('log mode records missing staff auth and enforce mode rejects it', async () => {
  const fetcher = userFetcher({ id: 'user-1', email: 'staff@synviajointandspine.com' });
  const open = createApp({ env: baseEnv({ AUTH_ENFORCE: 'false' }), fetcher });
  await withServer(open, async (port) => {
    const status = await hit(port, { path: '/ghl/status' });
    assert.equal(status.status, 200);
    assert.equal(status.json.connected, false);
  });

  const closed = createApp({ env: baseEnv({ AUTH_ENFORCE: 'true' }), fetcher });
  await withServer(closed, async (port) => {
    const missing = await hit(port, { path: '/ghl/status' });
    assert.equal(missing.status, 401);
    const sms = await hit(port, {
      method: 'POST',
      path: '/send-sms',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: '+15555550123', body: 'hi' }),
    });
    assert.equal(sms.status, 401);
    const bad = await hit(port, {
      path: '/ghl/status',
      headers: { authorization: `Bearer ${TOKEN}wrong` },
    });
    assert.equal(bad.status, 401);
    const ok = await hit(port, {
      path: '/ghl/status',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(ok.status, 200);
    const byKey = await hit(port, {
      path: '/ehr/all',
      headers: { 'x-api-key': STAFF_KEY },
    });
    assert.equal(byKey.status, 401);
  });

  const keyed = createApp({
    env: baseEnv({ AUTH_ENFORCE: 'true', STAFF_API_KEY: STAFF_KEY, SUPABASE_URL: '', SUPABASE_ANON_KEY: '' }),
    fetcher: async () => { throw new Error('supabase should not be called for an API key'); },
  });
  await withServer(keyed, async (port) => {
    const ok = await hit(port, { path: '/ghl/status', headers: { 'x-api-key': STAFF_KEY } });
    assert.equal(ok.status, 200);
    const shared = await hit(port, {
      path: '/ghl/status',
      headers: { 'x-shared-secret': STAFF_KEY },
    });
    assert.equal(shared.status, 200);
  });
});

test('enforcement fails closed when no verifier and no server secret are configured', async () => {
  const app = createApp({
    env: baseEnv({
      AUTH_ENFORCE: 'true',
      NODE_ENV: 'production',
      SUPABASE_URL: '',
      SUPABASE_ANON_KEY: '',
      STAFF_API_KEY: '',
      EHR_API_KEY: '',
      SHARED_SECRET: '',
    }),
    fetcher: async () => { throw new Error('should not be called'); },
  });
  await withServer(app, async (port) => {
    const status = await hit(port, { path: '/ghl/status' });
    assert.equal(status.status, 503);
    const revenue = await hit(port, { path: '/revenue/summary' });
    assert.equal(revenue.status, 503);
  });
});

test('a Supabase verifier outage fails closed while enforcement is on', async () => {
  const app = createApp({
    env: baseEnv({ AUTH_ENFORCE: 'true' }),
    fetcher: async () => { throw new Error('network down'); },
  });
  await withServer(app, async (port) => {
    const status = await hit(port, {
      path: '/api/claude',
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: '{}',
    });
    assert.equal(status.status, 503);
  });
});

test('staff email allowlist rejects other Supabase users', async () => {
  const app = createApp({
    env: baseEnv({ AUTH_ENFORCE: 'true', STAFF_EMAILS: 'doctor@synviajointandspine.com' }),
    fetcher: userFetcher({ id: 'user-1', email: 'stranger@example.com' }),
  });
  await withServer(app, async (port) => {
    const status = await hit(port, {
      path: '/ghl/status',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(status.status, 403);
  });
});

test('revenue and sheet routes keep their existing secrets when enforcement is off', async () => {
  const logs = [];
  const original = console.warn;
  console.warn = (...args) => logs.push(args.join(' '));
  try {
    const app = createApp({
      env: baseEnv({ AUTH_ENFORCE: 'false', EHR_API_KEY: EHR_KEY, SHARED_SECRET: SHARED }),
      fetcher: userFetcher({ id: 'user-1', email: 'staff@synviajointandspine.com' }),
    });
    await withServer(app, async (port) => {
      const openRevenue = await hit(port, { path: '/revenue/summary' });
      assert.equal(openRevenue.status, 401);
      const revenue = await hit(port, { path: '/revenue/summary', headers: { 'x-api-key': EHR_KEY } });
      assert.equal(revenue.status, 200);
      assert.equal(revenue.json.ok, true);
      const query = await hit(port, { path: `/revenue/patient/missing?key=${encodeURIComponent(EHR_KEY)}` });
      assert.equal(query.status, 404);
      const sheets = await hit(port, {
        method: 'POST',
        path: '/sheets-write',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secret: 'wrong-secret-value' }),
      });
      assert.equal(sheets.status, 401);
      const sheetsOk = await hit(port, {
        method: 'POST',
        path: '/sheets-write',
        headers: { 'content-type': 'application/json', 'x-shared-secret': SHARED },
        body: JSON.stringify({ type: 'ping' }),
      });
      assert.equal(sheetsOk.status, 500);
      assert.match(sheetsOk.json.error, /APPS_SCRIPT_URL/);
    });
  } finally {
    console.warn = original;
  }
  assert.equal(logs.some((line) => line.includes(EHR_KEY) || line.includes(SHARED)), false);
  assert.equal(logs.some((line) => line.includes('query_or_body=1')), true);
});

test('live revenue sheet still requires a Supabase session when enforcement is off', async () => {
  const calls = [];
  const app = createApp({
    env: baseEnv({ AUTH_ENFORCE: 'false' }),
    fetcher: userFetcher({ id: 'user-1', email: 'staff@synviajointandspine.com' }, calls),
  });
  await withServer(app, async (port) => {
    const missing = await hit(port, {
      method: 'POST',
      path: '/revenue/sheet-live',
      headers: { origin: 'https://frabjous-dragon-78f880.netlify.app' },
    });
    assert.equal(missing.status, 401);
    assert.equal(calls.length, 0);
    const authed = await hit(port, {
      method: 'POST',
      path: '/revenue/sheet-live',
      headers: {
        origin: 'https://lively-conkies-188f3e.netlify.app',
        authorization: `Bearer ${TOKEN}`,
      },
    });
    assert.equal(authed.status, 503);
    assert.match(calls[0].url, /\/auth\/v1\/user$/);
  });
});

test('patient intake stays reachable without staff auth and is rate limited', async () => {
  const app = createApp({
    env: baseEnv({ AUTH_ENFORCE: 'true', INTAKE_RATE_LIMIT_MAX: 2, INTAKE_RATE_LIMIT_WINDOW_MS: 60000 }),
    fetcher: async () => { throw new Error('intake must not call fetch'); },
  });
  await withServer(app, async (port) => {
    const headers = {
      origin: 'https://synviaintakeform.netlify.app',
      'content-type': 'application/x-www-form-urlencoded',
    };
    const first = await hit(port, { method: 'POST', path: '/intake-submit', headers, body: 'firstName=A' });
    assert.equal(first.status, 500);
    assert.match(first.json.message, /APPS_SCRIPT_URL/);
    await hit(port, { method: 'POST', path: '/intake-submit', headers, body: 'firstName=B' });
    const limited = await hit(port, { method: 'POST', path: '/intake-submit', headers, body: 'firstName=C' });
    assert.equal(limited.status, 429);
    const foreign = await hit(port, {
      method: 'POST',
      path: '/intake-pdf',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'firstName=A',
    });
    assert.equal(foreign.status, 403);
  });
});

test('SMS and AI routes are rate limited before they can spend a provider key', async () => {
  const calls = [];
  const app = createApp({
    env: baseEnv({
      AUTH_ENFORCE: 'true',
      AI_RATE_LIMIT_MAX: 2,
      AI_RATE_LIMIT_WINDOW_MS: 60000,
      SMS_RATE_LIMIT_MAX: 2,
      SMS_RATE_LIMIT_WINDOW_MS: 60000,
    }),
    fetcher: async (url) => { calls.push(url); throw new Error('should not run'); },
  });
  await withServer(app, async (port) => {
    const headers = { 'content-type': 'application/json' };
    const first = await hit(port, { method: 'POST', path: '/api/claude', headers, body: '{}' });
    const second = await hit(port, { method: 'POST', path: '/api/claude', headers, body: '{}' });
    const third = await hit(port, { method: 'POST', path: '/api/claude', headers, body: '{}' });
    assert.equal(first.status, 401);
    assert.equal(second.status, 401);
    assert.equal(third.status, 429);
    assert.equal(third.headers['retry-after'] > 0, true);
    assert.equal(calls.length, 0);
    const sms = [];
    for (let i = 0; i < 3; i += 1) {
      sms.push(await hit(port, {
        method: 'POST',
        path: '/send-sms',
        headers,
        body: JSON.stringify({ to: '+15555550123', body: 'hi' }),
      }));
    }
    assert.equal(sms[0].status, 401);
    assert.equal(sms[2].status, 429);
  });
});

test('HighLevel callback requires the issued state only when enforcement is on', async () => {
  const enforced = createApp({
    env: baseEnv({ AUTH_ENFORCE: 'true', STAFF_API_KEY: STAFF_KEY, SUPABASE_URL: '', SUPABASE_ANON_KEY: '' }),
    fetcher: async () => { throw new Error('token exchange should not run'); },
  });
  await withServer(enforced, async (port) => {
    const blocked = await hit(port, { path: '/ghl/callback' });
    assert.equal(blocked.status, 403);
    const start = await hit(port, { path: '/ghl/auth', headers: { 'x-api-key': STAFF_KEY } });
    assert.equal(start.status, 302);
    const location = start.headers.location || '';
    assert.match(location, /state=/);
    const state = new URL(location).searchParams.get('state');
    const missingCode = await hit(port, { path: `/ghl/callback?state=${state}` });
    assert.equal(missingCode.status, 400);
    const replay = await hit(port, { path: `/ghl/callback?state=${state}` });
    assert.equal(replay.status, 403);
  });

  const logging = createApp({
    env: baseEnv({ AUTH_ENFORCE: 'false' }),
    fetcher: async () => { throw new Error('token exchange should not run'); },
  });
  await withServer(logging, async (port) => {
    const callback = await hit(port, { path: '/ghl/callback' });
    assert.equal(callback.status, 400);
  });
});
