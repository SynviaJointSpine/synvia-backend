'use strict';

const crypto = require('node:crypto');
const cors = require('cors');

// Publishable Supabase values already shipped in the clinic front ends.
// They identify the project; they are not a server secret. A signed-in
// user's access token is what proves the caller.
const DEFAULT_SUPABASE_URL = 'https://tuxqiqqwqahnrpflpfug.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_InpeStVGNbeYfmHQnoJD4A_CT_kIbTH';

// Browser origins that may call this API. ALLOWED_ORIGINS replaces this list.
const DEFAULT_ORIGINS = Object.freeze([
  'https://frabjous-dragon-78f880.netlify.app',
  'https://synvia-control-center.netlify.app',
  'https://synvia-lean-forward.netlify.app',
  'https://synvia-candidacy-preview.netlify.app',
  'https://fantastic-mandazi-25007c.netlify.app',
  'https://synviaintakeform.netlify.app',
  'https://www.synviajointandspine.com',
  'https://synviajointandspine.com',
  // Live SYNVIA OS copy that already POSTs /revenue/sheet-live from the browser.
  'https://lively-conkies-188f3e.netlify.app',
]);

const LOCAL_DEV_ORIGINS = Object.freeze([
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:8888',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:8888',
]);

const AUTH_CACHE_TTL_MS = 60 * 1000;
const authCache = new Map();

function clearAuthCache() {
  authCache.clear();
}

function isProduction(env = process.env) {
  return String(env.NODE_ENV || '').toLowerCase() === 'production';
}

function isAuthEnforced(env = process.env) {
  const raw = String(env.AUTH_ENFORCE == null ? '' : env.AUTH_ENFORCE).trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on' || raw === 'enforce';
}

function normalizeOrigin(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { return ''; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password || url.search || url.hash) return '';
  if (url.pathname && url.pathname !== '/') return '';
  return `${url.protocol}//${url.host}`.toLowerCase();
}

function parseAllowedOrigins(env = process.env) {
  const set = new Set();
  const configured = String(env.ALLOWED_ORIGINS || '').trim();
  if (configured) {
    for (const part of configured.split(',')) {
      const origin = normalizeOrigin(part);
      if (origin) set.add(origin);
    }
    return set;
  }
  for (const origin of DEFAULT_ORIGINS) set.add(origin);
  if (!isProduction(env)) {
    for (const origin of LOCAL_DEV_ORIGINS) set.add(origin);
  }
  return set;
}

function originGuard(env = process.env) {
  return function synviaOriginGuard(req, res, next) {
    const origin = req.get('origin');
    if (!origin) return next();
    if (origin === 'null') {
      if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
      res.set('Vary', 'Origin');
      return res.status(403).json({ error: 'Origin not allowed' });
    }
    const normalized = normalizeOrigin(origin);
    if (normalized && parseAllowedOrigins(env).has(normalized)) return next();
    console.warn(`[cors] rejected origin method=${req.method} route=${routePattern(req)}`);
    res.set('Vary', 'Origin');
    return res.status(403).json({ error: 'Origin not allowed' });
  };
}

function createCors(env = process.env) {
  return cors({
    origin(origin, callback) {
      if (!origin || origin === 'null') return callback(null, true);
      const normalized = normalizeOrigin(origin);
      if (normalized && parseAllowedOrigins(env).has(normalized)) return callback(null, true);
      return callback(null, false);
    },
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Accept', 'x-api-key', 'x-shared-secret'],
    maxAge: 600,
    optionsSuccessStatus: 204,
  });
}

function positiveInt(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}

function createRateLimiter(env, options) {
  const max = positiveInt(env[options.maxEnv], options.max);
  const windowMs = positiveInt(env[options.windowEnv], options.windowMs);
  const buckets = new Map();
  return function synviaRateLimit(req, res, next) {
    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      bucket = { start: now, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (buckets.size > 5000) {
      for (const [id, entry] of buckets) {
        if (now - entry.start >= windowMs) buckets.delete(id);
      }
    }
    if (bucket.count > max) {
      const retry = Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000));
      res.set('Retry-After', String(retry));
      console.warn(`[rate-limit] name=${options.name} method=${req.method} route=${routePattern(req)}`);
      return res.status(429).json({ error: 'Too many requests' });
    }
    return next();
  };
}

function supabaseConfig(env = process.env) {
  const url = env.SUPABASE_URL === undefined ? DEFAULT_SUPABASE_URL : String(env.SUPABASE_URL || '').trim();
  const key = env.SUPABASE_ANON_KEY === undefined
    ? DEFAULT_SUPABASE_ANON_KEY
    : String(env.SUPABASE_ANON_KEY || '').trim();
  if (!url || !key) return null;
  return { url: url.replace(/\/+$/, ''), key };
}

function configuredSecretNames(env = process.env) {
  return ['STAFF_API_KEY', 'EHR_API_KEY', 'SHARED_SECRET'].filter((name) => String(env[name] || '').trim());
}

