/**
 * Dashboard API handlers.
 *
 * Serves the Mission Control dashboard:
 *   GET  /api/dashboard/calls       — list calls (filtered, sorted)
 *   GET  /api/dashboard/calls/:id   — detailed call record
 *   GET  /api/dashboard/stats       — aggregate metrics (ROI, outcomes, deflection)
 *
 * The dashboard is a thin proxy over Vapi's call API with three jobs:
 *   1. Shape the data for UI consumption (compute outcome class, human-readable durations).
 *   2. Compute aggregates (totals, averages, outcome breakdown).
 *   3. Compute the ROI delta vs a human receptionist baseline.
 *
 * Human receptionist baseline is configurable via env HUMAN_RECEPTIONIST_USD_PER_MIN
 * (default 0.42 = ~$25/hr, a typical fully-loaded US front-desk rate).
 */

const vapi = require('./vapi');
const emergency = require('./emergencyClassifier');
const scorecard = require('./scorecard');

const HUMAN_USD_PER_MIN = parseFloat(process.env.HUMAN_RECEPTIONIST_USD_PER_MIN || '0.42');

/**
 * Classify a call's outcome for the donut chart and filters.
 * We look at endedReason, analysis.successEvaluation, and call length.
 */
function classifyOutcome(call) {
  const r = (call.endedReason || '').toLowerCase();
  const summary = (call.summary || call.analysis?.summary || '').toLowerCase();

  if (r === 'silence-timed-out') return 'silence-timeout';
  if (r.includes('error')) return 'error';
  if (r.includes('voicemail')) return 'voicemail';
  if (r === 'pipeline-error-openai-llm-failed') return 'error';
  if (r === 'assistant-ended-call') return 'completed-by-agent';
  if (r === 'customer-ended-call' || r === 'customer-did-not-answer' || r === 'customer-busy') {
    // Distinguish real conversations from hang-ups by checking message count / duration
    const durationS = call.startedAt && call.endedAt ? (new Date(call.endedAt) - new Date(call.startedAt)) / 1000 : 0;
    const messageCount = (call.messages || call.artifact?.messages || []).length;
    if (durationS < 20 || messageCount < 3) return 'hung-up';

    // Did the conversation actually accomplish something?
    if (/book|schedul|appointment|confirm/i.test(summary)) return 'booked';
    if (/resched/i.test(summary)) return 'rescheduled';
    if (/cancel/i.test(summary)) return 'cancelled';
    if (/information|question|polic|hours/i.test(summary)) return 'info-only';
    return 'conversation';
  }
  return 'other';
}

const OUTCOME_LABELS = {
  'booked': 'Booked',
  'rescheduled': 'Rescheduled',
  'cancelled': 'Cancelled',
  'info-only': 'Info-only',
  'conversation': 'Conversation',
  'completed-by-agent': 'Completed by Agent',
  'hung-up': 'Hung Up Early',
  'silence-timeout': 'Silence Timeout',
  'voicemail': 'Voicemail',
  'error': 'Error',
  'other': 'Other',
};

const OUTCOME_COLORS = {
  'booked': '#6ee7b7',
  'rescheduled': '#a78bfa',
  'cancelled': '#fbbf24',
  'info-only': '#60a5fa',
  'conversation': '#6ee7b7',
  'completed-by-agent': '#34d399',
  'hung-up': '#94a3b8',
  'silence-timeout': '#64748b',
  'voicemail': '#64748b',
  'error': '#f87171',
  'other': '#64748b',
};

/**
 * Scan a call's transcript for emergency phrases. Used retroactively on historical
 * calls so the dashboard can surface past emergencies (even ones that predate the
 * live classifier).
 */
