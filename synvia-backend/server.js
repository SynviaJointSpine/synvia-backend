const express = require('express');
const twilio = require('twilio');
const security = require('../security');

const app = express();
security.installCors(app);
app.use(express.json({
  limit: '1mb',
  verify(req, _res, buf) { req.rawBody = buf.toString('utf8'); },
}));
app.use(express.urlencoded({ extended: false }));

const PORT = process.env.PORT || 3000;
const requireCallerAuth = security.requireCallerAuth();

let smsSender = null;
function setSmsSender(fn) { smsSender = typeof fn === 'function' ? fn : null; }

async function sendTwilioSms(payload) {
  if (smsSender) return smsSender(payload);
  const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  return client.messages.create(payload);
}

// Health check
app.get('/', (req, res) => {
  res.json({ status: 'SYNVIA SMS Backend running', time: new Date().toISOString() });
});

// Send SMS to a lead
app.post('/send-sms', requireCallerAuth, async (req, res) => {
  const parsed = security.validateDirectSms(req.body, process.env);
  if (!parsed.ok) return res.status(parsed.status).json({ success: false, error: parsed.error });
  if (!security.takeSmsSlot(req, parsed.to)) {
    return res.status(429).json({ success: false, error: 'Too many messages. Try again later.' });
  }
  try {
    const msg = await sendTwilioSms({ from: parsed.from, to: parsed.to, body: parsed.body });
    res.json({ sid: msg.sid, status: msg.status });
  } catch (e) {
    res.status(500).json({ error: 'SMS was not sent' });
  }
});

// HOT lead alert — SMS + email
app.post('/notify', requireCallerAuth, async (req, res) => {
  const lead = req.body || {};
  const results = {};

  // SMS to lead
  if (lead.phone) {
    const cleaned = String(lead.phone).replace(/\D/g, '');
    const toNumber = cleaned.startsWith('1') ? '+' + cleaned : '+1' + cleaned;
    const painLabels = { knee:'knee', hip:'hip', shoulder:'shoulder', spine:'back/spine', multiple:'joint' };
    const first = typeof lead.name === 'string' && lead.name.trim() ? lead.name.trim().split(' ')[0] : 'there';
    const smsBody = `Hi ${first}, this is SYNVIA Joint & Spine in North Dallas. We received your request about your ${painLabels[lead.pain] || 'joint'} pain and want to get you scheduled right away. Do you have 10 minutes today to speak with our coordinator? Reply YES and we'll call you now. Reply STOP to opt out.`;
    const parsed = security.validateDirectSms({ to: toNumber, body: smsBody }, process.env);
    if (!parsed.ok) return res.status(parsed.status).json({ success: false, error: parsed.error });
    if (!security.takeSmsSlot(req, parsed.to)) {
      return res.status(429).json({ success: false, error: 'Too many messages. Try again later.' });
    }
    try {
      const msg = await sendTwilioSms({ from: parsed.from, to: parsed.to, body: parsed.body });
      results.sms = msg.sid;
    } catch (e) {
      results.sms_error = 'SMS was not sent';
    }
  }

  // Email via SendGrid
  if (process.env.SENDGRID_API_KEY) {
    const bucketColor = lead.bucket === 'HOT' ? '#E05252' : '#E09A30';
    try {
      const sgRes = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.SENDGRID_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: process.env.ALERT_EMAIL }] }],
          from: { email: process.env.FROM_EMAIL, name: 'SYNVIA CRM' },
          subject: `🔥 ${lead.bucket} Lead: ${lead.name} (Score ${lead.score}) — SYNVIA`,
          content: [{
            type: 'text/html',
            value: `<div style="font-family:Arial,sans-serif;max-width:560px">
              <div style="background:#0B1829;padding:20px"><h1 style="color:#C9A84C;margin:0">SYNVIA Joint & Spine</h1></div>
              <div style="padding:24px">
                <div style="background:${bucketColor}22;border:1px solid ${bucketColor};border-radius:8px;padding:12px 16px;margin-bottom:16px">
                  <strong style="color:${bucketColor};font-size:16px">🔥 ${lead.bucket} LEAD — Score: ${lead.score}/100</strong>
                </div>
                <table style="width:100%;font-size:14px;border-collapse:collapse">
                  <tr><td style="padding:7px 0;color:#666;border-bottom:1px solid #eee;width:35%">Name</td><td style="padding:7px 0;border-bottom:1px solid #eee;font-weight:600">${lead.name}</td></tr>
                  <tr><td style="padding:7px 0;color:#666;border-bottom:1px solid #eee">Phone</td><td style="padding:7px 0;border-bottom:1px solid #eee;font-weight:600">${lead.phone}</td></tr>
                  <tr><td style="padding:7px 0;color:#666;border-bottom:1px solid #eee">Pain area</td><td style="padding:7px 0;border-bottom:1px solid #eee">${lead.pain}</td></tr>
                  <tr><td style="padding:7px 0;color:#666;border-bottom:1px solid #eee">Timeline</td><td style="padding:7px 0;border-bottom:1px solid #eee">${lead.timeline}</td></tr>
                  <tr><td style="padding:7px 0;color:#666;border-bottom:1px solid #eee">Budget</td><td style="padding:7px 0;border-bottom:1px solid #eee">${lead.budget}</td></tr>
                  <tr><td style="padding:7px 0;color:#666;border-bottom:1px solid #eee">Source</td><td style="padding:7px 0;border-bottom:1px solid #eee">${lead.source}</td></tr>
                  ${lead.notes ? `<tr><td style="padding:7px 0;color:#666" valign="top">Notes</td><td style="padding:7px 0">${lead.notes}</td></tr>` : ''}
                </table>
                <p style="margin-top:20px;font-size:12px;color:#999">Call within 5 minutes for best close rate. — SYNVIA CRM</p>
              </div>
            </div>`
          }],
        }),
      });
      results.email = sgRes.ok ? 'sent' : `error ${sgRes.status}`;
    } catch (e) {
      results.email_error = e.message;
    }
  }

  res.json({ success: true, results });
});

// Receive inbound SMS from Twilio webhook
app.post('/inbound-sms', (req, res) => {
  const token = process.env.TWILIO_AUTH_TOKEN;
  const signature = req.get('x-twilio-signature') || '';
  const base = String(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  const url = base ? base + req.originalUrl : `${req.protocol}://${req.get('host')}${req.originalUrl}`;
  let valid = false;
  if (typeof token === 'string' && token.length >= 16 && signature) {
    try { valid = twilio.validateRequest(token, signature, url, req.body || {}); }
    catch { valid = false; }
  }
  if (!valid) return res.status(403).type('text/plain').send('Unauthorized');
  console.log('Inbound SMS received');
  res.set('Content-Type', 'text/xml');
  res.send('<Response></Response>');
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`SYNVIA backend running on port ${PORT}`));
}

module.exports = { app, setSmsSender };
