const ALERT_TO = 'info@synviajointandspine.com';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function buildAlert({ name, url }) {
  const safeName = escapeHtml(name);
  const safeUrl = escapeHtml(url);
  const text = [
    `${name} requested a free consultation.`,
    '',
    'Open the staff link for the request details:',
    url,
  ].join('\n');
  const html = `<div style="font-family:Georgia,serif;color:#173658;max-width:520px">
    <p style="margin:0 0 12px;font-size:18px">${safeName} requested a free consultation.</p>
    <p style="margin:0"><a href="${safeUrl}" style="color:#173658">Open the request</a></p>
  </div>`;
  return {
    to: ALERT_TO,
    subject: `Consultation request — ${name}`,
    text,
    html,
  };
}

function missing(message) {
  const err = new Error(message);
  err.code = 'missing_config';
  return err;
}

async function sendConsultationAlert({ alert, env, mailer }) {
  if (!env.SENDGRID_API_KEY || !env.FROM_EMAIL) {
    throw missing('SENDGRID_API_KEY or FROM_EMAIL is not set. The consultation alert was not emailed.');
  }
  mailer.setApiKey(env.SENDGRID_API_KEY);
  const [response] = await mailer.send({
    to: alert.to,
    from: env.FROM_EMAIL,
    subject: alert.subject,
    text: alert.text,
    html: alert.html,
  });
  return {
    provider: 'sendgrid',
    to: alert.to,
    messageId: response?.headers?.['x-message-id'] || null,
    statusCode: response?.statusCode || null,
  };
}

async function sendSandyNotification({ alert, submissionId, env, fetcher }) {
  const url = env.SANDY_INBOX_WEBHOOK_URL;
  if (!url) {
    throw missing('SANDY_INBOX_WEBHOOK_URL is not set. No Sandy inbox endpoint or credential exists in this backend. https://sandy-synvia.dr-james-bertakis.chatgpt.site/workspace returns 401 and exposes no ingest API.');
  }
  const body = {
    source: 'reactivation-consult-lp',
    submissionId,
    name: alert.subject.replace(/^Consultation request — /, ''),
    staffUrl: (alert.text.match(/https?:\/\/\S+/) || [])[0] || '',
  };
  const headers = { 'Content-Type': 'application/json' };
  if (env.SANDY_INBOX_WEBHOOK_SECRET) headers['X-Sandy-Secret'] = env.SANDY_INBOX_WEBHOOK_SECRET;
  const response = await fetcher(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) {
    const err = new Error(`Sandy inbox rejected the notification (${response.status}): ${text.slice(0, 180)}`);
    err.code = 'sandy_http';
    throw err;
  }
  let payload = {};
  try { payload = JSON.parse(text); } catch { payload = { raw: text.slice(0, 180) }; }
  return { provider: 'sandy', statusCode: response.status, id: payload.id || payload.notificationId || null };
}

module.exports = { ALERT_TO, buildAlert, sendConsultationAlert, sendSandyNotification };