function scanCallForEmergency(call) {
  // Check each user message individually so phrase matching works properly.
  const msgs = call.messages || call.artifact?.messages || [];
  for (const m of msgs) {
    if (m.role !== 'user') continue;
    const text = m.message || m.transcript || m.content || '';
    const hit = emergency.classifyPhrase(text);
    if (hit) return hit;
  }
  // Fallback: scan the joined transcript in case per-message structure isn't present.
  if (call.transcript) {
    // Only consider lines that look like user turns.
    const userLines = call.transcript.split('\n')
      .filter(l => /^(user|caller|customer)\s*:/i.test(l))
      .map(l => l.replace(/^[^:]+:\s*/, ''));
    for (const line of userLines) {
      const hit = emergency.classifyPhrase(line);
      if (hit) return hit;
    }
  }
  return null;
}

function shapeCallSummary(call) {
  const durationSeconds = call.startedAt && call.endedAt
    ? Math.round((new Date(call.endedAt) - new Date(call.startedAt)) / 1000)
    : 0;
  const outcome = classifyOutcome(call);
  const emergencyFlag = scanCallForEmergency(call);
  return {
    id: call.id,
    type: call.type,
    status: call.status,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    createdAt: call.createdAt,
    durationSeconds,
    endedReason: call.endedReason,
    outcome,
    outcomeLabel: OUTCOME_LABELS[outcome] || outcome,
    cost: typeof call.cost === 'number' ? Number(call.cost.toFixed(4)) : 0,
    summary: call.summary || call.analysis?.summary || null,
    successEvaluation: call.analysis?.successEvaluation || null,
    recordingUrl: call.recordingUrl || call.artifact?.recordingUrl || null,
    phoneNumber: call.customer?.number || null,
    assistantId: call.assistantId,
    emergency: emergencyFlag,
  };
}

function shapeCallDetail(call) {
  const detail = {
    ...shapeCallSummary(call),
    transcript: call.transcript || call.artifact?.transcript || null,
    messages: call.messages || call.artifact?.messages || [],
    stereoRecordingUrl: call.stereoRecordingUrl || call.artifact?.stereoRecordingUrl || null,
    costBreakdown: call.costBreakdown || null,
    analysis: call.analysis || null,
    monitor: call.monitor || null,
    performanceMetrics: call.artifact?.performanceMetrics || null,
    variableValues: call.artifact?.variableValues || null,
    // Structured intake fields extracted post-call by Vapi's analysisPlan.
    // Null / undefined on older calls made before analysisPlan was configured.
    structuredData: call.analysis?.structuredData || call.artifact?.structuredData || null,
  };
  // Add local QA scorecard. Runs on the already-shaped detail so it has access
  // to our computed outcome + emergency flag.
  detail.scorecard = scorecard.scoreCall(detail);
  return detail;
}

/**
 * Aggregate metrics across a list of calls.
 * Produces the payload the dashboard uses for the ROI banner, the donut, and summary tiles.
 */
