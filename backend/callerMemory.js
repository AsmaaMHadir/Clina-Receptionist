/**
 * Long-term caller memory — phone-number-keyed file-backed JSON store.
 *
 * Every time a call ends, we extract what was said (structured data + summary)
 * and merge it into the caller's record. Next time they call, we can look them
 * up by phone and surface a "returning caller" panel with past context.
 *
 * Why a plain JSON file:
 *   - Zero infra; works on a laptop or Cloud Run.
 *   - Caller volume is low in a demo; reads are in-memory cached.
 *   - When we outgrow this, swap the three read/write functions for
 *     Firestore/Postgres without touching the rest of the app.
 *
 * Where it lives: CALLER_MEMORY_PATH env var, else ~/.config/ai-receptionist/
 * caller-memory.json. Keeping it outside the repo avoids leaking PHI through
 * git. The directory is created on first write.
 *
 * Key strategy:
 *   - Primary key: E.164 phone number if available.
 *   - Fallback key: "<lowercased-name>__<dob>" for web calls with no phone.
 *   - Same caller reached both ways produces two records; we don't try to
 *     merge them server-side (that's a privacy decision to make explicit).
 *
 * Each record is:
 *   {
 *     key: string,
 *     firstSeenAt: ISO string,
 *     lastSeenAt: ISO string,
 *     callCount: number,
 *     calls: [{ id, summary, outcome, startedAt, durationS }],  // most-recent last, capped to 20
 *     names: [{ value, count }],            // sorted by count desc
 *     dateOfBirth: string | null,
 *     emails: [{ value, count }],
 *     phoneNumbers: [{ value, count }],
 *     pinnedFacts: string[],                // allergies / preferences — set explicitly, never auto-cleared
 *     allergies: string[],
 *     medications: string[],
 *   }
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_DIR = path.join(os.homedir(), '.config', 'ai-receptionist');
const DEFAULT_PATH = path.join(DEFAULT_DIR, 'caller-memory.json');
const STORE_PATH = process.env.CALLER_MEMORY_PATH || DEFAULT_PATH;

let cache = null; // { [key]: record }
let dirty = false;
let flushTimer = null;

function load() {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    cache = JSON.parse(raw);
  } catch (e) {
    if (e.code === 'ENOENT') cache = {};
    else {
      console.error('[callerMemory] load error:', e.message, '— starting empty');
      cache = {};
    }
  }
  return cache;
}

function scheduleFlush() {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (!dirty || !cache) return;
    try {
      fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
      fs.writeFileSync(STORE_PATH, JSON.stringify(cache, null, 2));
      dirty = false;
    } catch (e) {
      console.error('[callerMemory] flush error:', e.message);
    }
  }, 500);
}

function normalizePhone(num) {
  if (!num) return null;
  const digits = String(num).replace(/[^\d+]/g, '');
  if (!digits) return null;
  return digits.startsWith('+') ? digits : '+' + digits;
}

function buildKey({ phone, name, dob }) {
  const p = normalizePhone(phone);
  if (p) return p;
  if (name && dob) return `${String(name).trim().toLowerCase()}__${String(dob).trim()}`;
  return null;
}

function bumpList(list, value) {
  if (!value) return list;
  const existing = list.find(x => x.value === value);
  if (existing) existing.count++;
  else list.push({ value, count: 1 });
  list.sort((a, b) => b.count - a.count);
  return list;
}

function mergeUnique(existing, incoming) {
  if (!Array.isArray(incoming)) return existing || [];
  const set = new Set([...(existing || []), ...incoming.filter(Boolean)]);
  return Array.from(set);
}

function newRecord(key) {
  return {
    key,
    firstSeenAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    callCount: 0,
    calls: [],
    names: [],
    dateOfBirth: null,
    emails: [],
    phoneNumbers: [],
    pinnedFacts: [],
    allergies: [],
    medications: [],
  };
}

/**
 * Upsert a caller record at end-of-call, merging in what was captured.
 *
 * @param {object} opts
 * @param {string} opts.callId
 * @param {string=} opts.phone
 * @param {object=} opts.structuredData  — Vapi's extraction result
 * @param {string=} opts.summary
 * @param {string=} opts.outcome
 * @param {string=} opts.startedAt
 * @param {number=} opts.durationS
 */
