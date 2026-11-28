const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

const DEFAULT_ORIGINS = Object.freeze([
  'https://frabjous-dragon-78f880.netlify.app',
  'https://synviajointandspine.netlify.app',
  'https://synviaintakeform.netlify.app',
]);

const ALLOWED_HEADERS = [
  'Content-Type',
  'Authorization',
  'X-Synvia-Action-Secret',
  'X-Synvia-Timestamp',
  'X-Synvia-Signature',
  'X-Api-Key',
  'X-Shared-Secret',
].join(',');

const buckets = new Map();
const oauthStates = new Map();
let authFetcher = (...args) => fetch(...args);

const MIN_SECRET_LENGTH = 16;
const SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

function resetForTests() {
  buckets.clear();
  oauthStates.clear();
  authFetcher = (...args) => fetch(...args);
}

function setAuthFetcher(fn) {
  authFetcher = typeof fn === 'function' ? fn : (...args) => fetch(...args);
}

function allowedOrigins(env = process.env) {
  if (typeof env.CORS_ALLOWED_ORIGINS !== 'string' || env.CORS_ALLOWED_ORIGINS.trim() === '') {
    return DEFAULT_ORIGINS.slice();
  }
  return env.CORS_ALLOWED_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
}

function installCors(app) {
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && allowedOrigins(process.env).includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}

function safeEqual(provided, expected) {
  const left = createHash('sha256').update(String(provided), 'utf8').digest();
  const right = createHash('sha256').update(String(expected), 'utf8').digest();
  return timingSafeEqual(left, right);
}

function matchesSecret(provided, expected) {
  return typeof provided === 'string' && provided.length > 0
    && typeof expected === 'string' && expected.length >= MIN_SECRET_LENGTH
    && safeEqual(provided, expected);
}

function verifySharedSecret(req, env = process.env, options = {}) {
  if (matchesSecret(req.get('x-synvia-action-secret') || '', env.ACTION_WEBHOOK_SECRET)) return true;
  if (matchesSecret(req.get('x-shared-secret') || '', env.SHARED_SECRET)) return true;
  if (options.allowLegacyApiKey && matchesSecret(req.get('x-api-key') || '', env.EHR_API_KEY)) return true;
  return false;
}

function verifyActionSignature(req, env = process.env, nowMs = Date.now()) {
  const secret = env.ACTION_WEBHOOK_SECRET;
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) return false;
  const timestamp = req.get('x-synvia-timestamp') || '';
  const signature = (req.get('x-synvia-signature') || '').trim().toLowerCase();
  if (!/^\d{10,13}$/.test(timestamp) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const stampMs = timestamp.length >= 13 ? Number(timestamp) : Number(timestamp) * 1000;
  if (!Number.isFinite(stampMs) || Math.abs(nowMs - stampMs) > SIGNATURE_WINDOW_MS) return false;
  const raw = typeof req.rawBody === 'string' ? req.rawBody : '';
  const expected = createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
  return safeEqual(signature, expected);
}

function supabaseAuthTarget(env) {
  const base = String(env.SUPABASE_URL || '').trim().replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '').trim();
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(base) || key.length < 20) return null;
  return { url: `${base}/auth/v1/user`, key };
}

async function verifySupabaseBearer(req, env = process.env, fetcher = authFetcher) {
  const authorization = req.get('authorization') || '';
  if (!/^Bearer [A-Za-z0-9\-._~+/=]{20,4000}$/.test(authorization)) return false;
  const target = supabaseAuthTarget(env);
  if (!target) return false;
  const response = await fetcher(target.url, {
    headers: { authorization, apikey: target.key },
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  });
  if (!response || !response.ok) return false;
  const user = await response.json();
  if (!user || typeof user.id !== 'string' || !user.id) return false;
  req.authUserId = user.id;
  return true;
}

async function authorizeCaller(req, env = process.env, options = {}) {
  if (verifyActionSignature(req, env) || verifySharedSecret(req, env, options)) return true;
  return verifySupabaseBearer(req, env);
}

function requireCallerAuth(options = {}) {
  return function requireCallerAuthMiddleware(req, res, next) {
    authorizeCaller(req, process.env, options).then((ok) => {
      if (ok) return next();
      res.status(401).json({ success: false, error: 'Unauthorized' });
    }).catch(() => {
      res.status(401).json({ success: false, error: 'Unauthorized' });
    });
  };
}

function consume(key, max, windowMs, now = Date.now()) {
  const recent = (buckets.get(key) || []).filter((stamp) => now - stamp < windowMs);
  if (recent.length >= max) {
    buckets.set(key, recent);
    return false;
  }
  recent.push(now);
  buckets.set(key, recent);
  return true;
}

function smsRateConfig(env = process.env) {
  const max = Number(env.SMS_RATE_MAX || 5);
  const windowMs = Number(env.SMS_RATE_WINDOW_MS || 10 * 60 * 1000);
  return {
    max: Number.isFinite(max) && max > 0 ? max : 5,
    windowMs: Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 10 * 60 * 1000,
  };
}