function aggregate(calls) {
  const now = Date.now();
  const startOfToday = new Date(); startOfToday.setHours(0,0,0,0);
  const startOfMonth = new Date(); startOfMonth.setDate(1); startOfMonth.setHours(0,0,0,0);

  const outcomeCounts = {};
  let totalCalls = 0;
  let totalDurationS = 0;
  let totalVapiCost = 0;
  let todayCount = 0;
  let monthCount = 0;
  let monthVapiCost = 0;
  let monthDurationS = 0;
  let deflectedCount = 0; // calls we'd class as "handled without a human"
  let errorCount = 0;
  let emergencyCount = 0;
  let monthEmergencyCount = 0;

  for (const c of calls) {
    totalCalls++;
    const startedAt = c.startedAt ? new Date(c.startedAt).getTime() : null;
    if (startedAt && startedAt >= startOfToday.getTime()) todayCount++;
    if (startedAt && startedAt >= startOfMonth.getTime()) {
      monthCount++;
      monthVapiCost += c.cost || 0;
      monthDurationS += c.durationSeconds || 0;
      if (c.emergency) monthEmergencyCount++;
    }
    totalDurationS += c.durationSeconds || 0;
    totalVapiCost += c.cost || 0;

    outcomeCounts[c.outcome] = (outcomeCounts[c.outcome] || 0) + 1;

    // Deflection: a call the agent handled end-to-end without needing a human.
    // Heuristic: outcome is one of the productive classes.
    if (['booked', 'rescheduled', 'cancelled', 'info-only', 'completed-by-agent'].includes(c.outcome)) {
      deflectedCount++;
    }
    if (c.outcome === 'error') errorCount++;
    if (c.emergency) emergencyCount++;
  }

  const humanCostEquivalentMonth = (monthDurationS / 60) * HUMAN_USD_PER_MIN;
  const savingsMonth = humanCostEquivalentMonth - monthVapiCost;
  const savingsPct = humanCostEquivalentMonth > 0
    ? Math.round((savingsMonth / humanCostEquivalentMonth) * 100)
    : 0;
  const deflectionRate = totalCalls > 0 ? Math.round((deflectedCount / totalCalls) * 100) : 0;
  const avgDurationS = totalCalls > 0 ? Math.round(totalDurationS / totalCalls) : 0;

  // Outcome donut data (sorted by count desc, include labels + colors)
  const donut = Object.keys(outcomeCounts).map(k => ({
    outcome: k,
    label: OUTCOME_LABELS[k] || k,
    color: OUTCOME_COLORS[k] || '#64748b',
    count: outcomeCounts[k],
  })).sort((a, b) => b.count - a.count);

  return {
    generatedAt: new Date().toISOString(),
    totals: {
      calls: totalCalls,
      todayCalls: todayCount,
      monthCalls: monthCount,
      totalDurationS,
      monthDurationS,
      avgDurationS,
      errorCount,
      emergencyCount,
      monthEmergencyCount,
    },
    roi: {
      monthVapiCost: Number(monthVapiCost.toFixed(4)),
      monthHumanEquivalent: Number(humanCostEquivalentMonth.toFixed(2)),
      monthSavings: Number(savingsMonth.toFixed(2)),
      savingsPct,
      humanUsdPerMin: HUMAN_USD_PER_MIN,
      allTimeVapiCost: Number(totalVapiCost.toFixed(4)),
    },
    deflection: {
      deflectedCount,
      totalCalls,
      rate: deflectionRate, // percent
    },
    donut,
  };
}

// ─── Route handlers ───

async function handleListCalls(req, res) {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
    const assistantId = req.query.assistantId || process.env.VAPI_ASSISTANT_ID;
    const raw = await vapi.listCalls({ assistantId, limit });
    const shaped = Array.isArray(raw) ? raw.map(shapeCallSummary) : [];
    res.json({ calls: shaped });
  } catch (e) {
    console.error('[dashboard] listCalls error:', e.message);
    res.status(500).json({ error: e.message });
  }
}

async function handleGetCall(req, res) {
  try {
    const raw = await vapi.getCall(req.params.id);
    res.json(shapeCallDetail(raw));
  } catch (e) {
    console.error('[dashboard] getCall error:', e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
}

async function handleStats(req, res) {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 500, 1000);
    const assistantId = req.query.assistantId || process.env.VAPI_ASSISTANT_ID;
    const raw = await vapi.listCalls({ assistantId, limit });
    const shaped = Array.isArray(raw) ? raw.map(shapeCallSummary) : [];
    const agg = aggregate(shaped);
    // Aggregate scorecards use full detail to include transcript-based checks,
    // so re-shape against raw data with shapeCallDetail.
    agg.scorecard = scorecard.aggregate(Array.isArray(raw) ? raw.map(shapeCallDetail) : []);
    res.json(agg);
  } catch (e) {
    console.error('[dashboard] stats error:', e.message);
    res.status(500).json({ error: e.message });
  }
}

function register(app) {
  app.get('/api/dashboard/calls', handleListCalls);
  app.get('/api/dashboard/calls/:id', handleGetCall);
  app.get('/api/dashboard/stats', handleStats);
}

module.exports = {
  register,
  classifyOutcome,
  shapeCallSummary,
  shapeCallDetail,
  aggregate,
  OUTCOME_LABELS,
  OUTCOME_COLORS,
};
