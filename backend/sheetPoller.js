const { google } = require('googleapis');
const { GoogleAuth, Impersonated } = require('google-auth-library');

const SCOPES = ['https://www.googleapis.com/auth/spreadsheets.readonly'];

let lastRowCount = 0;
let cachedHeaders = [];
let cachedRows = [];
let cachedSheetsClient = null;
let lastErrorMessage = null;
let lastErrorLoggedAt = 0;

async function getSheetsClient() {
  if (cachedSheetsClient) return cachedSheetsClient;

  const targetPrincipal = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const sourceAuth = new GoogleAuth();
  const sourceClient = await sourceAuth.getClient();

  // Impersonate the service account using the caller's ADC credentials.
  // Requires the caller to hold roles/iam.serviceAccountTokenCreator on the SA.
  // No private key file is needed — tokens are minted on demand via IAM Credentials API.
  const targetClient = new Impersonated({
    sourceClient,
    targetPrincipal,
    lifetime: 3600,
    delegates: [],
    targetScopes: SCOPES,
  });

  cachedSheetsClient = google.sheets({ version: 'v4', auth: targetClient });
  return cachedSheetsClient;
}

async function fetchSheetData() {
  const sheets = await getSheetsClient();
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.GOOGLE_SHEET_ID,
    range: process.env.SHEET_TAB_NAME || 'Sheet1',
  });
  return response.data.values || [];
}

function startSheetPolling(io) {
  if (!process.env.GOOGLE_SHEET_ID || !process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL) {
    console.log('[sheets] Google Sheets credentials not configured — polling disabled');
    return;
  }

  const POLL_INTERVAL = 3000;

  async function poll() {
    try {
      const rows = await fetchSheetData();
      // Success — clear any prior error state and notify clients if it was set.
      if (lastErrorMessage) {
        lastErrorMessage = null;
        io.emit('sheet-error-cleared');
      }
      if (rows.length === 0) return;

      const headers = rows[0];
      const dataRows = rows.slice(1);

      // First poll — send full state
      if (lastRowCount === 0 && dataRows.length > 0) {
        cachedHeaders = headers;
        cachedRows = dataRows.map(r => [...r]); // deep-copy so later mutations don't alias
        io.emit('sheet-init', { headers, rows: dataRows });
        lastRowCount = dataRows.length;
        return;
      }

      // Detect new rows appended at the bottom.
      if (dataRows.length > lastRowCount) {
        const newRows = dataRows.slice(lastRowCount);
        newRows.forEach((row, i) => {
          io.emit('sheet-new-row', {
            headers,
            rawRow: row,
            rowIndex: lastRowCount + i, // zero-based data-row index
          });
        });
      }

      // Detect updates to existing rows (same index, different cell values).
      // This catches the common "insert then update" flow where one tool creates
      // the row and another tool later fills in details like appointment date.
      const compareUpTo = Math.min(lastRowCount, dataRows.length);
      for (let i = 0; i < compareUpTo; i++) {
        const oldRow = cachedRows[i] || [];
        const newRow = dataRows[i] || [];
        if (!rowsEqual(oldRow, newRow)) {
          io.emit('sheet-row-updated', {
            headers,
            rawRow: newRow,
            rowIndex: i,
          });
        }
      }

      lastRowCount = dataRows.length;
      cachedHeaders = headers;
      cachedRows = dataRows.map(r => [...r]);
    } catch (err) {
      // Reset the cached client so the next poll re-authenticates.
      cachedSheetsClient = null;

      const msg = friendlyError(err);
      const isNew = msg !== lastErrorMessage;
      const now = Date.now();
      // Log on state change or every 60s to avoid flooding the console.
      if (isNew || now - lastErrorLoggedAt > 60000) {
        console.error('[sheets] polling error:', msg);
        lastErrorLoggedAt = now;
      }
      lastErrorMessage = msg;
      io.emit('sheet-error', { message: msg });
    }
  }

  function rowsEqual(a, b) {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      if ((a[i] ?? '') !== (b[i] ?? '')) return false;
    }
    return true;
  }

  function friendlyError(err) {
    const raw = err.message || String(err);
    if (raw.includes('invalid_rapt')) {
      return 'Google reauth required — run `gcloud auth application-default login` locally to refresh the session.';
    }
    if (raw.includes('invalid_grant')) {
      return 'Google credentials expired — run `gcloud auth application-default login`.';
    }
    if (raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
      return 'Permission denied — ensure the sheet is shared with the service account or the SA has spreadsheets.readonly scope.';
    }
    if (raw.includes('Unable to parse range')) {
      return 'Sheet tab name mismatch — check SHEET_TAB_NAME in .env against the actual tab name.';
    }
    return raw.slice(0, 240);
  }

  poll();
  setInterval(poll, POLL_INTERVAL);

  // Send current state to newly connected clients
  io.on('connection', (socket) => {
    if (cachedRows.length > 0) {
      socket.emit('sheet-init', { headers: cachedHeaders, rows: cachedRows });
    }
    if (lastErrorMessage) {
      socket.emit('sheet-error', { message: lastErrorMessage });
    }
  });
}

module.exports = { startSheetPolling };
