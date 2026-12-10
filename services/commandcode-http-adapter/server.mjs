import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { readFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { HttpAdapterError, MODEL, MAX_BODY_BYTES, validateRequest } from './protocol.mjs';
import { requestUpstream } from './upstream.mjs';
import { createQuotaCache, quotaCooldown } from './quota.mjs';

export function readSettings(file) {
  const s = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (s.productionMaxRequestsPerDay === undefined) s.productionMaxRequestsPerDay = 0;
  s.thinkingTimeoutMs ??= 60_000;
  if (!s.token || s.token.length < 32 || !s.evalToken || s.evalToken.length < 32 || s.token === s.evalToken) throw Error('Distinct local credentials are required');
  for (const key of ['ledger', 'credentialFile', 'evalCredentialFile', 'workDir']) if (!path.isAbsolute(s[key] || '')) throw Error(`Absolute ${key} required`);
  for (const [key, min, max] of [['port', 1024, 65535], ['maxRequests', 0, 10000], ['productionMaxRequestsPerDay', 0, 10000], ['timeoutMs', 1000, 30000], ['thinkingTimeoutMs', 1000, 90000], ['idleMs', 1000, 15000], ['maxInflight', 1, 2]]) {
    if (key === 'productionMaxRequestsPerDay' && s[key] === null) continue;
    if (!Number.isSafeInteger(s[key]) || s[key] < min || s[key] > max) throw Error(`Invalid ${key}`);
  }
  return s;
}
const authorized = (value, expected) => {
  const a = Buffer.from(String(value || '')), b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
};
const json = (res, status, value) => {
  if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); }
};