function configuredSecrets(env = process.env) {
  return configuredSecretNames(env).map((name) => String(env[name]).trim());
}

function authIsConfigured(env = process.env) {
  return !!(supabaseConfig(env) || configuredSecrets(env).length);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) {
    crypto.timingSafeEqual(left, left);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function secretMatches(candidate, secrets) {
  let matched = false;
  for (const secret of secrets) {
    if (safeEqual(candidate, secret)) matched = true;
  }
  return matched;
}

function staffEmailAllowed(email, env = process.env) {
  const raw = String(env.STAFF_EMAILS || '').trim();
  if (!raw) return true;
  const allowed = raw.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) return true;
  return allowed.includes(String(email || '').trim().toLowerCase());
}

function bearerToken(req) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match) return '';
  const token = match[1];
  if (token.length < 20 || token.length > 8192) return '';
  return token;
}

function presentedSecrets(req) {
  const values = [];
  let placement = 'header';
  const headerKey = req.get('x-api-key');
  const headerShared = req.get('x-shared-secret');
  if (headerKey) values.push(String(headerKey));
  if (headerShared) values.push(String(headerShared));
  if (req.query && req.query.key) {
    values.push(String(req.query.key));
    placement = 'query_or_body';
  }
  if (req.body && typeof req.body === 'object') {
    if (req.body.apiKey) {
      values.push(String(req.body.apiKey));
      placement = 'query_or_body';
    }
    if (req.body.secret) {
      values.push(String(req.body.secret));
      placement = 'query_or_body';
    }
  }
  return {
    values: values.map((value) => value.trim()).filter((value) => value && value.length <= 8192),
    placement,
  };
}

function routePattern(req) {
  if (req.route && req.route.path) return req.route.path;
  return String(req.path || '/')
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{13,}/gi, '/:id')
    .replace(/\/\d{3,}/g, '/:id');
}

function logAuth(req, reason, enforce, extra) {
  const origin = req.get('origin') || '-';
  const placement = extra && extra.placement === 'query_or_body' ? ' query_or_body=1' : '';
  console.warn(`[auth] result=${reason} enforce=${enforce ? 'true' : 'false'} method=${req.method} route=${routePattern(req)} origin=${origin}${placement}`);
}

async function verifySupabaseAccessToken(token, env = process.env, fetcher = fetch) {
  const cfg = supabaseConfig(env);
  if (!cfg) {
    const err = new Error('Supabase auth is not configured');
    err.code = 'UNCONFIGURED';
    throw err;
  }
  if (!token) return null;
  const cacheKey = crypto.createHash('sha256').update(`${cfg.url}\n${token}`).digest('hex');
  const cached = authCache.get(cacheKey);
  if (cached && cached.exp > Date.now()) return cached.user;
  let response;
  try {
    response = await fetcher(`${cfg.url}/auth/v1/user`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, apikey: cfg.key },
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    const wrapped = new Error('Supabase auth is unavailable');
    wrapped.code = 'UNAVAILABLE';
    throw wrapped;
  }
  if (!response || !response.ok) return null;
  let body;
  try { body = await response.json(); } catch { return null; }
  if (!body || !body.id) return null;
  const user = { id: String(body.id), email: body.email ? String(body.email).toLowerCase() : '' };
  authCache.set(cacheKey, { exp: Date.now() + AUTH_CACHE_TTL_MS, user });
  return user;
}

async function authenticate(req, env = process.env, fetcher = fetch) {
  const secrets = configuredSecrets(env);
  const presented = presentedSecrets(req);
  const token = bearerToken(req);
  if (presented.placement === 'query_or_body' && presented.values.length) {
    logAuth(req, 'credential_placement', isAuthEnforced(env), presented);
  }
  if (presented.values.some((value) => secretMatches(value, secrets))) {
    return { ok: true, placement: presented.placement };
  }
  if (token && secretMatches(token, secrets)) {
    return { ok: true, placement: 'header' };
  }

  let user = null;
  let verifierFailed = null;
  if (token && !secretMatches(token, secrets)) {
    try {
      user = await verifySupabaseAccessToken(token, env, fetcher);
    } catch (err) {
      verifierFailed = err && err.code ? err.code : 'UNAVAILABLE';
    }
  }

  if (user) {
    if (!staffEmailAllowed(user.email, env)) {
      return { ok: false, status: 403, error: 'Forbidden', reason: 'email_not_allowed', placement: presented.placement };
    }
    return { ok: true, user, placement: 'header' };
  }
  if (!authIsConfigured(env)) {
    return { ok: false, status: 503, error: 'Authentication is not configured', reason: 'not_configured', placement: presented.placement };
  }
  if (verifierFailed === 'UNAVAILABLE') {
    return { ok: false, status: 503, error: 'Authentication is unavailable', reason: 'verifier_unavailable', placement: presented.placement };
  }
  if (presented.values.length || (token && verifierFailed === 'UNCONFIGURED')) {
    return { ok: false, status: 401, error: 'Unauthorized', reason: 'bad_api_key', placement: presented.placement };
  }
  if (token) {
    return { ok: false, status: 401, error: 'Unauthorized', reason: 'invalid_token', placement: presented.placement };
  }
  return { ok: false, status: 401, error: 'Unauthorized', reason: 'missing', placement: presented.placement };
}

