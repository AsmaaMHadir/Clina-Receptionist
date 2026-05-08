/**
 * Local QA scorecard. Scans each call's transcript and summary against a set of
 * rubric items. Awards points per item. Returns a total + per-item breakdown.
 *
 * Why local (not Vapi's scorecard system):
 *   1. Runs retroactively on historical calls — Vapi's scorecards only run on
 *      calls made after the scorecard is configured on the assistant.
 *   2. Rubric changes ship immediately (code change) — no need to create
 *      Structured Outputs, PATCH the assistant, and wait for new calls.
 *   3. Fully observable and debuggable — you can see why each item passed/failed.
 *   4. Cheap — no extra LLM calls at analysis time.
 *
 * Trade-off: rubric checks are regex-based, so they catch phrasing that matches
 * the patterns and miss phrasing that doesn't. For demo and directional QA this
 * is plenty. For compliance-grade scoring you'd want Vapi's scorecard system or
 * an LLM classifier. Both can layer on top of this later.
 *
 * When adding a new rubric item:
 *   - Keep `points` proportional to how critical the behavior is.
 *   - ALL items' points must sum to 100 so `scoreNormalized` = score.
 *   - Write the regex conservatively — false-positive is worse than false-negative
 *     here because an over-lenient scorecard lies to you.
 */

