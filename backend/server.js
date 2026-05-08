require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { startSheetPolling } = require('./sheetPoller');
const dashboard = require('./dashboard');
const liveCallState = require('./liveCallState');
const vapi = require('./vapi');
const emergency = require('./emergencyClassifier');
const callerMemory = require('./callerMemory');
const outbound = require('./outbound');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.json());

// Serve frontend static files
app.use(express.static(path.join(__dirname, '..', 'frontend')));

// Expose public config to frontend (never expose private API key)
app.get('/api/config', (req, res) => {
  res.json({
    vapiPublicKey: process.env.VAPI_PUBLIC_KEY,
    assistantId: process.env.VAPI_ASSISTANT_ID,
  });
});

// Mission Control dashboard API (Sprint 1)
dashboard.register(app);

// Live-call snapshot for dashboard bootstrapping.
app.get('/api/dashboard/live', (req, res) => {
  res.json({ active: liveCallState.getActive() });
});

// Single-call live detail (includes listenUrl + controlUrl if available).
app.get('/api/dashboard/live/:id', (req, res) => {
  const c = liveCallState.get(req.params.id);
  if (!c) return res.status(404).json({ error: 'call not found or ended' });
  res.json(c);
});

// Returning callers
app.get('/api/callers', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
  res.json({ callers: callerMemory.list(limit) });
});

app.get('/api/callers/lookup', (req, res) => {
  const rec = callerMemory.lookup({
    phone: req.query.phone,
    name: req.query.name,
    dob: req.query.dob,
  });
  if (!rec) return res.status(404).json({ error: 'not found' });
  res.json({ caller: rec, promptContext: callerMemory.promptContext(rec) });
});

app.post('/api/callers/:key/pin', express.json(), (req, res) => {
  const fact = (req.body || {}).fact;
  if (!fact) return res.status(400).json({ error: 'fact required in body' });
  const rec = callerMemory.pinFact(req.params.key, fact);
  if (!rec) return res.status(404).json({ error: 'caller not found' });
  res.json({ caller: rec });
});

app.delete('/api/callers/:key/pin', express.json(), (req, res) => {
  const fact = (req.body || {}).fact;
  if (!fact) return res.status(400).json({ error: 'fact required in body' });
  const rec = callerMemory.unpinFact(req.params.key, fact);
  if (!rec) return res.status(404).json({ error: 'caller not found' });
  res.json({ caller: rec });
});

