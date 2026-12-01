const PAIN_LOCATIONS = ['multiple joints', 'neck', 'mid-back', 'low back', 'other'];
const DURATIONS = ['Less than 2 weeks', '2–6 weeks', '6–12 weeks', '3–6 months', 'More than 6 months'];
const TREATMENTS = ['Physical therapy', 'Injections', 'Surgery', 'Medication', 'Chiropractic', 'None', 'Other'];

const PAIN_LABELS = {
  'multiple joints': 'Multiple joints',
  neck: 'Neck',
  'mid-back': 'Mid-back',
  'low back': 'Low back',
  other: 'Other',
};

function clean(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function unique(list) {
  return [...new Set(list)];
}

function isSyntheticName(name) {
  return /^test\s*[–—-]\s*synthetic submission$/i.test(clean(name));
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  const national = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (!/^[2-9]\d{9}$/.test(national)) return '';
  return '+1' + national;
}

function formatPhone(e164) {
  const n = String(e164 || '').replace(/\D/g, '').slice(-10);
  if (n.length !== 10) return e164 || '';
  return `(${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}`;
}

function validateConsultation(input) {
  const body = input || {};
  const errors = {};
  const name = clean(body.name);
  const email = clean(body.email).toLowerCase();
  const phone = normalizePhone(body.phone);
  const duration = clean(body.duration);
  const otherTreatment = clean(body.otherTreatment);
  const painLocations = unique([].concat(body.painLocations || []).map(clean).filter(Boolean));
  const previousTreatments = unique([].concat(body.previousTreatments || []).map(clean).filter(Boolean));

  if (!/^[\p{L}][\p{L}\p{M} .'’–—-]{1,79}$/u.test(name)) {
    errors.name = 'Enter your name.';
  }
  if (!phone) errors.phone = 'Enter a 10-digit phone number.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) {
    errors.email = 'Enter a valid email address.';
  }
  if (!painLocations.length || painLocations.some((item) => !PAIN_LOCATIONS.includes(item))) {
    errors.painLocations = 'Select at least one pain location.';
  }
  if (!DURATIONS.includes(duration)) errors.duration = 'Select how long this has been going on.';
  if (!previousTreatments.length || previousTreatments.some((item) => !TREATMENTS.includes(item))) {
    errors.previousTreatments = 'Select at least one previous treatment.';
  } else if (previousTreatments.includes('None') && previousTreatments.length > 1) {
    errors.previousTreatments = 'Choose None only when no other treatment applies.';
  }
  if (otherTreatment.length > 160) errors.otherTreatment = 'Keep other treatment details under 160 characters.';

  const idempotencyKey = clean(body.idempotencyKey || '');
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(idempotencyKey)) {
    errors.idempotencyKey = 'Retry this request. The page will reuse the same submission.';
  }

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    value: {
      name,
      phone,
      phoneDisplay: formatPhone(phone),
      email,
      painLocations,
      duration,
      previousTreatments,
      otherTreatment: previousTreatments.includes('Other') ? otherTreatment : '',
      synthetic: isSyntheticName(name),
      idempotencyKey,
    },
  };
}

module.exports = {
  PAIN_LOCATIONS,
  PAIN_LABELS,
  DURATIONS,
  TREATMENTS,
  validateConsultation,
  normalizePhone,
  formatPhone,
  isSyntheticName,
};
