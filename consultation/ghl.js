const LOCATION_ID = '0dOIYasPum0SR3tnwwUX';
const COMPANY_ID = 'qp4A6ZkuTBh6YMUjXWiV';
const LOCATION_NAME = 'Synvia Joint & Spine';
const PIPELINE_ID = '6eY6yoytMCZZzANnI5Je';
const PIPELINE_NAME = 'Website';
const STAGE_ID = 'dce067b2-4e3a-4778-b892-9f9df16ae1d1';
const STAGE_NAME = 'New Lead';
const SOURCE_TAG = 'reactivation-consult-lp';
const PROGRAM_TAG = 'patient-reactivation';
const TEST_TAG = 'synvia-system-test';
const TEST_TAG_ID = 'kDZdRjMU7j9c1V6pKLZ0';

const WORKFLOW_BLOCK = Object.freeze({
  status: 'blocked',
  attempted: false,
  error: 'WORKFLOW_API_NOT_ENABLED_FOR_LOCATION',
  httpStatus: 403,
  locationId: LOCATION_ID,
  companyId: COMPANY_ID,
  detail: 'create-workflow returned 403 WORKFLOW_API_NOT_ENABLED_FOR_LOCATION for location 0dOIYasPum0SR3tnwwUX (agency companyId qp4A6ZkuTBh6YMUjXWiV). No workflow ID to enroll in. Enrollment was not attempted.',
});

const DND_CHANNELS = ['call', 'email', 'sms', 'whatsApp', 'gmb', 'fb'];

function failure(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function splitName(name) {
  const parts = name.replace(/[–—-]/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' ') || parts[0],
    name,
  };
}

function syntheticDnd() {
  const channel = { status: 'active', message: 'SYNVIA system test — do not contact' };
  return {
    dnd: true,
    dndSettings: Object.fromEntries(DND_CHANNELS.map((key) => [key, { ...channel }])),
  };
}

function assertContactWriteSafe(body) {
  if (body.dnd === false) throw failure('Refusing to clear contact DND', 'unsafe_dnd');
  if (Object.prototype.hasOwnProperty.call(body, 'tags')) {
    throw failure('Refusing to replace contact tags on upsert', 'unsafe_tags');
  }
  if (body.dndSettings) {
    for (const setting of Object.values(body.dndSettings)) {
      if (setting && setting.status && setting.status !== 'active' && setting.status !== 'permanent') {
        throw failure('Refusing to clear a DND channel', 'unsafe_dnd');
      }
    }
  }
}

function sameContact(left, right) {
  return left && right && left.id && left.id === right.id;
}

function buildGhlPlan({ submission, emailMatch, phoneMatch, opportunities }) {
  if (emailMatch && phoneMatch && !sameContact(emailMatch, phoneMatch)) {
    throw failure(
      'Email and phone match different GoHighLevel contacts. Neither contact was changed.',
      'contact_conflict'
    );
  }
  const existing = emailMatch || phoneMatch || null;
  if (submission.synthetic && existing) {
    const alreadyTest = (existing.tags || []).includes(TEST_TAG) || /system test|do not treat/i.test(existing.name || existing.firstName || '');
    const sameEmail = existing.email && existing.email.toLowerCase() === submission.email;
    if (!alreadyTest && !sameEmail) {
      throw failure('Synthetic submission matched a contact that is not a system test. It was not changed.', 'contact_conflict');
    }
  }

  const identity = splitName(submission.name);
  const upsertBody = {
    locationId: LOCATION_ID,
    firstName: identity.firstName,
    lastName: identity.lastName,
    name: identity.name,
    email: submission.email,
    phone: submission.phone,
    source: SOURCE_TAG,
    country: 'US',
  };
  if (submission.synthetic) Object.assign(upsertBody, syntheticDnd());
  assertContactWriteSafe(upsertBody);

  const tags = [SOURCE_TAG, PROGRAM_TAG];
  if (submission.synthetic) tags.push(TEST_TAG);

  const name = `${submission.name} – Reactivation Consult`;
  const inPipeline = (opportunities || []).filter((item) =>
    item && item.pipelineId === PIPELINE_ID && item.status !== 'abandoned' && item.status !== 'lost'
  );
  const current = inPipeline[0] || null;
  const opportunityBody = {
    locationId: LOCATION_ID,
    pipelineId: PIPELINE_ID,
    pipelineStageId: STAGE_ID,
    contactId: existing ? existing.id : undefined,
    name,
    status: 'open',
  };
  if (current) opportunityBody.id = current.id;

  return {
    locationId: LOCATION_ID,
    existingContactId: existing ? existing.id : null,
    upsertBody,
    tags,
    opportunityBody,
    opportunityAction: current ? 'updated' : 'created',
    workflow: WORKFLOW_BLOCK,
  };
}