function takeSmsSlot(req, recipientKey, env = process.env) {
  const { max, windowMs } = smsRateConfig(env);
  const ip = req.ip || 'unknown';
  if (!consume(`sms-ip:${ip}`, max * 4, windowMs)) return false;
  return consume(`sms-to:${recipientKey}`, max, windowMs);
}

function rateLimit({ name, max, windowMs }) {
  return function limit(req, res, next) {
    const ip = req.ip || 'unknown';
    if (consume(`${name}:${ip}`, max, windowMs)) return next();
    res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
    return res.status(429).json({ success: false, error: 'Too many requests' });
  };
}

function normalizeUsE164(value) {
  if (typeof value !== 'string') return null;
  const digits = value.trim().replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function validateGhlSendSms(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Invalid request' };
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message || message.length > 640) return { ok: false, error: 'Message must be 1-640 characters' };
  const phone = body.contact_phone == null || body.contact_phone === '' ? null : normalizeUsE164(body.contact_phone);
  const email = body.contact_email == null || body.contact_email === '' ? null : normalizeEmail(body.contact_email);
  if (body.contact_phone && !phone) return { ok: false, error: 'contact_phone must be a valid US number' };
  if (body.contact_email && !email) return { ok: false, error: 'contact_email is invalid' };
  if (!phone && !email) return { ok: false, error: 'A contact phone or email is required' };
  return { ok: true, message, phone, email, lookup: phone || email, recipientKey: phone || email };
}

function contactMatchesLookup(contact, lookup) {
  if (!contact || typeof contact !== 'object' || !lookup) return false;
  const phones = [contact.phone, contact.phoneNumber];
  if (Array.isArray(contact.additionalPhones)) {
    for (const item of contact.additionalPhones) phones.push(item && (item.phone || item));
  }
  const emails = [contact.email];
  if (Array.isArray(contact.additionalEmails)) {
    for (const item of contact.additionalEmails) emails.push(item && (item.email || item));
  }
  if (lookup.phone && phones.some((phone) => normalizeUsE164(typeof phone === 'string' ? phone : '') === lookup.phone)) return true;
  if (lookup.email && emails.some((email) => normalizeEmail(typeof email === 'string' ? email : '') === lookup.email)) return true;
  return false;
}

function validateDirectSms(body, env = process.env) {
  const to = typeof body?.to === 'string' && /^\+[1-9]\d{7,14}$/.test(body.to.trim()) ? body.to.trim() : null;
  const text = typeof body?.body === 'string' ? body.body.trim() : '';
  if (!to) return { ok: false, status: 400, error: 'to must be an E.164 phone number' };
  if (!text || text.length > 640) return { ok: false, status: 400, error: 'body must be 1-640 characters' };
  const allow = String(env.SMS_ALLOWED_NUMBERS || '').split(',').map((item) => item.trim()).filter(Boolean);
  if (allow.length) {
    if (!allow.includes(to)) return { ok: false, status: 403, error: 'Recipient is not allowed' };
  } else if (String(env.SMS_ALLOW_ARBITRARY_RECIPIENTS || '').toLowerCase() !== 'true') {
    return { ok: false, status: 403, error: 'Direct SMS to arbitrary numbers is disabled' };
  }
  const from = env.TWILIO_FROM_NUMBER || env.TWILIO_PHONE || '';
  if (!from) return { ok: false, status: 500, error: 'SMS sender is not configured' };
  return { ok: true, to, body: text, from };
}

function setupTokenMatches(req, env = process.env) {
  const provided = typeof req.query?.setup_token === 'string' ? req.query.setup_token : '';
  const secret = env.ACTION_WEBHOOK_SECRET;
  if (!provided || typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) return false;
  return safeEqual(provided, secret);
}

function issueOauthState() {
  const state = randomBytes(24).toString('hex');
  oauthStates.set(state, Date.now() + 10 * 60 * 1000);
  return state;
}

function consumeOauthState(state, cookieState) {
  if (!state || !cookieState || state !== cookieState || !/^[a-f0-9]{48}$/.test(state)) return false;
  const expires = oauthStates.get(state);
  oauthStates.delete(state);
  return typeof expires === 'number' && expires > Date.now();
}

function readCookie(req, name) {
  const header = req.get('cookie') || '';
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    if (key !== name) continue;
    try { return decodeURIComponent(part.slice(separator + 1).trim()); }
    catch { return ''; }
  }
  return '';
}

function setOauthStateCookie(res, state) {
  res.append('Set-Cookie', `ghl_oauth_state=${encodeURIComponent(state)}; HttpOnly; Secure; SameSite=Lax; Path=/ghl; Max-Age=600`);
}

module.exports = {
  DEFAULT_ORIGINS,
  MIN_SECRET_LENGTH,
  allowedOrigins,
  authorizeCaller,
  contactMatchesLookup,
  consumeOauthState,
  installCors,
  issueOauthState,
  rateLimit,
  readCookie,
  requireCallerAuth,
  resetForTests,
  safeEqual,
  setAuthFetcher,
  setOauthStateCookie,
  setupTokenMatches,
  takeSmsSlot,
  validateDirectSms,
  validateGhlSendSms,
  verifyActionSignature,
  verifySharedSecret,
};
