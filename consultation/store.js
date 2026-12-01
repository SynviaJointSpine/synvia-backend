const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WORKFLOW_BLOCK } = require('./ghl');

function blankDeliveries() {
  return {
    email: { status: 'pending', attempts: 0, updatedAt: null, error: null },
    sandy: { status: 'pending', attempts: 0, updatedAt: null, error: null },
    ghl: { status: 'pending', attempts: 0, updatedAt: null, error: null, workflow: WORKFLOW_BLOCK },
  };
}

function createStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'submissions.json');
  let chain = Promise.resolve();

  function read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  function write(records) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2));
    fs.renameSync(tmp, file);
  }

  function update(fn) {
    const run = chain.then(() => {
      const records = read();
      const result = fn(records);
      write(records);
      return result;
    });
    chain = run.then(() => undefined, () => undefined);
    return run;
  }

  return {
    file,
    create(submission) {
      return update((records) => {
        const existing = records.find((item) => item.idempotencyKey === submission.idempotencyKey);
        if (existing) return { record: existing, created: false };
        const now = new Date().toISOString();
        const record = {
          id: crypto.randomUUID(),
          idempotencyKey: submission.idempotencyKey,
          createdAt: now,
          updatedAt: now,
          submission,
          deliveries: blankDeliveries(),
        };
        records.push(record);
        return { record, created: true };
      });
    },
    save(record) {
      return update((records) => {
        const index = records.findIndex((item) => item.id === record.id);
        record.updatedAt = new Date().toISOString();
        if (index === -1) records.push(record);
        else records[index] = record;
        return record;
      });
    },
    get(id) {
      return read().find((item) => item.id === id) || null;
    },
    pending() {
      return read().filter((record) =>
        ['email', 'sandy', 'ghl'].some((channel) => {
          const delivery = record.deliveries[channel];
          return delivery && delivery.status !== 'sent';
        })
      );
    },
  };
}

function defaultDataDir() {
  if (process.env.CONSULTATION_DATA_DIR) return process.env.CONSULTATION_DATA_DIR;
  const preferred = '/data/consultations';
  try {
    fs.mkdirSync(preferred, { recursive: true });
    fs.accessSync(preferred, fs.constants.W_OK);
    return preferred;
  } catch {
    return path.join(process.cwd(), 'data', 'consultations');
  }
}

module.exports = { createStore, defaultDataDir, blankDeliveries };