function normalizeOpportunity(item) {
  if (!item) return null;
  return {
    ...item,
    pipelineId: item.pipelineId || item.pipeline_id || null,
    contactId: item.contactId || item.contact_id || item.contact?.id || null,
    status: item.status || 'open',
  };
}

function contactIdFrom(payload) {
  return payload?.contact?.id || payload?.id || null;
}

function opportunityIdFrom(payload) {
  return payload?.opportunity?.id || payload?.id || null;
}

async function resolveToken(env, fetcher) {
  if (env.GHL_PRIVATE_INTEGRATION_TOKEN) return env.GHL_PRIVATE_INTEGRATION_TOKEN;
  if (env.GHL_ACCESS_TOKEN) return env.GHL_ACCESS_TOKEN;
  const fresh = global.GHL_ACCESS_TOKEN && (!global.GHL_TOKEN_EXPIRY || Date.now() < global.GHL_TOKEN_EXPIRY - 300000);
  if (fresh) return global.GHL_ACCESS_TOKEN;
  if (global.GHL_REFRESH_TOKEN && env.GHL_CLIENT_ID && env.GHL_CLIENT_SECRET) {
    const response = await fetcher('https://services.leadconnectorhq.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: global.GHL_REFRESH_TOKEN,
        client_id: env.GHL_CLIENT_ID,
        client_secret: env.GHL_CLIENT_SECRET,
      }),
    });
    const data = await response.json();
    if (data.access_token) {
      global.GHL_ACCESS_TOKEN = data.access_token;
      global.GHL_REFRESH_TOKEN = data.refresh_token || global.GHL_REFRESH_TOKEN;
      global.GHL_TOKEN_EXPIRY = Date.now() + (data.expires_in * 1000);
      return data.access_token;
    }
  }
  return '';
}

