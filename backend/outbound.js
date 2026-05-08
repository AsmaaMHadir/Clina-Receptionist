/**
 * Outbound calling — manual and scheduled.
 *
 * Makes the inbound-only receptionist bidirectional. Three capabilities:
 *
 *   1. Manual trigger — dashboard button creates a Vapi outbound call immediately.
 *   2. Scheduled calls — POST a future call; a cron-like tick dials when the
 *      time comes.
 *   3. Rule-based triggers — scan the CRM (or a caller memory store) periodically
 *      and auto-schedule reminder calls. Implemented as a pluggable rule list;
 *      each rule is a function that returns an array of calls to schedule.
 *
 * The outbound call uses the same assistant as inbound by default, but accepts
 * `assistantOverrides` per call so you can pass in:
 *   - Pre-filled caller context via `variableValues` (e.g., returning-caller memory)
 *   - A different first message ("Hi, this is Layla from the clinic, I'm calling
 *     to confirm your 10:30 appointment tomorrow.")
 *   - A transient system prompt additions for the specific use case
 *
 * Storage: scheduled calls live in a file at OUTBOUND_STORE_PATH (default
 * ~/.config/ai-receptionist/outbound-scheduled.json). Same pattern as caller
 * memory — keeps the demo self-contained and makes the swap to a real queue
 * (BullMQ, Cloud Tasks) trivial later.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const vapi = require('./vapi');

const DEFAULT_PATH = path.join(os.homedir(), '.config', 'ai-receptionist', 'outbound-scheduled.json');
const STORE_PATH = process.env.OUTBOUND_STORE_PATH || DEFAULT_PATH;

let cache = null;
let dirty = false;
let flushTimer = null;

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[outbound] load error:', e.message);
    cache = { scheduled: [] };
  }
  if (!cache.scheduled) cache.scheduled = [];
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
    } catch (e) { console.error('[outbound] flush error:', e.message); }
  }, 300);
}

function normalizePhone(num) {
  if (!num) return null;
  const digits = String(num).replace(/[^\d+]/g, '');
  if (!digits) return null;
  return digits.startsWith('+') ? digits : '+' + digits;
}

/**
 * Templates for the first-message and system-prompt additions for common outbound
 * scenarios. Each template returns an `assistantOverrides` object for Vapi's
 * POST /call.
 */
const TEMPLATES = {
  'appointment-reminder': ({ patientName, appointmentTime, doctorName, specialty }) => ({
    firstMessage: `Hi${patientName ? ', ' + patientName : ''}. This is Layla calling from the clinic. I'm giving you a quick reminder about your ${specialty || 'appointment'}${appointmentTime ? ' tomorrow at ' + appointmentTime : ''}${doctorName ? ' with ' + doctorName : ''}. Do you have a minute to confirm?`,
    variableValues: { patientName, appointmentTime, doctorName, specialty },
  }),
  'no-show-callback': ({ patientName, missedAt, specialty }) => ({
    firstMessage: `Hi${patientName ? ', ' + patientName : ''}. This is Layla calling from the clinic. We were expecting you for your ${specialty || 'appointment'}${missedAt ? ' at ' + missedAt : ''} and wanted to check in — is everything alright? I can help you reschedule if needed.`,
    variableValues: { patientName, missedAt, specialty },
  }),
  'prescription-refill': ({ patientName, medication }) => ({
    firstMessage: `Hi${patientName ? ', ' + patientName : ''}. This is Layla calling from the clinic. We noticed your ${medication || 'prescription'} is due for a refill soon. I can help you schedule a quick visit or confirm your pharmacy — which would you prefer?`,
    variableValues: { patientName, medication },
  }),
  'satisfaction-survey': ({ patientName, lastVisit }) => ({
    firstMessage: `Hi${patientName ? ', ' + patientName : ''}. This is Layla calling from the clinic, just following up after your ${lastVisit ? 'visit on ' + lastVisit : 'recent visit'}. Could I take two minutes to ask how everything went?`,
    variableValues: { patientName, lastVisit },
  }),
  'custom': ({ firstMessage, variableValues }) => ({
    firstMessage: firstMessage || undefined,
    variableValues: variableValues || {},
  }),
};

/**
 * Make an outbound call RIGHT NOW via Vapi.
 *
 * @param {object} opts
 * @param {string} opts.phone                — E.164
 * @param {string=} opts.template            — key in TEMPLATES
 * @param {object=} opts.templateVars        — template-specific args
 * @param {string=} opts.assistantId         — override default VAPI_ASSISTANT_ID
 * @param {string=} opts.phoneNumberId       — override VAPI_PHONE_NUMBER_ID
 * @param {object=} opts.assistantOverrides  — raw passthrough
 */