function requireStaff(options = {}) {
  const env = options.env || process.env;
  const fetcher = options.fetcher || fetch;
  const legacyEnforceEnv = options.legacyEnforceEnv || [];
  return async function synviaStaffAuth(req, res, next) {
    const legacy = legacyEnforceEnv.some((name) => String(env[name] || '').trim());
    const enforce = isAuthEnforced(env);
    try {
      const decision = await authenticate(req, env, fetcher);
      if (decision.ok) return next();
      logAuth(req, decision.reason, enforce, decision);
      if (decision.reason === 'email_not_allowed' || enforce || legacy) {
        return res.status(decision.status).json({ error: decision.error });
      }
      return next();
    } catch (err) {
      console.warn(`[auth] result=error enforce=${enforce ? 'true' : 'false'} route=${routePattern(req)}`);
      if (enforce || legacy) return res.status(503).json({ error: 'Authentication is unavailable' });
      return next();
    }
  };
}

function startupSummary(env = process.env) {
  const mode = isAuthEnforced(env) ? 'enforce' : 'log';
  const secrets = configuredSecretNames(env);
  const supabase = supabaseConfig(env) ? (env.SUPABASE_URL === undefined ? 'default' : 'env') : 'off';
  const warning = !isAuthEnforced(env)
    ? ' WARNING: protected routes log unauthenticated calls and still allow them. Set AUTH_ENFORCE=true after callers send a Supabase access token or server API key.'
    : '';
  return `[auth] mode=${mode} production=${isProduction(env)} origins=${parseAllowedOrigins(env).size} supabase=${supabase} secrets=${secrets.join('+') || 'none'}${warning}`;
}

function createStateStore() {
  const states = new Map();
  return {
    issue() {
      const now = Date.now();
      for (const [key, exp] of states) {
        if (exp <= now) states.delete(key);
      }
      if (states.size > 500) states.delete(states.keys().next().value);
      const state = crypto.randomBytes(24).toString('hex');
      states.set(state, now + 10 * 60 * 1000);
      return state;
    },
    consume(state) {
      if (!state || typeof state !== 'string' || state.length > 128) return false;
      const exp = states.get(state);
      states.delete(state);
      return typeof exp === 'number' && exp > Date.now();
    },
  };
}

function twilioSignature(authToken, url, params) {
  const data = Object.keys(params || {}).sort().reduce((acc, key) => {
    const value = params[key];
    return acc + key + (value == null ? '' : String(value));
  }, url);
  return crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

function webhookRequestUrl(req, env = process.env) {
  const configured = String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured + req.originalUrl;
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  return `${proto}://${host}${req.originalUrl}`;
}

function twilioSignatureValid(authToken, signature, url, params) {
  if (!authToken || !signature) return false;
  const expected = twilioSignature(authToken, url, params || {});
  return safeEqual(signature, expected);
}

function requireTwilioSignature(options = {}) {
  const env = options.env || process.env;
  return function synviaTwilioSignature(req, res, next) {
    const token = String(env.TWILIO_AUTH_TOKEN || '').trim();
    const enforce = isAuthEnforced(env);
    const signature = req.get('x-twilio-signature') || '';
    if (!token) {
      logAuth(req, 'twilio_secret_missing', enforce);
      if (enforce) return res.status(503).type('text/plain').send('Webhook verification is not configured');
      return next();
    }
    const valid = twilioSignatureValid(token, signature, webhookRequestUrl(req, env), req.body || {});
    if (!valid) {
      logAuth(req, 'twilio_signature_invalid', enforce);
      if (enforce) return res.status(403).type('text/plain').send('Invalid Twilio signature');
      return next();
    }
    return next();
  };
}

module.exports = {
  DEFAULT_ORIGINS,
  DEFAULT_SUPABASE_URL,
  DEFAULT_SUPABASE_ANON_KEY,
  authenticate,
  authIsConfigured,
  clearAuthCache,
  configuredSecretNames,
  createCors,
  createRateLimiter,
  createStateStore,
  isAuthEnforced,
  isProduction,
  normalizeOrigin,
  originGuard,
  parseAllowedOrigins,
  requireStaff,
  requireTwilioSignature,
  safeEqual,
  staffEmailAllowed,
  startupSummary,
  supabaseConfig,
  twilioSignature,
  twilioSignatureValid,
  verifySupabaseAccessToken,
  webhookRequestUrl,
};