function createGhlClient({ env = process.env, fetcher = fetch } = {}) {
  const root = 'https://services.leadconnectorhq.com';

  async function call(method, urlPath, { query, body } = {}) {
    if (/\/workflows?(?:\/|$|\?)/i.test(urlPath) || /\/workflow\//i.test(urlPath)) {
      throw failure(WORKFLOW_BLOCK.detail, 'WORKFLOW_API_NOT_ENABLED_FOR_LOCATION');
    }
    const token = await resolveToken(env, fetcher);
    if (!token) {
      throw failure(
        'GHL_PRIVATE_INTEGRATION_TOKEN or GHL_ACCESS_TOKEN is not set, and the in-memory GHL OAuth token from /ghl/callback is absent.',
        'missing_config'
      );
    }
    if (env.GHL_LOCATION_ID && env.GHL_LOCATION_ID !== LOCATION_ID) {
      throw failure(
        `GHL_LOCATION_ID ${env.GHL_LOCATION_ID} does not match the verified SYNVIA location ${LOCATION_ID}.`,
        'location_mismatch'
      );
    }
    const url = new URL(root + urlPath);
    for (const [key, value] of Object.entries(query || {})) {
      if (value != null && value !== '') url.searchParams.set(key, value);
    }
    const response = await fetcher(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Version: '2021-07-28',
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let payload = {};
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
    }
    if (!response.ok) {
      const message = payload.message || payload.error || text.slice(0, 240) || response.statusText;
      throw failure(`GHL ${response.status}: ${message}`, 'ghl_http');
    }
    return payload;
  }

  async function lookup(params) {
    const payload = await call('GET', '/contacts/lookup', { query: { locationId: LOCATION_ID, limit: '5', ...params } });
    return (payload.contacts || [])[0] || null;
  }

  return {
    async route(submission, prior = {}) {
      const emailMatch = await lookup({ email: submission.email });
      const phoneMatch = await lookup({ phone: submission.phone });
      let opportunities = [];
      const knownId = prior.contactId || (emailMatch && emailMatch.id) || (phoneMatch && phoneMatch.id);
      if (knownId && (!emailMatch || !phoneMatch || sameContact(emailMatch, phoneMatch))) {
        const found = await call('GET', '/opportunities/search', {
          query: {
            location_id: LOCATION_ID,
            contact_id: knownId,
            pipeline_id: PIPELINE_ID,
            status: 'open',
            limit: '20',
          },
        });
        opportunities = (found.opportunities || []).map(normalizeOpportunity);
      }
      const plan = buildGhlPlan({ submission, emailMatch, phoneMatch, opportunities });
      const upserted = await call('POST', '/contacts/upsert', { body: plan.upsertBody });
      const contactId = contactIdFrom(upserted) || plan.existingContactId;
      if (!contactId) throw failure('GoHighLevel upsert did not return a contact id', 'ghl_http');
      await call('POST', `/contacts/${contactId}/tags`, { body: { tags: plan.tags } });
      plan.opportunityBody.contactId = contactId;
      if (!plan.opportunityBody.id && !opportunities.length) {
        const again = await call('GET', '/opportunities/search', {
          query: {
            location_id: LOCATION_ID,
            contact_id: contactId,
            pipeline_id: PIPELINE_ID,
            status: 'open',
            limit: '20',
          },
        });
        const existing = (again.opportunities || []).map(normalizeOpportunity).find((item) => item.pipelineId === PIPELINE_ID);
        if (existing) plan.opportunityBody.id = existing.id;
      }
      const saved = await call('POST', '/opportunities/upsert', { body: plan.opportunityBody });
      const opportunityId = opportunityIdFrom(saved) || plan.opportunityBody.id;
      if (!opportunityId) throw failure('GoHighLevel opportunity upsert did not return an id', 'ghl_http');
      return {
        status: 'sent',
        locationId: LOCATION_ID,
        locationName: LOCATION_NAME,
        contactId,
        contactNew: upserted.new === true,
        tags: plan.tags,
        testTagId: submission.synthetic ? TEST_TAG_ID : null,
        dndSet: submission.synthetic === true,
        dndCleared: false,
        opportunityId,
        opportunityAction: plan.opportunityBody.id ? 'updated' : 'created',
        pipelineId: PIPELINE_ID,
        pipelineName: PIPELINE_NAME,
        pipelineStageId: STAGE_ID,
        pipelineStageName: STAGE_NAME,
        opportunityName: plan.opportunityBody.name,
        workflow: WORKFLOW_BLOCK,
      };
    },
  };
}

module.exports = {
  LOCATION_ID,
  COMPANY_ID,
  LOCATION_NAME,
  PIPELINE_ID,
  PIPELINE_NAME,
  STAGE_ID,
  STAGE_NAME,
  SOURCE_TAG,
  PROGRAM_TAG,
  TEST_TAG,
  TEST_TAG_ID,
  WORKFLOW_BLOCK,
  buildGhlPlan,
  assertContactWriteSafe,
  createGhlClient,
};