function recordCallEnd({ callId, phone, structuredData, summary, outcome, startedAt, durationS }) {
  const store = load();
  const sd = structuredData || {};
  const key = buildKey({ phone, name: sd.patientName, dob: sd.dateOfBirth });
  if (!key) return null; // can't identify — skip

  const rec = store[key] || newRecord(key);
  rec.lastSeenAt = new Date().toISOString();
  rec.callCount++;

  rec.calls.push({
    id: callId,
    summary: summary || null,
    outcome: outcome || null,
    startedAt: startedAt || null,
    durationS: durationS || null,
  });
  if (rec.calls.length > 20) rec.calls.splice(0, rec.calls.length - 20);

  if (sd.patientName) bumpList(rec.names, sd.patientName);
  if (sd.dateOfBirth && !rec.dateOfBirth) rec.dateOfBirth = sd.dateOfBirth;
  if (sd.email) bumpList(rec.emails, sd.email);
  if (phone) bumpList(rec.phoneNumbers, normalizePhone(phone));
  if (sd.phoneNumber) bumpList(rec.phoneNumbers, normalizePhone(sd.phoneNumber));
  if (sd.allergies) rec.allergies = mergeUnique(rec.allergies, sd.allergies);
  if (sd.medications) rec.medications = mergeUnique(rec.medications, sd.medications);

  store[key] = rec;
  scheduleFlush();
  return rec;
}

/**
 * Find a caller record by any available identifier.
 */
function lookup({ phone, name, dob } = {}) {
  const store = load();
  const key = buildKey({ phone, name, dob });
  if (!key) return null;
  return store[key] || null;
}

function list(limit = 100) {
  const store = load();
  const values = Object.values(store);
  values.sort((a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt));
  return values.slice(0, limit);
}

function pinFact(key, fact) {
  const store = load();
  const rec = store[key];
  if (!rec) return null;
  if (!rec.pinnedFacts.includes(fact)) {
    rec.pinnedFacts.push(fact);
    scheduleFlush();
  }
  return rec;
}

function unpinFact(key, fact) {
  const store = load();
  const rec = store[key];
  if (!rec) return null;
  rec.pinnedFacts = rec.pinnedFacts.filter(f => f !== fact);
  scheduleFlush();
  return rec;
}

/**
 * Build a concise prompt-ready context string for a returning caller.
 * Used to inject "here's what we know about this caller" into a new call's
 * assistant via variableValues at call-start time.
 */
function promptContext(rec) {
  if (!rec) return '';
  const parts = [];
  if (rec.names.length) parts.push(`known as: ${rec.names[0].value}`);
  if (rec.dateOfBirth) parts.push(`DOB: ${rec.dateOfBirth}`);
  if (rec.callCount > 1) parts.push(`past calls: ${rec.callCount}`);
  if (rec.pinnedFacts.length) parts.push(`pinned facts: ${rec.pinnedFacts.join('; ')}`);
  if (rec.allergies.length) parts.push(`allergies: ${rec.allergies.join(', ')}`);
  if (rec.medications.length) parts.push(`meds: ${rec.medications.join(', ')}`);
  const last = rec.calls[rec.calls.length - 1];
  if (last?.summary) parts.push(`last call summary: ${last.summary.slice(0, 200)}`);
  return parts.length ? 'RETURNING CALLER: ' + parts.join(' | ') : '';
}

module.exports = {
  STORE_PATH,
  load,
  recordCallEnd,
  lookup,
  list,
  pinFact,
  unpinFact,
  promptContext,
  normalizePhone,
  buildKey,
};
