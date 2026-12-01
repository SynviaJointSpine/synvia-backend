const { buildAlert, sendConsultationAlert, sendSandyNotification } = require('./notify');
const { createGhlClient, WORKFLOW_BLOCK } = require('./ghl');
const { signStaffLink } = require('./staff-link');

const MAX_ATTEMPTS = 8;

function stamp(delivery, patch) {
  const { attemptsIncrement, ...rest } = patch;
  return {
    ...delivery,
    ...rest,
    attempts: (delivery.attempts || 0) + (attemptsIncrement || 0),
    updatedAt: new Date().toISOString(),
  };
}

function classify(err) {
  if (err && (err.code === 'missing_config' || err.code === 'location_mismatch' || err.code === 'contact_conflict' || err.code === 'WORKFLOW_API_NOT_ENABLED_FOR_LOCATION')) {
    return 'blocked';
  }
  return 'failed';
}

async function attempt(delivery, fn) {
  if (delivery.status === 'sent') return delivery;
  if ((delivery.attempts || 0) >= MAX_ATTEMPTS && delivery.status === 'failed') return delivery;
  try {
    const result = await fn();
    return stamp(delivery, { status: 'sent', error: null, result, attemptsIncrement: 1 });
  } catch (err) {
    const status = classify(err);
    const wait = Math.min(3600000, 60000 * (2 ** (delivery.attempts || 0)));
    return stamp(delivery, {
      status,
      error: err.message,
      errorCode: err.code || null,
      nextAttemptAt: status === 'failed' ? new Date(Date.now() + wait).toISOString() : null,
      attemptsIncrement: 1,
    });
  }
}

function staffUrl(record, baseUrl, secret) {
  const token = signStaffLink(record.id, secret);
  return `${baseUrl}/consultation/requests/${record.id}?t=${encodeURIComponent(token)}`;
}

async function deliverRecord(record, deps) {
  const baseUrl = deps.baseUrl.replace(/\/$/, '');
  const link = staffUrl(record, baseUrl, deps.staffSecret);
  const alert = buildAlert({ name: record.submission.name, url: link });
  record.staffPath = `/consultation/requests/${record.id}`;

  record.deliveries.email = await attempt(record.deliveries.email, () =>
    sendConsultationAlert({ alert, env: deps.env, mailer: deps.mailer })
  );

  record.deliveries.sandy = await attempt(record.deliveries.sandy, () =>
    sendSandyNotification({
      alert,
      submissionId: record.id,
      env: deps.env,
      fetcher: deps.fetcher,
    })
  );

  record.deliveries.ghl = await attempt(record.deliveries.ghl, async () => {
    const client = deps.ghl || createGhlClient({ env: deps.env, fetcher: deps.fetcher });
    const result = await client.route(record.submission, record.deliveries.ghl.result || {});
    result.workflow = WORKFLOW_BLOCK;
    return result;
  });
  if (!record.deliveries.ghl.result) record.deliveries.ghl.workflow = WORKFLOW_BLOCK;
  else record.deliveries.ghl.workflow = WORKFLOW_BLOCK;

  return record;
}

function due(record, now = Date.now()) {
  return ['email', 'sandy', 'ghl'].some((name) => {
    const delivery = record.deliveries[name];
    if (!delivery || delivery.status === 'sent') return false;
    if (delivery.status === 'failed' && delivery.nextAttemptAt && Date.parse(delivery.nextAttemptAt) > now) return false;
    if (delivery.status === 'failed' && delivery.attempts >= MAX_ATTEMPTS) return false;
    return true;
  });
}

module.exports = { deliverRecord, due, staffUrl, MAX_ATTEMPTS };