export function createHttpAdapter({ settings, upstream = requestUpstream, now = () => new Date(), quotaFetchImpl }) {
  mkdirSync(path.dirname(settings.ledger), { recursive: true });
  let attempts = 0, evaluationAttempts = 0, active = 0;
  const waiting = [];
  const dispatch = () => {
    while (active < settings.maxInflight && waiting.length) {
      const foreground = waiting.findIndex(entry => entry.priority === 'foreground');
      // Background jobs run one at a time, only when no reply is in flight.
      // With the production two-slot limit this always reserves a reply slot.
      if (foreground < 0 && active > 0) break;
      waiting.splice(foreground < 0 ? 0 : foreground, 1)[0].start();
    }
  };
  const acquire = (signal, priority) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new HttpAdapterError(499, 'client_cancelled'));
    if (waiting.length >= 128) return reject(new HttpAdapterError(503, 'adapter_busy'));
    const entry = { priority, start() { signal.removeEventListener('abort', abort); active++; resolve(); } };
    const abort = () => { const i = waiting.indexOf(entry); if (i >= 0) waiting.splice(i, 1); reject(new HttpAdapterError(499, 'client_cancelled')); dispatch(); };
    signal.addEventListener('abort', abort, { once: true }); waiting.push(entry); dispatch();
  });
  const release = () => { active--; dispatch(); };
  const productionDays = new Map(), day = () => now().toISOString().slice(0, 10);
  if (existsSync(settings.ledger)) for (const line of readFileSync(settings.ledger, 'utf8').split('\n').filter(Boolean)) {
    const row = JSON.parse(line);
    if (row.kind === 'start') {
      attempts++;
      if (row.credentialKind === 'adapter') {
        const date = row.at.slice(0, 10); productionDays.set(date, (productionDays.get(date) || 0) + 1);
      } else evaluationAttempts++;
    }
  }
  const record = entry => appendFileSync(settings.ledger, JSON.stringify({ at: now().toISOString(), ...entry }) + '\n');
  const credential = isEval => { try { return readFileSync(isEval ? settings.evalCredentialFile : settings.credentialFile, 'utf8').trim(); } catch { return ''; } };
  const credentialReady = isEval => Boolean(credential(isEval)) && credential(true) !== credential(false);
  const accountQuota = createQuotaCache({ credential: () => credential(false), fetchImpl: quotaFetchImpl, now: () => now().getTime() });
  const budgetReady = isEval => isEval ? evaluationAttempts < settings.maxRequests
    : settings.productionMaxRequestsPerDay === null || (productionDays.get(day()) || 0) < (settings.productionMaxRequestsPerDay ?? 0);
  const ready = isEval => credentialReady(isEval) && budgetReady(isEval);
  const state = () => ({ transport: 'http', model: MODEL, ready: ready(false), evaluationReady: ready(true),
    credentialsPresent: Boolean(credential(false)), evaluationCredentialsPresent: Boolean(credential(true)),
    maxRequests: settings.maxRequests, attempts, active, maxInflight: settings.maxInflight,
    waiting: waiting.length, waitingReplies: waiting.filter(entry => entry.priority === 'foreground').length,
    evaluationAttempts, productionMaxRequestsPerDay: settings.productionMaxRequestsPerDay === null ? null : settings.productionMaxRequestsPerDay ?? 0,
    productionDayUtc: day(), productionAttemptsToday: productionDays.get(day()) || 0,
    timeoutMs: settings.timeoutMs, idleMs: settings.idleMs, retries: 0,
    capabilities: { text: true, tools: true, images: true, streaming: false, thinking: ['off', 'medium'], toolChoice: ['auto', 'none'] } });
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    let id, usage = null, metrics = null, reserved = false, isEval = false;
    try {
      if (req.method === 'GET' && req.url === '/healthz') return json(res, 200, { ok: true, service: 'commandcode-http-adapter' });
      isEval = authorized(req.headers.authorization, settings.evalToken);
      if (!isEval && !authorized(req.headers.authorization, settings.token)) throw new HttpAdapterError(401, 'unauthorized');
      if (req.method === 'GET' && req.url === '/status') return json(res, 200, state());
      if (req.method === 'GET' && ['/quota', '/quota?refresh=1'].includes(req.url)) {
        if (isEval) throw new HttpAdapterError(403, 'production_credential_required');
        const quota = await accountQuota({ force: req.url === '/quota?refresh=1' });
        const used = productionDays.get(day()) || 0, cap = settings.productionMaxRequestsPerDay === null ? null : settings.productionMaxRequestsPerDay ?? 0;
        return json(res, 200, { ...quota, localDaily: { used, cap, remaining: cap === null ? null : Math.max(0, cap - used),
          resetAt: Date.parse(`${day()}T00:00:00Z`) + 86400_000, timezone: 'UTC', scope: 'bot-production', unit: 'requests' } });
      }
      if (req.method === 'GET' && req.url === '/v1/models') return json(res, 200, { object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'local-http-adapter' }] });
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') throw new HttpAdapterError(404, 'not_found');
      let size = 0; const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) throw new HttpAdapterError(413, 'body_too_large');
        chunks.push(chunk);
      }
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpAdapterError(400, 'invalid_json'); }
      validateRequest(body);
      if (controller.signal.aborted) throw new HttpAdapterError(499, 'client_cancelled');
      if (!credentialReady(isEval)) throw new HttpAdapterError(503, 'adapter_credentials_unavailable');
      const priority = req.headers['x-longtu-priority'] === 'background' ? 'background' : 'foreground';
      await acquire(controller.signal, priority); reserved = true;
      if (!budgetReady(isEval)) {
        const error = new HttpAdapterError(isEval ? 503 : 429, isEval ? 'evaluation_request_budget_exhausted' : 'production_daily_budget_exhausted');
        if (!isEval) {
          error.limitKind = 'local-daily';
          error.quotaResetAt = Date.parse(`${day()}T00:00:00Z`) + 86400_000;
          error.retryAfterSeconds = Math.ceil((error.quotaResetAt - now().getTime()) / 1000);
        }
        throw error;
      }
      const nextId = randomUUID();
      const startedAt = now().toISOString();
      record({ at: startedAt, kind: 'start', id: nextId, model: MODEL, priority, credentialKind: isEval ? 'evaluation' : 'adapter' });
      id = nextId; attempts++;
      if (isEval) evaluationAttempts++; else {
        const startedDay = startedAt.slice(0, 10); productionDays.set(startedDay, (productionDays.get(startedDay) || 0) + 1);
      }
      const result = await upstream({ body, apiKey: credential(isEval), sessionId: id, workingDir: settings.workDir,
        signal: controller.signal,
        timeoutMs: body.thinking?.type === 'enabled' ? (settings.thinkingTimeoutMs ?? 60_000) : settings.timeoutMs,
        idleMs: body.thinking?.type === 'enabled' ? Math.max(settings.idleMs, 30_000) : settings.idleMs,
        onUsage: value => { record({ kind: 'usage_snapshot', id, usage: value, cashCostCny: null, allowanceCostUsd: null }); usage = value; },
        onMetrics: value => { metrics = value; } });
      record({ kind: 'finish', id, success: true, usageKnown: Boolean(usage), usage, metrics });
      json(res, 200, { id: `chatcmpl-${id}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: MODEL,
        choices: [{ index: 0, message: result.message, finish_reason: result.finishReason }], usage: result.usage });
    } catch (error) {
      if (!isEval && authorized(req.headers.authorization, settings.token) && [402, 429].includes(error.status)
        && error.code !== 'production_daily_budget_exhausted') {
        const limit = quotaCooldown(await accountQuota({ force: true }), now().getTime());
        if (limit) { error.retryAfterSeconds = limit.retryAfterSeconds; error.limitKind = limit.kind; error.quotaResetAt = limit.resetAt; }
        else { error.limitKind = 'unknown'; error.retryAfterSeconds ||= 60; }
      }
      if (id) { try { record({ kind: 'finish', id, success: false, code: error instanceof HttpAdapterError ? error.code : 'adapter_error', usageKnown: Boolean(usage), usage, metrics }); } catch { /* start remains durable */ } }
      if (!res.destroyed && Number.isFinite(error.retryAfterSeconds) && error.retryAfterSeconds > 0) res.setHeader('Retry-After', String(Math.ceil(error.retryAfterSeconds)));
      json(res, error instanceof HttpAdapterError ? error.status : 500, { error: { code: error instanceof HttpAdapterError ? error.code : 'adapter_error',
        message: error instanceof HttpAdapterError ? error.message : 'HTTP adapter failed',
        ...(error.limitKind ? { limit_kind: error.limitKind, quota_reset_at: error.quotaResetAt } : {}) } });
    } finally { if (reserved) release(); }
  });
  server.requestTimeout = 15_000; server.headersTimeout = 70_000; server.keepAliveTimeout = 65_000;
  return { server, state };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const settings = readSettings(process.argv[2]);
  const { server } = createHttpAdapter({ settings });
  server.listen(settings.port, '127.0.0.1', () => console.log(`HTTP adapter on loopback:${settings.port}; evaluation cap=${settings.maxRequests}; production daily cap=${settings.productionMaxRequestsPerDay}`));
}