// ─── Outbound calling ───
app.post('/api/outbound/call', async (req, res) => {
  try {
    const r = await outbound.createCallNow(req.body || {});
    res.json({ call: r });
  } catch (e) {
    console.error('[outbound] createNow error:', e.message);
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/outbound/scheduled', (req, res) => {
  res.json({ scheduled: outbound.listScheduled() });
});

app.post('/api/outbound/scheduled', (req, res) => {
  try {
    const entry = outbound.schedule(req.body || {});
    res.json({ scheduled: entry });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/outbound/scheduled/:id', (req, res) => {
  const entry = outbound.cancelScheduled(req.params.id);
  if (!entry) return res.status(404).json({ error: 'not found' });
  res.json({ scheduled: entry });
});

app.get('/api/outbound/templates', (req, res) => {
  res.json({ templates: Object.keys(outbound.TEMPLATES) });
});

// Proxy for Observer Mode control actions. Browser POSTs here, we forward to
// Vapi's controlUrl. This keeps the controlUrl server-side and bypasses any CORS
// oddities on the Vapi endpoint.
//
// Body: { type: 'say' | 'add-message' | 'control' | 'end-call' | 'transfer' | 'handoff', ...payload }
app.post('/api/dashboard/live/:id/control', express.json(), async (req, res) => {
  const c = liveCallState.get(req.params.id);
  if (!c) return res.status(404).json({ error: 'call not found or ended' });
  if (!c.controlUrl) return res.status(409).json({ error: 'controlUrl not available yet' });
  try {
    const r = await fetch(c.controlUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
    });
    const text = await r.text();
    if (!r.ok) return res.status(r.status).send(text || `vapi control failed (${r.status})`);
    res.type('application/json').send(text || '{}');
  } catch (e) {
    console.error('[control]', e.message);
    res.status(502).json({ error: e.message });
  }
});

// Vapi webhook endpoint
app.post('/webhook/vapi', (req, res) => {
  const { message } = req.body;
  if (!message) return res.status(200).json({});

  console.log('[webhook]', message.type);

  // Update in-memory live call state so the dashboard can reflect it.
  const liveCall = liveCallState.handleEvent(message);
  if (liveCall) {
    io.emit('live-call-update', liveCall);

    // First time we've seen this call and we don't have monitor URLs yet?
    // Fetch the call once from Vapi to populate listenUrl + controlUrl.
    if (!liveCall.listenUrl && !liveCall.monitorFetched) {
      liveCall.monitorFetched = true;
      vapi.getCall(liveCall.id).then(full => {
        if (full?.monitor?.listenUrl) liveCall.listenUrl = full.monitor.listenUrl;
        if (full?.monitor?.controlUrl) liveCall.controlUrl = full.monitor.controlUrl;
        if (full?.monitor) io.emit('live-call-update', liveCall);
      }).catch(err => {
        console.error('[webhook] monitor URL fetch failed:', err.message);
      });
    }

    // Emergency detection on user transcripts. Only fires once per call
    // (first match wins) — re-firing on every subsequent utterance would
    // spam the dashboard.
    if (!liveCall.flags?.emergency) {
      const hit = emergency.classifyTranscriptEvent(message);
      if (hit) {
        liveCallState.setFlag(liveCall.id, 'emergency', hit);
        console.log('[emergency]', liveCall.id, hit.category, '→', hit.phrase);
        io.emit('emergency-detected', { callId: liveCall.id, ...hit });
        io.emit('live-call-update', liveCall);
      }
    }

    // Returning-caller detection. Try to look up by phone at call start.
    // Runs once per call (guarded by the flag) and fires only on a match.
    if (!liveCall.flags?.returningCallerChecked) {
      liveCallState.setFlag(liveCall.id, 'returningCallerChecked', true);
      const phone = message.call?.customer?.number || message.customer?.number;
      if (phone) {
        const rec = callerMemory.lookup({ phone });
        if (rec && rec.callCount > 0) {
          liveCallState.setFlag(liveCall.id, 'returningCaller', {
            key: rec.key,
            knownName: rec.names[0]?.value || null,
            callCount: rec.callCount,
            lastSeenAt: rec.lastSeenAt,
            pinnedFacts: rec.pinnedFacts,
            allergies: rec.allergies,
          });
          console.log('[memory] returning caller:', rec.key, rec.callCount, 'past calls');
          io.emit('returning-caller', { callId: liveCall.id, caller: rec });
          io.emit('live-call-update', liveCall);
        }
      }
    }
  }

  switch (message.type) {
    case 'transcript':
      io.emit('transcript', {
        role: message.role,
        transcriptType: message.transcriptType,
        transcript: message.transcript,
      });
      break;

    case 'tool-calls':
      io.emit('tool-calls', {
        toolCallList: message.toolCallList || message.toolWithToolCallList,
      });
      res.status(200).json({ results: [] });
      return;

    case 'status-update':
      io.emit('status-update', { status: message.status });
      break;

    case 'end-of-call-report':
      io.emit('end-of-call-report', {
        summary: message.summary,
        transcript: message.transcript,
        recordingUrl: message.recordingUrl,
        endedReason: message.endedReason,
      });
      // Update long-term caller memory with whatever was captured.
      try {
        const rec = callerMemory.recordCallEnd({
          callId: message.call?.id,
          phone: message.customer?.number || message.call?.customer?.number,
          structuredData: message.analysis?.structuredData || message.artifact?.structuredData,
          summary: message.summary,
          outcome: message.endedReason,
          startedAt: message.call?.startedAt,
          durationS: message.call?.startedAt && message.call?.endedAt
            ? Math.round((new Date(message.call.endedAt) - new Date(message.call.startedAt))/1000)
            : null,
        });
        if (rec) console.log('[memory] upserted', rec.key, '→', rec.callCount, 'calls');
      } catch (e) {
        console.error('[memory] upsert failed:', e.message);
      }
      break;

    case 'speech-update':
      io.emit('speech-update', { status: message.status });
      break;

    case 'conversation-update':
      io.emit('conversation-update', { conversation: message.conversation });
      break;

    default:
      console.log('[webhook] unhandled type:', message.type);
  }

  res.status(200).json({});
});

// Socket.IO connection tracking
io.on('connection', (socket) => {
  console.log('[socket] client connected:', socket.id);
  socket.on('disconnect', () => console.log('[socket] disconnected:', socket.id));
});

// Start Google Sheets polling
startSheetPolling(io);

// Start outbound scheduler (ticks every 30s for due scheduled calls)
outbound.startScheduler();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
