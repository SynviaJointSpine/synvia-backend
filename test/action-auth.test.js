const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { afterEach, beforeEach, describe, test } = require('node:test');
const security = require('../security');
const { app, setGhlFetcher, setSmsSender } = require('../server');
const legacy = require('../synvia-backend/server');

const SECRET = 'unit-test-action-secret-value!!';
const PHONE = '+15555550100';
const MANAGED = [
  'ACTION_WEBHOOK_SECRET',
  'SHARED_SECRET',
  'EHR_API_KEY',
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'CORS_ALLOWED_ORIGINS',
  'SMS_ALLOW_ARBITRARY_RECIPIENTS',
  'SMS_ALLOWED_NUMBERS',
  'SMS_RATE_MAX',
  'SMS_RATE_WINDOW_MS',
  'TWILIO_FROM_NUMBER',
  'TWILIO_PHONE',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'PUBLIC_BASE_URL',
  'GHL_CLIENT_ID',
  'APPS_SCRIPT_URL',
];

let snapshot;
let smsCalls;
let ghlCalls;

function request(target, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const server = http.createServer(target);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          connection: 'close',
          ...(payload ? {
            'content-type': 'application/json',
            'content-length': payload.length,
          } : {}),
          ...headers,
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; }
          server.close(() => resolve({ status: res.statusCode, headers: res.headers, text, json }));
        });
      });
      req.setTimeout(5000, () => req.destroy(new Error('timeout')));
      req.on('error', (error) => server.close(() => reject(error)));
      if (payload) req.write(payload);
      req.end();
    });
  });
}

function sign(raw, secret = SECRET, timestamp = Math.floor(Date.now() / 1000)) {
  const ts = String(timestamp);
  const signature = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  return { ts, signature };
}

function authHeaders(extra = {}) {
  return { 'x-synvia-action-secret': SECRET, ...extra };
}

