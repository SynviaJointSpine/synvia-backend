const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { validateConsultation } = require('../consultation/validate');
const { buildGhlPlan, createGhlClient, WORKFLOW_BLOCK, PIPELINE_ID, STAGE_ID, TEST_TAG } = require('../consultation/ghl');
const { buildAlert } = require('../consultation/notify');
const { install, SUCCESS } = require('../consultation/install');

const HEADLINE = 'What would you like to get back to doing?';
const SUBHEAD = 'If knee, hip, shoulder or spine pain is getting in the way again, reconnect with the SYNVIA team in Frisco to talk through what’s changed and what options fit your goals.';

function validBody(overrides = {}) {
  return {
    name: 'TEST – Synthetic Submission',
    phone: '(972) 555-0198',
    email: 'synvia-system-test+reactivation-consult@example.com',
    painLocations: ['low back'],
    duration: '3–6 months',
    previousTreatments: ['None'],
    idempotencyKey: 'synthetic-consult-key1',
    ...overrides,
  };
}

test('rejects invalid consultation fields', () => {
  const missing = validateConsultation({});
  assert.equal(missing.ok, false);
  for (const field of ['name', 'phone', 'email', 'painLocations', 'duration', 'previousTreatments', 'idempotencyKey']) {
    assert.ok(missing.errors[field], field);
  }
  assert.equal(validateConsultation(validBody({ email: 'not-an-email' })).errors.email, 'Enter a valid email address.');
  assert.equal(validateConsultation(validBody({ phone: '123' })).errors.phone, 'Enter a 10-digit phone number.');
  assert.equal(validateConsultation(validBody({ painLocations: [] })).errors.painLocations, 'Select at least one pain location.');
  assert.equal(validateConsultation(validBody({ painLocations: ['knee'] })).errors.painLocations, 'Select at least one pain location.');
  assert.equal(
    validateConsultation(validBody({ previousTreatments: ['None', 'Surgery'] })).errors.previousTreatments,
    'Choose None only when no other treatment applies.'
  );
  const ok = validateConsultation(validBody());
  assert.equal(ok.ok, true);
  assert.equal(ok.value.synthetic, true);
  assert.equal(ok.value.phone, '+19725550198');
  assert.equal(validateConsultation(validBody({ name: 'Ada Lovelace' })).value.synthetic, false);
});

test('GHL plan never clears DND, never replaces tags, and does not enroll a workflow', () => {
  const synthetic = validateConsultation(validBody()).value;
  const plan = buildGhlPlan({ submission: synthetic, emailMatch: null, phoneMatch: null, opportunities: [] });
  assert.equal(plan.upsertBody.dnd, true);
  assert.equal(Object.hasOwn(plan.upsertBody, 'tags'), false);
  assert.deepEqual(plan.tags, ['reactivation-consult-lp', 'patient-reactivation', TEST_TAG]);
  assert.equal(plan.workflow, WORKFLOW_BLOCK);
  assert.equal(plan.workflow.attempted, false);
  assert.equal(plan.opportunityBody.pipelineId, PIPELINE_ID);
  assert.equal(plan.opportunityBody.pipelineStageId, STAGE_ID);
  assert.equal(plan.opportunityBody.name, 'TEST – Synthetic Submission – Reactivation Consult');
  assert.equal(plan.opportunityAction, 'created');

  const real = validateConsultation(validBody({ name: 'Ada Lovelace', idempotencyKey: 'real-patient-key-0001' })).value;
  const existing = { id: 'contact-1', tags: ['dnd', 'existing-patient'], dnd: true, email: real.email, name: 'Ada Lovelace' };
  const kept = buildGhlPlan({
    submission: real,
    emailMatch: existing,
    phoneMatch: existing,
    opportunities: [{ id: 'opp-1', pipelineId: PIPELINE_ID, status: 'open', contactId: 'contact-1' }],
  });
  assert.equal(Object.hasOwn(kept.upsertBody, 'dnd'), false);
  assert.equal(Object.hasOwn(kept.upsertBody, 'dndSettings'), false);
  assert.equal(Object.hasOwn(kept.upsertBody, 'tags'), false);
  assert.equal(kept.tags.includes('dnd'), false);
  assert.equal(kept.tags.includes(TEST_TAG), false);
  assert.equal(kept.opportunityBody.id, 'opp-1');
  assert.equal(kept.opportunityAction, 'updated');

  assert.throws(
    () => buildGhlPlan({
      submission: synthetic,
      emailMatch: { id: 'a', email: 'someone@clinic.test', tags: [] },
      phoneMatch: { id: 'b', phone: synthetic.phone, tags: [] },
      opportunities: [],
    }),
    (err) => err.code === 'contact_conflict'
  );
});

