/**
 * In-memory tracker of currently-in-progress Vapi calls.
 *
 * Updated from Vapi webhook events (status-update, end-of-call-report, transcript,
 * tool-calls, speech-update) so the dashboard can show live state without polling
 * Vapi for every active call.
 *
 * This is intentionally simple — a Map keyed by call id. Calls that haven't seen
 * a webhook event in 10 minutes are garbage-collected on access.
 *
 * If we horizontally scale the backend later, this becomes Redis. For now, single
 * process is fine since the webhook endpoint is the sole writer.
 */

const STALE_MS = 10 * 60 * 1000;

const calls = new Map();

function touch(callId) {
  let c = calls.get(callId);
  if (!c) {
    c = {
      id: callId,
      startedAt: null,
      lastUpdateAt: Date.now(),
      status: 'unknown',
      transcript: [],          // [{role, type, text, ts}]
      toolCalls: [],           // [{name, args, result, ts}]
      speechStatus: 'idle',    // 'agent-speaking' | 'user-speaking' | 'idle'
      summary: null,
      endedReason: null,
      endedAt: null,
      flags: {},               // {emergency: true, ...} — set by classifiers
      liveCost: 0,             // estimated running cost (USD)
      listenUrl: null,         // WSS URL for audio observer (set once per call)
      controlUrl: null,        // HTTPS URL for live control actions
      monitorFetched: false,   // prevents duplicate fetches
    };
    calls.set(callId, c);
  }
  c.lastUpdateAt = Date.now();
  return c;
}

function handleEvent(msg) {
  if (!msg || !msg.call || !msg.call.id) return null;
  const c = touch(msg.call.id);

  // Monitor URLs may ride along on the webhook payload. If they do, cache them;
  // otherwise an async fetch is kicked off by the caller (server.js) on first touch.
  if (msg.call.monitor?.listenUrl && !c.listenUrl) c.listenUrl = msg.call.monitor.listenUrl;
  if (msg.call.monitor?.controlUrl && !c.controlUrl) c.controlUrl = msg.call.monitor.controlUrl;

  switch (msg.type) {
    case 'status-update':
      c.status = msg.status || c.status;
      if (msg.status === 'in-progress' && !c.startedAt) c.startedAt = new Date().toISOString();
      if (msg.status === 'ended') c.endedAt = new Date().toISOString();
      break;

    case 'transcript':
      // Only push final transcripts; partials update the last entry in-place on the
      // client side. We keep the tail bounded so memory doesn't grow unboundedly.
      if (msg.transcriptType === 'final') {
        c.transcript.push({
          role: msg.role,
          type: 'final',
          text: msg.transcript,
          ts: Date.now(),
        });
        if (c.transcript.length > 200) c.transcript.splice(0, c.transcript.length - 200);
      }
      break;

    case 'tool-calls': {
      const list = msg.toolCallList || msg.toolWithToolCallList || [];
      for (const t of list) {
        const name = t.function?.name || t.toolCall?.function?.name || t.type || 'tool';
        const args = t.function?.arguments || t.toolCall?.function?.arguments || null;
        c.toolCalls.push({ name, args, result: null, ts: Date.now() });
        if (c.toolCalls.length > 50) c.toolCalls.splice(0, c.toolCalls.length - 50);
      }
      break;
    }

    case 'speech-update':
      if (msg.status === 'started') {
        c.speechStatus = msg.role === 'assistant' ? 'agent-speaking' : 'user-speaking';
      } else if (msg.status === 'stopped') {
        c.speechStatus = 'idle';
      }
      break;

    case 'conversation-update':
      // Keep a short conversation snapshot for the reasoning timeline reconciliation.
      if (msg.conversation) c.conversation = msg.conversation.slice(-30);
      break;

    case 'end-of-call-report':
      c.status = 'ended';
      c.endedAt = new Date().toISOString();
      c.summary = msg.summary || c.summary;
      c.endedReason = msg.endedReason || c.endedReason;
      c.recordingUrl = msg.recordingUrl || c.recordingUrl;
      break;
  }

  return c;
}

function getActive() {
  gc();
  return Array.from(calls.values()).filter(c => c.status !== 'ended' && !c.endedAt);
}

function getAll() {
  gc();
  return Array.from(calls.values());
}

function get(callId) {
  return calls.get(callId) || null;
}

function setFlag(callId, key, value) {
  const c = touch(callId);
  c.flags[key] = value;
  return c;
}

function remove(callId) {
  calls.delete(callId);
}

function gc() {
  const now = Date.now();
  for (const [id, c] of calls.entries()) {
    if (c.status === 'ended' && (now - c.lastUpdateAt) > 5 * 60 * 1000) {
      calls.delete(id); // keep ended calls for 5 min then drop
    } else if ((now - c.lastUpdateAt) > STALE_MS) {
      calls.delete(id);
    }
  }
}

module.exports = { touch, handleEvent, get, getAll, getActive, setFlag, remove };
