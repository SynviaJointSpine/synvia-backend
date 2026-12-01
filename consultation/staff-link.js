const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function secretFrom(env, dataDir) {
  if (env.STAFF_LINK_SECRET) return env.STAFF_LINK_SECRET;
  if (env.SHARED_SECRET) return env.SHARED_SECRET;
  if (env.GMAIL_INTAKE_WEBHOOK_SECRET) return env.GMAIL_INTAKE_WEBHOOK_SECRET;
  const file = path.join(dataDir, '.staff-link-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const created = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, created, { mode: 0o600 });
  return created;
}

function signStaffLink(id, secret, exp = Date.now() + 30 * 24 * 60 * 60 * 1000) {
  const body = Buffer.from(JSON.stringify({ id, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyStaffLink(token, secret) {
  if (!token || !secret || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString()); }
  catch { return null; }
  if (!payload.id || !payload.exp || Date.now() > payload.exp) return null;
  return payload;
}

module.exports = { secretFrom, signStaffLink, verifyStaffLink };