test('GHL client upserts, tags, and updates one opportunity without calling workflows', async () => {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (/workflow/i.test(href)) return json(500, { message: 'workflow must not be called' });
    if (href.includes('/contacts/lookup')) return json(200, { contacts: [] });
    if (href.includes('/contacts/upsert')) return json(200, { new: true, contact: { id: 'contact-test' } });
    if (href.includes('/tags')) return json(201, { tags: ['reactivation-consult-lp'] });
    if (href.includes('/opportunities/search')) return json(200, { opportunities: [] });
    if (href.includes('/opportunities/upsert')) return json(200, { new: true, opportunity: { id: 'opp-test' } });
    return json(404, { message: 'unexpected ' + href });
  };
  const client = createGhlClient({ env: { GHL_ACCESS_TOKEN: 'server-token' }, fetcher });
  const result = await client.route(validateConsultation(validBody()).value);
  assert.equal(result.contactId, 'contact-test');
  assert.equal(result.opportunityId, 'opp-test');
  assert.equal(result.dndSet, true);
  assert.equal(result.dndCleared, false);
  assert.equal(result.workflow.error, 'WORKFLOW_API_NOT_ENABLED_FOR_LOCATION');
  assert.equal(calls.some((call) => /workflow/i.test(call.href)), false);
  const upsert = calls.find((call) => call.href.includes('/contacts/upsert'));
  assert.equal(Object.hasOwn(upsert.body, 'tags'), false);
  assert.equal(upsert.body.dnd, true);
  assert.equal(upsert.body.locationId, '0dOIYasPum0SR3tnwwUX');
  const tags = calls.find((call) => call.href.includes('/tags'));
  assert.deepEqual(tags.body.tags, ['reactivation-consult-lp', 'patient-reactivation', 'synvia-system-test']);
  const opportunity = calls.find((call) => call.method === 'POST' && call.href.includes('/opportunities/upsert'));
  assert.equal(opportunity.body.pipelineId, PIPELINE_ID);
  assert.equal(opportunity.body.pipelineStageId, STAGE_ID);
  assert.equal(opportunity.body.contactId, 'contact-test');
});

test('alert email contains the name and staff link only', () => {
  const alert = buildAlert({
    name: 'TEST – Synthetic Submission',
    url: 'https://clinic.example/consultation/requests/abc?t=token',
  });
  assert.equal(alert.to, 'info@synviajointandspine.com');
  assert.match(alert.text, /TEST – Synthetic Submission/);
  assert.match(alert.text, /https:\/\/clinic\.example\/consultation\/requests\/abc/);
  assert.doesNotMatch(alert.text + alert.html, /555|example\.com|low back|Physical/i);
});

function json(status, body) {
  return {
    ok: status < 400,
    status,
    async text() { return JSON.stringify(body); },
  };
}