function jsonResponse(body, ok = true) {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

beforeEach(() => {
  snapshot = {};
  for (const key of MANAGED) snapshot[key] = process.env[key];
  for (const key of MANAGED) delete process.env[key];
  smsCalls = [];
  ghlCalls = [];
  security.resetForTests();
  setSmsSender(async () => {
    smsCalls.push({ unexpected: true });
    throw new Error('unexpected twilio');
  });
  legacy.setSmsSender(async () => {
    smsCalls.push({ unexpected: true });
    throw new Error('unexpected twilio');
  });
  setGhlFetcher(async () => { throw new Error('unexpected ghl'); });
  security.setAuthFetcher(async () => { throw new Error('unexpected auth'); });
  delete global.GHL_ACCESS_TOKEN;
  delete global.GHL_REFRESH_TOKEN;
  delete global.GHL_LOCATION_ID;
  delete global.GHL_TOKEN_EXPIRY;
});

afterEach(() => {
  for (const key of MANAGED) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
  security.resetForTests();
  delete global.GHL_ACCESS_TOKEN;
  delete global.GHL_REFRESH_TOKEN;
  delete global.GHL_LOCATION_ID;
  delete global.GHL_TOKEN_EXPIRY;
});

describe('caller authentication', () => {
  test('rejects unauthenticated side-effect requests', async () => {
    const cases = [
      { method: 'POST', path: '/ghl/action', body: { type: 'send_sms', contact_phone: PHONE, message: 'Hello' } },
      { method: 'POST', path: '/send-sms', body: { to: PHONE, body: 'Hello' } },
      { method: 'POST', path: '/ehr/save', body: { patientId: 'patient_test' } },
      { method: 'GET', path: '/ehr/all' },
      { method: 'DELETE', path: '/ehr/delete/patient_test' },
      { method: 'POST', path: '/sheets-write', body: { type: 'PING' } },
      { method: 'GET', path: '/revenue/summary' },
      { method: 'POST', path: '/revenue/manual', body: { amount: 10 } },
      { method: 'POST', path: '/api/claude', body: { messages: [] } },
      { method: 'GET', path: '/ghl/status' },
    ];
    for (const spec of cases) {
      const response = await request(app, spec);
      assert.equal(response.status, 401, spec.path);
    }
    assert.equal(smsCalls.length, 0);
  });

  test('rejects a bad signature and a secret that is not configured', async () => {
    process.env.ACTION_WEBHOOK_SECRET = SECRET;
    const raw = JSON.stringify({ type: 'test' });
    const bad = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: raw,
      headers: { 'x-synvia-timestamp': String(Math.floor(Date.now() / 1000)), 'x-synvia-signature': 'ab'.repeat(32) },
    });
    assert.equal(bad.status, 401);

    delete process.env.ACTION_WEBHOOK_SECRET;
    const { ts, signature } = sign(raw);
    const missing = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: raw,
      headers: { 'x-synvia-timestamp': ts, 'x-synvia-signature': signature },
    });
    assert.equal(missing.status, 401);

    process.env.ACTION_WEBHOOK_SECRET = 'too-short';
    const weak = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: raw,
      headers: { 'x-synvia-action-secret': 'too-short' },
    });
    assert.equal(weak.status, 401);
    assert.equal(smsCalls.length, 0);
  });

  test('accepts a timing-safe shared secret and an HMAC signature', async () => {
    process.env.ACTION_WEBHOOK_SECRET = SECRET;
    const shared = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'test' },
      headers: authHeaders(),
    });
    assert.equal(shared.status, 200);
    assert.equal(shared.json.success, true);

    const raw = JSON.stringify({ type: 'test' });
    const { ts, signature } = sign(raw);
    const signed = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: raw,
      headers: { 'x-synvia-timestamp': ts, 'x-synvia-signature': signature },
    });
    assert.equal(signed.status, 200);
    assert.equal(signed.json.type, 'test');

    const stale = sign(raw, SECRET, Math.floor(Date.now() / 1000) - 600);
    const expired = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: raw,
      headers: { 'x-synvia-timestamp': stale.ts, 'x-synvia-signature': stale.signature },
    });
    assert.equal(expired.status, 401);
  });

  test('does not accept the secret in the JSON body or query string', async () => {
    process.env.ACTION_WEBHOOK_SECRET = SECRET;
    process.env.EHR_API_KEY = SECRET;
    const bodySecret = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'test', secret: SECRET },
    });
    assert.equal(bodySecret.status, 401);
    const queryKey = await request(app, { path: `/revenue/summary?key=${encodeURIComponent(SECRET)}` });
    assert.equal(queryKey.status, 401);
    const headerKey = await request(app, { path: '/revenue/summary', headers: { 'x-api-key': SECRET } });
    assert.equal(headerKey.status, 200);
    assert.equal(headerKey.json.ok, true);
    const chartKeyOnSms = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'test' },
      headers: { 'x-api-key': SECRET },
    });
    assert.equal(chartKeyOnSms.status, 401);
  });

  test('accepts a verified Workspace session and rejects a bad one', async () => {
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_ANON_KEY = 'publishable-test-key-value';
    security.setAuthFetcher(async (url, options) => {
      assert.equal(url, 'https://example.supabase.co/auth/v1/user');
      assert.equal(options.redirect, 'manual');
      if (options.headers.authorization === 'Bearer workspace-session-token') {
        return jsonResponse({ id: 'user_test' });
      }
      return jsonResponse({ message: 'bad' }, false);
    });
    const ok = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'test' },
      headers: { authorization: 'Bearer workspace-session-token' },
    });
    assert.equal(ok.status, 200);
    const bad = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'test' },
      headers: { authorization: 'Bearer not-a-valid-session-token' },
    });
    assert.equal(bad.status, 401);

    delete process.env.SUPABASE_URL;
    const unconfigured = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'test' },
      headers: { authorization: 'Bearer workspace-session-token' },
    });
    assert.equal(unconfigured.status, 401);
  });
});

