# AI Receptionist

A clinical voice receptionist that doesn't sound like every other voice agent demo. Built around the idea that what sells voice AI to clinic owners isn't the call itself — it's the operations dashboard their staff would actually use on a busy Tuesday.

---

## What this is

A production-shaped voice receptionist for healthcare clinics. Patients call, an AI books their appointments. Operators watch it happen live from a Mission Control dashboard with ROI metrics, real-time audio observation, automatic intake form extraction, emergency phrase detection, QA scoring, and outbound calling.

| Layer | Tech |
|---|---|
| Voice | [Vapi](https://vapi.ai) (Layla voice, Deepgram Nova-3 transcriber, GPT-5.4 model) |
| Tools / orchestration | [n8n](https://n8n.io) MCP server exposing 7 workflow-tools (CRM lookup, register, schedule, reschedule, cancel, availability) |
| CRM | Google Sheets (read via service account impersonation — no key files) |
| Backend | Node.js + Express + Socket.IO |
| Frontend | Vanilla HTML/JS + Web Audio API for live PCM audio streaming |
| Public webhook | Cloudflare quick tunnel for local dev |

---

## What's different

Most voice agent demos look the same: a green call button on a webpage, a transcript that scrolls. Ninety seconds in, the prospect has mentally filed it under "chatbot but voice."

This one inverts that: **the dashboard is the demo**. The view from the future operator's chair is what makes voice AI go from novelty to infrastructure.

Specifically:

- **Observer Mode** — third-party live audio streaming via Vapi's `monitor.listenUrl` WebSocket. A clinic manager can listen in on any in-progress call from their browser, read the transcript scrolling in real time, see a per-turn reasoning timeline of every tool call the agent made, and watch a live cost meter tick up against a human-receptionist baseline. Few voice demos show this.
- **Live "Whisper to Agent"** — type a prompt during a call (`"ask about insurance"`) and the agent says it. Backed by Vapi's `controlUrl` `say` action, proxied through the backend.
- **Auto-extracted intake forms** — every call's transcript is post-processed by Vapi's `analysisPlan.structuredDataPlan` against a 17-field clinical schema. The patient's intake form is pre-filled by the time they hang up.
- **Emergency phrase detection** — a curated phrase list runs against every user transcript. If it fires, the dashboard goes red and tags the call permanently. Two independent layers: prompt-level for the caller, classifier-level for the operator.
- **Spell-confirm + DOB disambig** — the system prompt enforces letter-by-letter name confirmation before any CRM write, and DOB-based disambiguation when multiple records match. End-to-end normalization (lowercase + whitespace collapse for names, dash/space stripping for phones) across every n8n workflow that reads or writes the sheet.
- **Phone-keyed long-term memory** — every call ends with an upsert into a per-caller record (names seen, DOB, past call summaries, pinned facts). Returning callers detected at call start.
- **Outbound calling** — manual trigger UI plus a scheduler with four templates (appointment reminders, no-show callbacks, prescription refill check-ins, post-visit satisfaction surveys).
- **Local QA scorecards** — a 10-item regex/heuristic rubric that scores every historical call retroactively. Weekly average tile on the dashboard, per-call breakdown in the drawer.

---

## Quick start

### Prerequisites

| | Why |
|---|---|
| Node.js 20+ | Backend runtime; Web Audio in dashboard needs no Node |
| `gcloud` CLI | Backend authenticates to Sheets via Application Default Credentials |
| A Vapi account with one assistant + one phone number | The voice layer |
| An n8n workspace with the 7 workflows imported | Tool execution backend (see [Voice agent](#voice-agent) below) |
| A Google Sheet shared with a service account | The CRM facade |
| `cloudflared` (for local dev) | Public tunnel so Vapi webhooks can reach `localhost` |

### Setup

1. **Clone and install:**
   ```bash
   git clone <this-repo>
   cd ai-receptionist
   npm install
   ```

2. **Copy `.env.example` to `.env` and fill it in:**
   ```bash
   cp .env.example .env
   ```
   Required values:
   - `VAPI_API_KEY` — private server key, from `dashboard.vapi.ai` → Org Settings → API Keys
   - `VAPI_PUBLIC_KEY` — public browser key (same page)
   - `VAPI_ASSISTANT_ID` — the assistant id
   - `VAPI_PHONE_NUMBER_ID` — only if you want outbound calls
   - `GOOGLE_SHEET_ID` — the long string in your sheet's URL between `/d/` and `/edit`
   - `GOOGLE_SERVICE_ACCOUNT_EMAIL` — the SA the backend impersonates
   - `SHEET_TAB_NAME` — usually `Sheet1` (or the locale default, e.g. `الورقة1`)

3. **Authenticate to Google Cloud (one-time):**
   ```bash
   gcloud auth application-default login
   ```
   The backend uses your ADC to mint a token for the service account via the IAM Credentials API. You need `roles/iam.serviceAccountTokenCreator` on the SA. **Important:** Google Workspace orgs with reauth policies will require you to re-run this every few hours during local dev. See `PRODUCTION-TODO.md` P0 #1 for the production fix (run the backend AS the SA on Cloud Run).

4. **Share the Google Sheet with the service account email** (Viewer is enough; the backend uses readonly scope).

5. **Start the server:**
   ```bash
   npm run dev
   ```
   Defaults to port 3000. Override with `PORT=3001 npm run dev`.

6. **(Optional) Public tunnel for Vapi webhooks:**
   ```bash
   cloudflared tunnel --url http://localhost:3000
   ```
   Take the `https://*.trycloudflare.com` URL and PATCH it onto your Vapi assistant's `server.url`:
   ```bash
   curl -X PATCH "https://api.vapi.ai/assistant/$VAPI_ASSISTANT_ID" \
     -H "Authorization: Bearer $VAPI_API_KEY" \
     -H "Content-Type: application/json" \
     -d '{"server": {"url": "https://YOUR-TUNNEL.trycloudflare.com/webhook/vapi", "timeoutSeconds": 20}}'
   ```

7. **Open the URLs:**
   - Demo page (caller experience): `http://localhost:3000/demo_page.html`
   - Mission Control dashboard: `http://localhost:3000/dashboard.html`

---

## Architecture

```
                   ┌──────────────────────────┐
                   │   Caller (browser mic    │
                   │   or phone number)       │
                   └────────────┬─────────────┘
                                │
                                ▼
                ┌──────────────────────────────┐
                │            Vapi               │
                │  (Layla TTS + Deepgram STT +  │
                │   GPT-5.4 + spell-confirm     │
                │   system prompt)              │
                └──┬─────────────┬──────────────┘
                   │             │
       webhook events            tool calls (MCP protocol)
                   │             │
                   ▼             ▼
        ┌──────────────┐   ┌──────────────────────┐
        │   This       │   │ n8n MCP Server       │
        │   Backend    │   │  - Patient Lookup    │
        │   (Node +    │   │  - Register New      │
        │   Express +  │   │  - Schedule          │
        │   Socket.IO) │   │  - Reschedule        │
        │              │   │  - Cancel            │
        │              │   │  - Calendar Avail    │
        │              │   │  - Look Up Appt      │
        └──┬───────────┘   └────────┬─────────────┘
           │                        │
           │                        ▼
           │              ┌──────────────────┐
           │              │  Google Sheet    │
           │◄─────────────│   (CRM facade)   │
           │  poll 3s     └──────────────────┘
           │                        ▲
           │                        │ Google Calendar
           │                        │ event ops
           │                  ┌──────────────────┐
           │                  │  Google Calendar  │
           │                  └──────────────────┘
           ▼
   ┌──────────────────┐
   │  Mission Control │
   │  Dashboard       │
   │  (Socket.IO →    │
   │  live updates;   │
   │  Vapi monitor.   │
   │  listenUrl WSS → │
   │  live audio in   │
   │  Web Audio API)  │
   └──────────────────┘
```

The clean part: **all state on this side is in memory or file-backed JSON**. No databases. The SA impersonation gives the backend Sheet access without a private key file. Cloudflared handles public reachability for webhooks during dev.

---

## Mission Control dashboard

### Always-on widgets
- **ROI banner** — month-to-date Vapi cost vs. human-receptionist equivalent (`$0.42/min` baseline; configurable via `HUMAN_RECEPTIONIST_USD_PER_MIN`).
- **Outcome donut** — last 500 calls grouped by outcome (booked / rescheduled / cancelled / info-only / hung-up / silence-timeout / error).
- **Deflection rate tile** — % of calls handled end-to-end without a human.
- **QA score (7d) tile** — average score across the last 7 days using a 10-item rubric (greeting, name spelling, tool use, readback, no-interrupt, warm close, etc.).
- **Call log table** with outcome filter chips. Click a row → slide-out drawer.

### Drawer (per-call detail)
- Emergency banner if the classifier fired
- Summary + LLM success-evaluation
- Stereo recording (caller and agent on separate channels) with native browser playback
- Full transcript
- **Auto-extracted intake form** — 17 fields including name, DOB, phone, email, reason, symptoms, allergies, medications, urgency, follow-up flag
- QA scorecard with per-item pass/fail breakdown
- Cost breakdown (STT + LLM + TTS + transport + Vapi platform, itemized)

### Live call
- Pulsing "Call in progress" banner appears on `status-update` webhook
- "Observe live" button → full-screen overlay:
  - Live audio player (Vapi's `monitor.listenUrl` PCM stream → Web Audio API at 16 kHz)
  - Live transcript scrolling
  - Live reasoning timeline — each transcript turn, tool call (with args), and status update plotted by timestamp
  - Live cost meter ticking up vs. human cost per minute
  - **Whisper to agent** input — text → Vapi's `controlUrl` `say` action
  - **End call** button → `controlUrl` `end-call`

### Outbound panel
- Manual trigger form: phone number + template (Appointment Reminder / No-Show Callback / Prescription Refill / Satisfaction Survey / Custom) + Call Now button
- Schedule-for-later form with datetime picker
- Scheduled queue with status badges (pending / triggered / failed / cancelled)
- Backend scheduler ticks every 30s and dials due calls via Vapi's `POST /call`

---

## Voice agent

The agent's CRM operations are exposed as an MCP server hosted in n8n. Each tool is a separate workflow. The Vapi assistant's `tools` config points at an MCP-type tool whose URL is the n8n MCP endpoint. Vapi discovers the available sub-tools at call time.

| Workflow | Trigger inputs | What it does |
|---|---|---|
| **CRM Tools - Look Up Client** | `ClientName`, `PhoneNumber` | Read sheet by normalized name OR phone, branch on found/not-found |
| **CRM Tool - Register New Patient** | `PatientName`, `DateOfBirth`, `PhoneNumber`, `Type`, `AttendingPhysician`, `Notes`, `FollowUpRequired` | Generate next Patient ID, write normalized row |
| **Look Up Patient Appointment** | `PatientName`, `PhoneNumber`, `timeMin`, `timeMax` | Read sheet by normalized name OR phone (returns all matches) |
| **Appointment Tool - Look Up Calendar Availability** | `timeMin`, `timeMax` | Query Google Calendar for free slots |
| **Appointment Tool - Schedule New Appointment** | `startTime`, `endTime`, `ClientName`, `Summary`, `ServiceType` | Create calendar event + update sheet (matched by normalized name) |
| **Appointment Tool - Reschedule Appointment** | `ClientName`, `eventId`, `newStartTime`, `Summary`, `newEndTime` | Update calendar event + update sheet |
| **Appointment Tool - Cancel Appointment** | `ClientName`, `EventID` | Delete calendar event + mark row Cancelled |

Every workflow that reads or writes the `Name` column applies the same normalization the writer applies — lowercase + trim + collapse whitespace. Phone fields strip dashes and whitespace. Without this, `"Asmaa Hadir"` written by Register would never match `"asmaa hadir"` looked up by Schedule.

The system prompt (in `assistant_config.json`) enforces:
- Letter-by-letter spell confirmation before any CRM write
- DOB disambiguation when multiple records match a name
- One-additional-identifier escalation when DOB alone doesn't disambiguate
- Same spell-confirm flow for new-patient registration

---

## API endpoints

### Public (frontend uses these)
| Method | Path | Description |
|---|---|---|
| GET | `/api/config` | Returns `{ vapiPublicKey, assistantId }` for the demo page |
| GET | `/demo_page.html` | The caller-facing demo page |
| GET | `/dashboard.html` | The Mission Control dashboard |

### Vapi webhook
| Method | Path | Description |
|---|---|---|
| POST | `/webhook/vapi` | Receives `transcript`, `tool-calls`, `status-update`, `speech-update`, `conversation-update`, `end-of-call-report` events |

### Dashboard data
| Method | Path | Description |
|---|---|---|
| GET | `/api/dashboard/calls?limit=N` | List shaped historical calls |
| GET | `/api/dashboard/calls/:id` | Full call detail (transcript, recording, scorecard, structured data, cost breakdown) |
| GET | `/api/dashboard/stats` | Aggregates: ROI, outcome donut, deflection rate, QA average |
| GET | `/api/dashboard/live` | Currently in-progress calls (in-memory) |
| GET | `/api/dashboard/live/:id` | Single in-progress call detail (with `listenUrl` and `controlUrl`) |
| POST | `/api/dashboard/live/:id/control` | Proxy for Vapi's `controlUrl` (say / end-call / transfer / etc.) |

### Caller memory
| Method | Path | Description |
|---|---|---|
| GET | `/api/callers?limit=N` | List of all known callers, most-recently-seen first |
| GET | `/api/callers/lookup?phone=…&name=…&dob=…` | Find a caller record + prompt-ready context string |
| POST | `/api/callers/:key/pin` | Pin a fact (e.g. allergy) to a caller's record |
| DELETE | `/api/callers/:key/pin` | Remove a pinned fact |

### Outbound calling
| Method | Path | Description |
|---|---|---|
| POST | `/api/outbound/call` | Trigger an outbound call immediately |
| GET | `/api/outbound/scheduled` | List scheduled calls |
| POST | `/api/outbound/scheduled` | Schedule a future call |
| DELETE | `/api/outbound/scheduled/:id` | Cancel a pending scheduled call |
| GET | `/api/outbound/templates` | Available templates: `appointment-reminder`, `no-show-callback`, `prescription-refill`, `satisfaction-survey`, `custom` |

---

## Project structure

```
.
├── backend/
│   ├── server.js               Express + Socket.IO bootstrap, webhook router,
│   │                           /api/* endpoint registration
│   ├── vapi.js                 Vapi REST client (auth, listCalls, getCall, patchAssistant,
│   │                           createCall, etc.)
│   ├── dashboard.js            Dashboard API handlers — call shaping, outcome
│   │                           classification, ROI aggregation
│   ├── liveCallState.js        In-memory tracker of in-progress calls; updated by
│   │                           webhook events; listenUrl/controlUrl cache
│   ├── sheetPoller.js          3-second-tick poller for the CRM sheet; SA impersonation
│   │                           via google-auth-library Impersonated client; row-update
│   │                           detection (not just append-detection)
│   ├── emergencyClassifier.js  Phrase-list classifier with severity + category metadata
│   ├── intakeSchema.js         17-field JSON schema fed to Vapi's analysisPlan.
│   │                           structuredDataPlan for post-call extraction
│   ├── scorecard.js            Local QA rubric — 10 items, regex + heuristic checks,
│   │                           runs retroactively on history
│   ├── callerMemory.js         Phone-keyed JSON store at ~/.config/ai-receptionist/.
│   │                           Upsert on end-of-call. Returning-caller detection.
│   └── outbound.js             Outbound call creation, scheduler, template library
├── frontend/
│   ├── demo_page.html          Caller-facing page with Vapi Web SDK browser-mic call
│   │                           and live sheet panel
│   └── dashboard.html          Mission Control dashboard — vanilla JS, Socket.IO,
│                               Web Audio API for PCM playback, slide-out drawer,
│                               Observer Mode overlay
├── assistant_config.json       Snapshot of the Vapi assistant config (system prompt
│                               with spell-confirm + DOB-disambig rules, voice, model,
│                               transcriber, analysisPlan)
├── .mcp.json                   Vapi documentation MCP server config (loaded by Claude
│                               Code when working in this repo)
├── .env.example                Template — copy to .env and fill in
├── package.json                Express, Socket.IO, googleapis, dotenv
└── README.md                   This file
```

State that lives **outside** the repo (intentional — never committed):

- `~/.config/ai-receptionist/caller-memory.json` — phone-keyed long-term memory
- `~/.config/ai-receptionist/outbound-scheduled.json` — scheduled outbound queue
- `~/.config/gcloud/application_default_credentials.json` — your local ADC (used to impersonate the SA)

---

## Local development

```bash
# Start the server with auto-restart on file changes
npm run dev

# Start in production mode (no auto-restart)
npm start

# Tail logs
tail -f /tmp/receptionist-server.log     # if running via nohup
```

### When the dashboard's "Google Sheet — Live" panel goes red

The error message tells you what's wrong:
- `Google reauth required` → run `gcloud auth application-default login` again. Workspace orgs with session reauth policies require this every few hours.
- `Permission denied` → the sheet isn't shared with the SA, or the SA lacks `spreadsheets.readonly` scope.
- `Sheet tab name mismatch` → check `SHEET_TAB_NAME` in `.env`. Defaults vary by locale (`Sheet1` in English, `الورقة1` in Arabic).

### When live calls don't reach the backend

The Vapi assistant's `server.url` must point at a publicly reachable URL. Cloudflared quick tunnels rotate URLs on every restart, so you'll need to PATCH the assistant config each time you restart cloudflared. See step 6 of [Setup](#setup).

---

## Production deployment

This repo is demo-shaped, not production-shaped. The key gaps to close before signing a real pilot are tracked in `PRODUCTION-TODO.md` (also gitignored by default — uncomment it in `.gitignore` to share with a team). Highlights:

- **Backend should run AS the service account** on a runtime that supports it (Cloud Run, GCE) instead of impersonating from local user ADC. Kills the reauth issue permanently.
- **Stable HTTPS domain** for Vapi webhooks instead of cloudflared quick tunnels (URLs rotate).
- **Auth on the dashboard.** Anyone reaching `/dashboard.html` today sees every call's PHI.
- **Proxy the `listenUrl`** through the backend so the Vapi WSS URL never leaks to the client.
- **HIPAA setup**: BAAs with Vapi + Anthropic, encrypted DB instead of Sheet, recording retention policy, dashboard access audit log.
- **Multi-tenant isolation** for selling to multiple clinics.
- **Move in-memory state** (`liveCallState`, caller memory cache) to Redis or Firestore once horizontally scaled.
- **Replace polling scheduler** with Cloud Tasks / BullMQ once outbound volume justifies it.

Rough estimate: 5-8 engineer-days for the P0 fixes; another week for P1 when a second pilot shows up.

---

## Architectural decisions

The project's "why this, not that" decisions are documented in a separate engineering-knowledge repo as a case study, including:

- Why the dashboard shares the Express backend instead of being a separate React app
- Why local QA scorecards beat Vapi's official scorecard system for this use case
- Why phone-keyed JSON memory beats graph/vector for the demo phase
- Why the outbound scheduler is a polling loop, not a queue, until volume justifies otherwise
- Why emergency detection is observability, not a safety mechanism (the system prompt is the safety mechanism)

The summary: every external state store is one file, behind a 3-function module interface. The whole stack is swappable without touching the rest of the app. Premature infrastructure is the fastest way to ship nothing.

---

## License

[Your choice — MIT, Apache-2, proprietary, etc.]

---

## Acknowledgements

Voice infrastructure by [Vapi](https://vapi.ai). Speech-to-text by [Deepgram](https://deepgram.com). Tool orchestration by [n8n](https://n8n.io). Public tunneling by [Cloudflare](https://www.cloudflare.com/products/tunnel/).
# Clina-Receptionist