async function createCallNow(opts) {
  const phone = normalizePhone(opts.phone);
  if (!phone) throw new Error('phone required');
  const assistantId = opts.assistantId || process.env.VAPI_ASSISTANT_ID;
  const phoneNumberId = opts.phoneNumberId || process.env.VAPI_PHONE_NUMBER_ID;
  if (!assistantId) throw new Error('VAPI_ASSISTANT_ID not configured');
  if (!phoneNumberId) throw new Error('VAPI_PHONE_NUMBER_ID not configured in env');

  // Build assistantOverrides from template if given, merged with any raw overrides.
  let overrides = {};
  if (opts.template && TEMPLATES[opts.template]) {
    overrides = TEMPLATES[opts.template](opts.templateVars || {});
  }
  if (opts.assistantOverrides) {
    overrides = { ...overrides, ...opts.assistantOverrides };
    // Deep-merge variableValues if both sides have them
    if (overrides.variableValues && opts.assistantOverrides.variableValues) {
      overrides.variableValues = { ...overrides.variableValues, ...opts.assistantOverrides.variableValues };
    }
  }

  const body = {
    assistantId,
    phoneNumberId,
    customer: { number: phone },
  };
  if (Object.keys(overrides).length) body.assistantOverrides = overrides;

  return vapi.request('POST', '/call', body);
}

/**
 * Schedule an outbound call for a future time. The scheduler tick (startScheduler)
 * will dial when the time comes.
 */
function schedule(opts) {
  const phone = normalizePhone(opts.phone);
  if (!phone) throw new Error('phone required');
  if (!opts.scheduledFor) throw new Error('scheduledFor (ISO string) required');
  const store = load();
  const entry = {
    id: 'sch_' + Math.random().toString(36).slice(2, 10),
    phone,
    scheduledFor: opts.scheduledFor,
    template: opts.template || 'custom',
    templateVars: opts.templateVars || {},
    assistantId: opts.assistantId || null,
    phoneNumberId: opts.phoneNumberId || null,
    assistantOverrides: opts.assistantOverrides || null,
    note: opts.note || null,
    createdAt: new Date().toISOString(),
    status: 'pending', // pending | triggered | failed | cancelled
    callId: null,
    error: null,
  };
  store.scheduled.push(entry);
  scheduleFlush();
  return entry;
}

function listScheduled() {
  const store = load();
  return [...store.scheduled].sort((a, b) => new Date(a.scheduledFor) - new Date(b.scheduledFor));
}

function cancelScheduled(id) {
  const store = load();
  const entry = store.scheduled.find(e => e.id === id);
  if (!entry) return null;
  if (entry.status !== 'pending') return entry;
  entry.status = 'cancelled';
  scheduleFlush();
  return entry;
}

/**
 * Scheduler tick — check pending calls whose scheduledFor has passed and fire them.
 * Runs every TICK_MS milliseconds.
 */
const TICK_MS = 30_000;
let tickTimer = null;

function startScheduler() {
  if (tickTimer) return;
  tickTimer = setInterval(() => tick().catch(e => console.error('[outbound tick]', e.message)), TICK_MS);
  // Immediate first tick on startup
  tick().catch(e => console.error('[outbound tick]', e.message));
}

function stopScheduler() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}

async function tick() {
  const store = load();
  const now = Date.now();
  const due = store.scheduled.filter(e => e.status === 'pending' && new Date(e.scheduledFor).getTime() <= now);
  if (due.length === 0) return;

  for (const entry of due) {
    try {
      console.log('[outbound] triggering scheduled call', entry.id, '→', entry.phone);
      const res = await createCallNow({
        phone: entry.phone,
        template: entry.template,
        templateVars: entry.templateVars,
        assistantId: entry.assistantId,
        phoneNumberId: entry.phoneNumberId,
        assistantOverrides: entry.assistantOverrides,
      });
      entry.status = 'triggered';
      entry.callId = res?.id || null;
      entry.triggeredAt = new Date().toISOString();
    } catch (e) {
      entry.status = 'failed';
      entry.error = e.message;
      entry.failedAt = new Date().toISOString();
      console.error('[outbound] scheduled call failed', entry.id, e.message);
    }
  }
  scheduleFlush();
}

module.exports = {
  STORE_PATH,
  TEMPLATES,
  createCallNow,
  schedule,
  listScheduled,
  cancelScheduled,
  startScheduler,
  stopScheduler,
  tick,
  normalizePhone,
};