describe('SMS actions', () => {
  test('authenticated GHL send_sms reaches only the matched contact and does not call Twilio', async () => {
    process.env.ACTION_WEBHOOK_SECRET = SECRET;
    process.env.SMS_RATE_MAX = '5';
    global.GHL_ACCESS_TOKEN = 'test-access-token';
    global.GHL_TOKEN_EXPIRY = Date.now() + 60 * 60 * 1000;
    global.GHL_LOCATION_ID = 'loc_test';
    setGhlFetcher(async (url, options) => {
      ghlCalls.push({ url: String(url), body: options && options.body });
      if (String(url).includes('/conversations/messages')) return jsonResponse({ messageId: 'msg_test' });
      return jsonResponse({ contacts: [{ id: 'contact_test_1', phone: PHONE }] });
    });
    const response = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'send_sms', contact_phone: '5555550100', message: 'Hello from the desk', to: '+19999999999' },
      headers: authHeaders(),
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.success, true);
    const sent = ghlCalls.find((call) => call.url.includes('/conversations/messages'));
    assert.ok(sent);
    assert.deepEqual(JSON.parse(sent.body), { type: 'SMS', contactId: 'contact_test_1', message: 'Hello from the desk' });
    assert.equal(smsCalls.length, 0);
  });

  test('does not text a contact that does not match the requested number', async () => {
    process.env.ACTION_WEBHOOK_SECRET = SECRET;
    global.GHL_ACCESS_TOKEN = 'test-access-token';
    global.GHL_TOKEN_EXPIRY = Date.now() + 60 * 60 * 1000;
    global.GHL_LOCATION_ID = 'loc_test';
    setGhlFetcher(async (url) => {
      ghlCalls.push({ url: String(url) });
      if (String(url).includes('/conversations/messages')) throw new Error('message should not be sent');
      if (String(url).includes('/contacts/contact_test_1')) return jsonResponse({ contact: { id: 'contact_test_1', phone: '+15555550999' } });
      return jsonResponse({ contacts: [{ id: 'contact_test_1', phone: '+15555550999' }] });
    });
    const response = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'send_sms', contact_phone: PHONE, message: 'Hello' },
      headers: authHeaders(),
    });
    assert.equal(response.status, 404);
    assert.equal(ghlCalls.some((call) => call.url.includes('/conversations/messages')), false);
  });

  test('rate limits repeated send_sms for the same recipient', async () => {
    process.env.ACTION_WEBHOOK_SECRET = SECRET;
    process.env.SMS_RATE_MAX = '1';
    global.GHL_ACCESS_TOKEN = 'test-access-token';
    global.GHL_TOKEN_EXPIRY = Date.now() + 60 * 60 * 1000;
    global.GHL_LOCATION_ID = 'loc_test';
    setGhlFetcher(async (url) => {
      if (String(url).includes('/conversations/messages')) return jsonResponse({ messageId: 'msg_test' });
      return jsonResponse({ contacts: [{ id: 'contact_test_1', phone: PHONE }] });
    });
    const first = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'send_sms', contact_phone: PHONE, message: 'Hello' },
      headers: authHeaders(),
    });
    const second = await request(app, {
      method: 'POST',
      path: '/ghl/action',
      body: { type: 'send_sms', contact_phone: PHONE, message: 'Hello again' },
      headers: authHeaders(),
    });
    assert.equal(first.status, 200);
    assert.equal(second.status, 429);
  });

  test('direct Twilio SMS requires auth, blocks arbitrary numbers, and uses the mock sender', async () => {
    const anonymous = await request(app, { method: 'POST', path: '/send-sms', body: { to: PHONE, body: 'Hello' } });
    assert.equal(anonymous.status, 401);

    process.env.ACTION_WEBHOOK_SECRET = SECRET;
    process.env.TWILIO_FROM_NUMBER = '+15555550199';
    const blocked = await request(app, {
      method: 'POST',
      path: '/send-sms',
      body: { to: PHONE, body: 'Hello', from: '+19999999999' },
      headers: authHeaders(),
    });
    assert.equal(blocked.status, 403);
    assert.equal(smsCalls.length, 0);

    process.env.SMS_ALLOWED_NUMBERS = PHONE;
    setSmsSender(async (payload) => {
      smsCalls.push(payload);
      return { sid: 'SM_TEST', status: 'queued' };
    });
    const allowed = await request(app, {
      method: 'POST',
      path: '/send-sms',
      body: { to: PHONE, body: 'Hello', from: '+19999999999' },
      headers: authHeaders(),
    });
    const rejected = await request(app, {
      method: 'POST',
      path: '/send-sms',
      body: { to: '+15555550101', body: 'Hello' },
      headers: authHeaders(),
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.json.sid, 'SM_TEST');
    assert.equal(smsCalls.length, 1);
    assert.equal(smsCalls[0].to, PHONE);
    assert.equal(smsCalls[0].from, '+15555550199');
    assert.equal(smsCalls[0].body, 'Hello');
    assert.equal(rejected.status, 403);
  });
});