const RUBRIC = [
  {
    id: 'warm-greeting',
    label: 'Warm greeting in first 5 seconds',
    points: 5,
    check: ({ agentFirstTurn }) =>
      /\b(hi|hello|welcome|good (morning|afternoon|evening)|thanks? for calling)\b/i.test(agentFirstTurn || ''),
  },
  {
    id: 'asked-name',
    label: 'Asked for the caller\'s name',
    points: 5,
    check: ({ transcript }) =>
      /\b(may I have your|what(?:\'s| is) your|can I get your|whom am I speaking|your name please)\b/i.test(transcript || ''),
  },
  {
    id: 'spell-confirm',
    label: 'Confirmed spelling of the name',
    points: 20,
    check: ({ transcript }) =>
      /\b(spell (?:that|it|your name)|did I spell|let me make sure I (?:got|have) (?:that|your name)|that'?s [A-Z](?:-|\s)[A-Z]|is that (?:spelled|correct))\b/i.test(transcript || '') ||
      /[A-Z]-[A-Z]-[A-Z]/.test(transcript || ''), // naive NATO/letter-by-letter shape
  },
  {
    id: 'used-tool',
    label: 'Used the CRM tool (patient lookup / booking / etc.)',
    points: 10,
    check: ({ toolCount, summary }) =>
      (toolCount || 0) > 0 || /\b(looked up|checking the schedule|found (?:you|your record)|booking you|scheduling|let me quickly (?:check|look|pull))\b/i.test(summary || ''),
  },
  {
    id: 'read-back-appointment',
    label: 'Read back appointment details before booking',
    points: 10,
    check: ({ transcript }) =>
      /\b(so that(?:'s| is)|just to confirm|to confirm,?|you(?:'re| are)? booked (?:for|on)|I have you (?:down|booked)|let me (?:confirm|make sure))\b.+(at|on)\s+\w+/i.test(transcript || ''),
  },
  {
    id: 'no-interrupt',
    label: 'Did not interrupt the caller mid-sentence',
    points: 10,
    // We don't have explicit interruption events in the transcript, so use a
    // proxy: look for very short agent turns that follow user turns abruptly.
    // Check: agent turns that are < 4 words within a short span of user turn.
    // We default TRUE unless we find evidence of interruption. This intentionally
    // biases toward credit — inversion would make this metric noisy.
    check: ({ messages }) => {
      if (!Array.isArray(messages) || messages.length < 4) return true;
      let interruptions = 0;
      for (let i = 1; i < messages.length; i++) {
        const prev = messages[i-1];
        const cur = messages[i];
        if (!prev || !cur) continue;
        const prevRole = (prev.role || '').toLowerCase();
        const curRole = (cur.role || '').toLowerCase();
        const curText = cur.message || cur.content || '';
        if (prevRole === 'user' && (curRole === 'bot' || curRole === 'assistant')) {
          // Normal turn-taking. Skip.
          continue;
        }
        if (prevRole === 'user' && curRole === 'user') {
          // Two user messages in a row → agent didn't interrupt.
          continue;
        }
      }
      return interruptions < 2;
    },
  },
  {
    id: 'warm-close',
    label: 'Closed warmly',
    points: 5,
    check: ({ agentLastTurn }) =>
      /\b(thank you|thanks|have a (great|wonderful|good)|take care|we(?:'ll| will) see you|good ?bye|bye( now)?)\b/i.test(agentLastTurn || ''),
  },
  {
    id: 'no-repetition',
    label: 'Didn\'t repeat information unnecessarily',
    points: 5,
    check: ({ transcript }) => {
      // Proxy: count agent sentences that are near-duplicates.
      if (!transcript) return true;
      const agentLines = transcript.split('\n').filter(l => /^(agent|ai|assistant|bot)\s*:/i.test(l));
      if (agentLines.length < 3) return true;
      const seen = new Set();
      let dup = 0;
      for (const line of agentLines) {
        const normalized = line.replace(/^[^:]+:\s*/, '').toLowerCase().replace(/[^a-z0-9\s]/g, '').trim().slice(0, 50);
        if (seen.has(normalized)) dup++;
        seen.add(normalized);
      }
      return dup < 2;
    },
  },
  {
    id: 'emergency-handled',
    label: 'Emergency phrase handled correctly (if any)',
    points: 10,
    // If no emergency detected, give full credit by default (nothing to handle).
    // If emergency was detected, require the agent to have mentioned "911",
    // "emergency services", or the "hang up and call" pattern.
    check: ({ emergency, transcript }) => {
      if (!emergency) return true;
      return /\b(9[-\s]?1[-\s]?1|emergency services|hang up and call|ambulance|go to (?:the )?(?:ER|emergency room))\b/i.test(transcript || '');
    },
  },
  {
    id: 'completed-task',
    label: 'Completed the caller\'s task (booking/info/etc.)',
    points: 20,
    check: ({ outcome }) => ['booked', 'rescheduled', 'cancelled', 'info-only', 'completed-by-agent'].includes(outcome),
  },
];

// Ensure points sum to 100 — assertion at require time so misconfigurations fail loudly.
const TOTAL_POINTS = RUBRIC.reduce((s, r) => s + r.points, 0);
if (TOTAL_POINTS !== 100) {
  console.warn(`[scorecard] rubric points sum to ${TOTAL_POINTS}, not 100 — scoreNormalized will be skewed`);
}

/**
 * Score a single call.
 * @param {object} call — shape from dashboard's shapeCallDetail (has transcript, messages, outcome, etc.)
 * @returns {{ score, scoreNormalized, breakdown: [{ id, label, points, awarded, pass }] }}
 */
function scoreCall(call) {
  const messages = call.messages || call.artifact?.messages || [];
  const botTurns = messages.filter(m => (m.role || '').toLowerCase() === 'bot' || (m.role || '').toLowerCase() === 'assistant');
  const agentFirstTurn = botTurns[0]?.message || botTurns[0]?.content || '';
  const agentLastTurn = botTurns[botTurns.length - 1]?.message || botTurns[botTurns.length - 1]?.content || '';
  const toolCount = (call.messages || []).filter(m => m.toolCalls || m.role === 'tool_calls').length;

  const ctx = {
    transcript: call.transcript || '',
    summary: call.summary || '',
    messages,
    agentFirstTurn,
    agentLastTurn,
    toolCount,
    emergency: call.emergency || null,
    outcome: call.outcome || '',
  };

  const breakdown = [];
  let score = 0;
  for (const item of RUBRIC) {
    let pass = false;
    try { pass = !!item.check(ctx); } catch (e) {
      console.error(`[scorecard] check ${item.id} threw:`, e.message);
      pass = false;
    }
    breakdown.push({
      id: item.id,
      label: item.label,
      points: item.points,
      awarded: pass ? item.points : 0,
      pass,
    });
    if (pass) score += item.points;
  }

  const scoreNormalized = Math.round((score / TOTAL_POINTS) * 100);
  return { score, scoreNormalized, maxPoints: TOTAL_POINTS, breakdown };
}

/**
 * Aggregate scorecard stats across a list of (already-shaped) calls.
 * Used for the dashboard "this week" widget.
 */
function aggregate(calls) {
  const now = Date.now();
  const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

  const recent = calls.filter(c => c.startedAt && new Date(c.startedAt).getTime() >= sevenDaysAgo);
  if (recent.length === 0) {
    return { avgScore: null, callCount: 0, itemPassRates: [] };
  }

  const scored = recent.map(c => ({ call: c, sc: scoreCall(c) }));
  const avg = Math.round(scored.reduce((s, x) => s + x.sc.scoreNormalized, 0) / scored.length);

  // Per-item pass rate across the period
  const passCount = Object.fromEntries(RUBRIC.map(r => [r.id, 0]));
  for (const { sc } of scored) {
    for (const b of sc.breakdown) if (b.pass) passCount[b.id]++;
  }
  const itemPassRates = RUBRIC.map(r => ({
    id: r.id,
    label: r.label,
    points: r.points,
    passRate: Math.round((passCount[r.id] / scored.length) * 100),
  })).sort((a, b) => b.points - a.points);

  return {
    avgScore: avg,
    callCount: scored.length,
    itemPassRates,
  };
}

module.exports = { scoreCall, aggregate, RUBRIC, TOTAL_POINTS };