async function start(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-'));
  const app = express();
  app.use(express.json());
  const calls = [];
  const env = {
    PUBLIC_BASE_URL: 'https://staff.example',
    STAFF_LINK_SECRET: 'test-staff-secret',
    ...options.env,
  };
  const mailer = {
    setApiKey() {},
    async send(message) {
      calls.push({ type: 'email', message });
      if (options.emailError) throw new Error(options.emailError);
      return [{ statusCode: 202, headers: { 'x-message-id': 'sg-test' } }];
    },
  };
  const fetcher = async (url, init = {}) => {
    calls.push({ type: 'sandy', url: String(url), body: init.body });
    if (options.sandyError) return json(503, { error: options.sandyError });
    return json(200, { id: 'sandy-1' });
  };
  const ghl = {
    async route(submission) {
      calls.push({ type: 'ghl', submission });
      if (options.ghlError) {
        const err = new Error(options.ghlError);
        err.code = options.ghlCode || 'ghl_http';
        throw err;
      }
      return { contactId: 'contact-test', opportunityId: 'opp-test', workflow: WORKFLOW_BLOCK };
    },
  };
  install(app, {
    env,
    dataDir: dir,
    fetcher,
    mailer,
    ghl,
    schedule: false,
    rateLimit: false,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    dir,
    calls,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function post(base, body, key = body.idempotencyKey) {
  const response = await fetch(base + '/api/consultation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('page copy, invalid input, and one idempotent synthetic submission', async () => {
  const app = await start({
    env: { SENDGRID_API_KEY: 'sg-test', FROM_EMAIL: 'noreply@synviajointandspine.com', SANDY_INBOX_WEBHOOK_URL: 'https://sandy.example/inbox' },
  });
  try {
    const page = await fetch(app.base + '/consultation');
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.ok(html.includes(HEADLINE));
    assert.ok(html.includes(SUBHEAD));
    assert.equal([...html.matchAll(/Request a Free Consultation/g)].length >= 3, true);
    assert.ok(html.includes('5850 Town &amp; Country Blvd, Suite 1301'));
    assert.ok(html.includes('tel:+19729870114'));
    assert.ok(html.includes('https://www.synviajointandspine.com/privacy-policy'));
    assert.ok(html.includes('Generated photograph, not a patient.'));
    assert.equal(html.includes('SENDGRID') || html.includes('GHL_'), false);

    const invalid = await post(app.base, validBody({
      name: '',
      email: 'bad',
      phone: '555',
      painLocations: [],
      duration: '',
      previousTreatments: ['None', 'Other'],
    }));
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.errors.email, 'Enter a valid email address.');
    assert.equal(invalid.body.errors.phone, 'Enter a 10-digit phone number.');
    assert.equal(invalid.body.errors.painLocations, 'Select at least one pain location.');
    assert.equal(invalid.body.errors.previousTreatments, 'Choose None only when no other treatment applies.');
    assert.equal(fs.existsSync(path.join(app.dir, 'submissions.json')), false);

    const created = await post(app.base, validBody());
    assert.equal(created.status, 201);
    assert.equal(created.body.message, SUCCESS);
    assert.equal(app.calls.filter((call) => call.type === 'ghl').length, 1);
    assert.equal(app.calls.filter((call) => call.type === 'email').length, 1);
    assert.equal(app.calls.filter((call) => call.type === 'sandy').length, 1);
    const email = app.calls.find((call) => call.type === 'email').message;
    assert.doesNotMatch(email.text + email.html, /555-0198|reactivation-consult@example.com|low back/);
    assert.match(email.text, /staff\.example\/consultation\/requests\//);

    const again = await post(app.base, validBody());
    assert.equal(again.status, 200);
    assert.equal(app.calls.filter((call) => call.type === 'ghl').length, 1);
    const stored = JSON.parse(fs.readFileSync(path.join(app.dir, 'submissions.json'), 'utf8'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].submission.synthetic, true);
    assert.equal(stored[0].deliveries.ghl.workflow.error, 'WORKFLOW_API_NOT_ENABLED_FOR_LOCATION');
    assert.equal(stored[0].deliveries.ghl.workflow.attempted, false);

    const token = email.text.match(/[?&]t=([^&\s]+)/)[1];
    const details = await fetch(app.base + '/consultation/requests/' + stored[0].id + '?t=' + token);
    assert.equal(details.status, 200);
    assert.match(await details.text(), /TEST – Synthetic Submission/);
    const denied = await fetch(app.base + '/consultation/requests/' + stored[0].id);
    assert.equal(denied.status, 401);
  } finally {
    await app.close();
  }
});

test('a failed email still records GHL, and a retry does not send GHL twice', async () => {
  const app = await start({
    emailError: 'mailbox unavailable',
    env: { SENDGRID_API_KEY: 'sg-test', FROM_EMAIL: 'noreply@synviajointandspine.com' },
  });
  try {
    const first = await post(app.base, validBody({ idempotencyKey: 'retry-key-00000001' }));
    assert.equal(first.status, 201);
    assert.equal(app.calls.filter((call) => call.type === 'ghl').length, 1);
    assert.equal(app.calls.filter((call) => call.type === 'email').length, 1);
    const stored = JSON.parse(fs.readFileSync(path.join(app.dir, 'submissions.json'), 'utf8'));
    assert.equal(stored[0].deliveries.email.status, 'failed');
    assert.equal(stored[0].deliveries.ghl.status, 'sent');
    assert.equal(stored[0].deliveries.sandy.status, 'blocked');
    assert.match(stored[0].deliveries.sandy.error, /SANDY_INBOX_WEBHOOK_URL/);
    await post(app.base, validBody({ idempotencyKey: 'retry-key-00000001' }));
    assert.equal(app.calls.filter((call) => call.type === 'ghl').length, 1);
    assert.equal(app.calls.filter((call) => call.type === 'email').length, 2);
  } finally {
    await app.close();
  }
});

test('missing GHL credentials are blocked and no workflow call is made', async () => {
  const calls = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-'));
  const app = express();
  app.use(express.json());
  install(app, {
    env: { STAFF_LINK_SECRET: 'test-staff-secret', PUBLIC_BASE_URL: 'https://staff.example' },
    dataDir: dir,
    schedule: false,
    rateLimit: false,
    mailer: { setApiKey() {}, async send() { throw new Error('should not send'); } },
    fetcher: async (url) => {
      calls.push(String(url));
      return json(500, {});
    },
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const response = await post(`http://127.0.0.1:${server.address().port}`, validBody({ idempotencyKey: 'blocked-ghl-key-001' }));
    assert.equal(response.status, 201);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'submissions.json'), 'utf8'));
    assert.equal(stored[0].deliveries.ghl.status, 'blocked');
    assert.match(stored[0].deliveries.ghl.error, /GHL_PRIVATE_INTEGRATION_TOKEN or GHL_ACCESS_TOKEN/);
    assert.equal(stored[0].deliveries.ghl.workflow.httpStatus, 403);
    assert.equal(calls.some((url) => /workflow/i.test(url)), false);
    assert.equal(stored[0].deliveries.email.status, 'blocked');
    assert.match(stored[0].deliveries.email.error, /SENDGRID_API_KEY or FROM_EMAIL/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
