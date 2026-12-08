import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { readFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { HttpAdapterError, MODEL, MAX_BODY_BYTES, validateRequest } from './protocol.mjs';
import { requestUpstream } from './upstream.mjs';

export function readSettings(file) {
  const s = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!s.token || s.token.length < 32 || !s.evalToken || s.evalToken.length < 32 || s.token === s.evalToken) throw Error('Distinct local credentials are required');
  for (const key of ['ledger', 'credentialFile', 'evalCredentialFile', 'workDir']) if (!path.isAbsolute(s[key] || '')) throw Error(`Absolute ${key} required`);
  for (const [key, min, max] of [['port', 1024, 65535], ['maxRequests', 0, 10000], ['timeoutMs', 1000, 30000], ['idleMs', 1000, 15000], ['maxInflight', 1, 2]]) {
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

export function createHttpAdapter({ settings, upstream = requestUpstream }) {
  mkdirSync(path.dirname(settings.ledger), { recursive: true });
  let attempts = 0, active = 0;
  if (existsSync(settings.ledger)) for (const line of readFileSync(settings.ledger, 'utf8').split('\n').filter(Boolean)) {
    if (JSON.parse(line).kind === 'start') attempts++;
  }
  const record = entry => appendFileSync(settings.ledger, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  const credential = isEval => { try { return readFileSync(isEval ? settings.evalCredentialFile : settings.credentialFile, 'utf8').trim(); } catch { return ''; } };
  const ready = isEval => Boolean(credential(isEval)) && (!isEval || credential(true) !== credential(false)) && attempts < settings.maxRequests;
  const state = () => ({ transport: 'http', model: MODEL, ready: ready(false), evaluationReady: ready(true),
    credentialsPresent: Boolean(credential(false)), evaluationCredentialsPresent: Boolean(credential(true)),
    maxRequests: settings.maxRequests, attempts, active, maxInflight: settings.maxInflight,
    timeoutMs: settings.timeoutMs, idleMs: settings.idleMs, retries: 0,
    capabilities: { text: true, tools: true, images: false, streaming: false, thinking: 'off', toolChoice: ['auto', 'none'] } });
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    let id, usage = null, metrics = null, reserved = false;
    try {
      if (req.method === 'GET' && req.url === '/healthz') return json(res, 200, { ok: true, service: 'commandcode-http-adapter' });
      const isEval = authorized(req.headers.authorization, settings.evalToken);
      if (!isEval && !authorized(req.headers.authorization, settings.token)) throw new HttpAdapterError(401, 'unauthorized');
      if (req.method === 'GET' && req.url === '/status') return json(res, 200, state());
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
      if (!ready(isEval)) throw new HttpAdapterError(503, 'request_budget_or_credentials_unavailable');
      if (active >= settings.maxInflight) throw new HttpAdapterError(503, 'adapter_busy');
      const nextId = randomUUID();
      record({ kind: 'start', id: nextId, model: MODEL, credentialKind: isEval ? 'evaluation' : 'adapter' });
      id = nextId; attempts++; active++; reserved = true;
      const result = await upstream({ body, apiKey: credential(isEval), sessionId: id, workingDir: settings.workDir,
        signal: controller.signal, timeoutMs: settings.timeoutMs, idleMs: settings.idleMs,
        onUsage: value => { record({ kind: 'usage_snapshot', id, usage: value, cashCostCny: null, allowanceCostUsd: null }); usage = value; },
        onMetrics: value => { metrics = value; } });
      record({ kind: 'finish', id, success: true, usageKnown: Boolean(usage), usage, metrics });
      json(res, 200, { id: `chatcmpl-${id}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: MODEL,
        choices: [{ index: 0, message: result.message, finish_reason: result.finishReason }], usage: result.usage });
    } catch (error) {
      if (id) { try { record({ kind: 'finish', id, success: false, code: error instanceof HttpAdapterError ? error.code : 'adapter_error', usageKnown: Boolean(usage), usage, metrics }); } catch { /* start remains durable */ } }
      json(res, error instanceof HttpAdapterError ? error.status : 500, { error: { code: error instanceof HttpAdapterError ? error.code : 'adapter_error',
        message: error instanceof HttpAdapterError ? error.message : 'HTTP adapter failed' } });
    } finally { if (reserved) active--; }
  });
  server.requestTimeout = 15_000; server.headersTimeout = 70_000; server.keepAliveTimeout = 65_000;
  return { server, state };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const settings = readSettings(process.argv[2]);
  const { server } = createHttpAdapter({ settings });
  server.listen(settings.port, '127.0.0.1', () => console.log(`HTTP adapter on loopback:${settings.port}; request cap=${settings.maxRequests}`));
}
