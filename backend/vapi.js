/**
 * Vapi API client wrapper.
 * Centralizes all api.vapi.ai calls so the rest of the backend stays clean and
 * so we have one place to handle auth, retries, errors, and response shaping.
 *
 * Usage:
 *   const vapi = require('./vapi');
 *   const calls = await vapi.listCalls({ limit: 50 });
 *   const call  = await vapi.getCall(callId);
 */

const BASE_URL = 'https://api.vapi.ai';

function authHeaders() {
  const key = process.env.VAPI_API_KEY;
  if (!key) throw new Error('VAPI_API_KEY is not set in the environment');
  return {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };
}

async function request(method, path, body) {
  const url = `${BASE_URL}${path}`;
  const opts = { method, headers: authHeaders() };
  if (body !== undefined) opts.body = JSON.stringify(body);

  const res = await fetch(url, opts);
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }

  if (!res.ok) {
    const msg = (json && (json.message || json.error)) || `Vapi ${method} ${path} failed (${res.status})`;
    const err = new Error(Array.isArray(msg) ? msg.join('; ') : msg);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

async function listCalls({ assistantId, limit = 100, createdAtGt, createdAtLt } = {}) {
  const params = new URLSearchParams();
  if (assistantId) params.set('assistantId', assistantId);
  if (limit) params.set('limit', String(limit));
  if (createdAtGt) params.set('createdAtGt', createdAtGt);
  if (createdAtLt) params.set('createdAtLt', createdAtLt);
  const qs = params.toString();
  return request('GET', `/call${qs ? '?' + qs : ''}`);
}

async function getCall(callId) {
  return request('GET', `/call/${callId}`);
}

async function getAssistant(assistantId) {
  return request('GET', `/assistant/${assistantId}`);
}

async function patchAssistant(assistantId, patch) {
  return request('PATCH', `/assistant/${assistantId}`, patch);
}

async function listPhoneNumbers() {
  return request('GET', '/phone-number');
}

async function createCall({ assistantId, phoneNumberId, customer }) {
  return request('POST', '/call', { assistantId, phoneNumberId, customer });
}

module.exports = {
  BASE_URL,
  request,
  listCalls,
  getCall,
  getAssistant,
  patchAssistant,
  listPhoneNumbers,
  createCall,
};