describe('CORS and public routes', () => {
  test('reflects only allowlisted browser origins', async () => {
    const evil = await request(app, {
      method: 'OPTIONS',
      path: '/ghl/action',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    assert.equal(evil.status, 204);
    assert.equal(evil.headers['access-control-allow-origin'], undefined);

    const workspace = await request(app, {
      method: 'OPTIONS',
      path: '/revenue/sheet-live',
      headers: { origin: 'https://frabjous-dragon-78f880.netlify.app', 'access-control-request-method': 'POST' },
    });
    assert.equal(workspace.headers['access-control-allow-origin'], 'https://frabjous-dragon-78f880.netlify.app');
    assert.notEqual(workspace.headers['access-control-allow-origin'], '*');

    process.env.CORS_ALLOWED_ORIGINS = 'https://staff.example';
    const replaced = await request(app, {
      method: 'GET',
      path: '/',
      headers: { origin: 'https://frabjous-dragon-78f880.netlify.app' },
    });
    assert.equal(replaced.headers['access-control-allow-origin'], undefined);
    const configured = await request(app, {
      method: 'GET',
      path: '/',
      headers: { origin: 'https://staff.example' },
    });
    assert.equal(configured.headers['access-control-allow-origin'], 'https://staff.example');
  });

  test('keeps the patient intake form and revenue sheet session check in place', async () => {
    const intake = await request(app, { method: 'POST', path: '/intake-submit', body: { firstName: 'Test' } });
    assert.notEqual(intake.status, 401);
    const sheet = await request(app, { method: 'POST', path: '/revenue/sheet-live', body: {} });
    assert.equal(sheet.status, 401);
  });
});

describe('GHL connect', () => {
  test('requires the setup secret and a one-time state on the callback', async () => {
    const open = await request(app, { path: '/ghl/auth' });
    assert.equal(open.status, 401);
    process.env.ACTION_WEBHOOK_SECRET = SECRET;
    process.env.GHL_CLIENT_ID = 'client-test';
    const started = await request(app, { path: `/ghl/auth?setup_token=${encodeURIComponent(SECRET)}` });
    assert.equal(started.status, 302);
    assert.equal(started.headers.location.includes('setup_token'), false);
    const state = new URL(started.headers.location).searchParams.get('state');
    const setCookie = [].concat(started.headers['set-cookie'])[0];
    const cookie = setCookie.split(';')[0];
    const missing = await request(app, { path: '/ghl/callback?code=not-used' });
    assert.equal(missing.status, 403);

    const originalFetch = global.fetch;
    let tokenCalls = 0;
    global.fetch = async (url) => {
      tokenCalls += 1;
      assert.equal(url, 'https://services.leadconnectorhq.com/oauth/token');
      return jsonResponse({ access_token: 'test-access-token', refresh_token: 'test-refresh', locationId: 'loc_test', expires_in: 3600 });
    };
    try {
      const callback = await request(app, { path: `/ghl/callback?code=test-code&state=${state}`, headers: { cookie } });
      assert.equal(callback.status, 200);
      assert.equal(tokenCalls, 1);
      const replay = await request(app, { path: `/ghl/callback?code=test-code&state=${state}`, headers: { cookie } });
      assert.equal(replay.status, 403);
      assert.equal(tokenCalls, 1);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('legacy SMS server', () => {
  test('rejects unauthenticated SMS and accepts a signed Twilio webhook', async () => {
    const twilio = require('twilio');
    const anonymous = await request(legacy.app, { method: 'POST', path: '/send-sms', body: { to: PHONE, body: 'Hello' } });
    assert.equal(anonymous.status, 401);
    const notify = await request(legacy.app, { method: 'POST', path: '/notify', body: { phone: PHONE, name: 'Test Person' } });
    assert.equal(notify.status, 401);
    assert.equal(smsCalls.length, 0);

    const unsigned = await request(legacy.app, {
      method: 'POST',
      path: '/inbound-sms',
      body: 'From=%2B15555550100&Body=YES',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(unsigned.status, 403);

    process.env.TWILIO_AUTH_TOKEN = 'unit-test-twilio-token';
    process.env.PUBLIC_BASE_URL = 'https://example.test';
    const params = { From: PHONE, Body: 'YES' };
    const signature = twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, 'https://example.test/inbound-sms', params);
    const signed = await request(legacy.app, {
      method: 'POST',
      path: '/inbound-sms',
      body: 'From=%2B15555550100&Body=YES',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature },
    });
    assert.equal(signed.status, 200);
    assert.equal(signed.text, '<Response></Response>');
  });
});
