import http from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdapterError, MODEL, buildPrompt, validateRequest } from './protocol.mjs';
import { runCli } from './runner.mjs';

export function readSettings(file) {
  const s = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!s.token || s.token.length < 32 || !s.evalToken || s.evalToken.length < 32 || s.evalToken === s.token) throw Error('Distinct adapter and evaluation tokens are required');
  if (!Number.isSafeInteger(s.maxRequests) || s.maxRequests < 0 || s.maxRequests > 20) throw Error('Trial request cap must be between 0 and 20');
  if (!Number.isSafeInteger(s.port) || s.port < 1024 || s.port > 65535) throw Error('Invalid port');
  for (const key of ['cliEntry', 'workDir', 'ledger', 'credentialFile', 'evalCredentialFile']) if (!path.isAbsolute(s[key] || '')) throw Error(`Absolute ${key} is required`);
  return s;
}

function authorized(value, expected) {
  const a = Buffer.from(String(value || '')), b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}
function json(response, status, body) {
  if (!response.destroyed) { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(body)); }
}
async function bodyOf(request) {
  let size = 0; const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 160 * 1024) throw new AdapterError(413, 'body_too_large', 'Request body too large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new AdapterError(400, 'invalid_json', 'Invalid JSON'); }
}

export function createAdapter({ settings, runner = runCli }) {
  mkdirSync(path.dirname(settings.ledger), { recursive: true });
  let attempts = 0;
  if (existsSync(settings.ledger)) {
    // A corrupt/partial ledger fails closed rather than resetting the cap.
    for (const line of readFileSync(settings.ledger, 'utf8').split('\n').filter(Boolean)) if (JSON.parse(line).kind === 'start') attempts++;
  }
  const record = row => appendFileSync(settings.ledger, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
  let active = false; const queue = [];
  const credential = (isEval = false) => {
    try { return readFileSync(isEval ? settings.evalCredentialFile : settings.credentialFile, 'utf8').trim(); } catch { return ''; }
  };
  const ready = isEval => Boolean(credential(isEval)) && (!isEval || credential(true) !== credential(false))
    && settings.maxRequests > attempts && existsSync(settings.cliEntry);
  const state = () => ({ ready: ready(false), evaluationReady: ready(true),
    credentialsPresent: Boolean(credential()), evaluationCredentialsPresent: Boolean(credential(true)), maxRequests: settings.maxRequests, attempts,
    active, queued: queue.length, model: MODEL, billing: 'subscription-unverified',
    capabilities: { text: true, nativeRoles: false, images: false, tools: false, streaming: false,
      hardOutputLimit: false, temperatureControl: false, thinkingControl: false } });
  async function pump() {
    if (active) return;
    active = true;
    try {
      while (queue.length) {
        const task = queue.shift();
        if (task.signal.aborted) { task.reject(new AdapterError(499, 'cancelled', 'Request cancelled')); continue; }
        let id, usage;
        try {
          if (!ready(task.isEval)) throw new AdapterError(503, 'trial_not_ready', 'CLI trial needs credentials and remaining request budget');
          id = randomUUID();
          record({ kind: 'start', id, model: MODEL, credentialKind: task.isEval ? 'evaluation' : 'adapter' });
          attempts++;
          const result = await runner({ entry: settings.cliEntry, cwd: settings.workDir, apiKey: credential(task.isEval),
            prompt: buildPrompt(task.body), signal: task.signal, timeoutMs: Math.min(45_000, settings.timeoutMs || 45_000),
            onUsage: value => { usage = value; record({ kind: 'usage', id, usage, cashCostCny: null, allowanceCostUsd: null }); } });
          record({ kind: 'finish', id, success: true, usageKnown: Boolean(usage) });
          task.resolve({ id: `chatcmpl-${id}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: MODEL,
            choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }], usage: result.usage,
            commandcode: { experimental: true, billing: 'subscription-unverified' } });
        } catch (error) {
          if (id) {
            try { record({ kind: 'finish', id, success: false, usageKnown: Boolean(usage), code: error.code || 'adapter_error' }); }
            catch { /* start is already durable; do not reset the attempt cap */ }
          }
          task.reject(error);
        }
      }
    } finally { active = false; }
  }
  const server = http.createServer(async (request, response) => {
    const controller = new AbortController();
    response.on('close', () => { if (!response.writableEnded) controller.abort(); });
    try {
      if (request.method === 'GET' && request.url === '/healthz') return json(response, 200, { ok: true, service: 'commandcode-adapter' });
      const isEval = authorized(request.headers.authorization, settings.evalToken);
      if (!isEval && !authorized(request.headers.authorization, settings.token)) throw new AdapterError(401, 'unauthorized', 'Authentication required');
      if (request.method === 'GET' && request.url === '/status') return json(response, 200, state());
      if (request.method === 'GET' && request.url === '/v1/models') return json(response, 200, { object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'local-cli-adapter' }] });
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') throw new AdapterError(404, 'not_found', 'Unknown route');
      const body = validateRequest(await bodyOf(request));
      if (!ready(isEval)) throw new AdapterError(503, 'trial_not_ready', 'CLI trial needs credentials and remaining request budget');
      if (queue.length >= 4) throw new AdapterError(429, 'queue_full', 'CLI queue is full');
      const timeout = setTimeout(() => controller.abort(), 60_000);
      try {
        const result = await new Promise((resolve, reject) => {
          queue.push({ body, signal: controller.signal, isEval, resolve, reject }); void pump();
        });
        json(response, 200, result);
      } finally { clearTimeout(timeout); }
    } catch (error) { json(response, error.status || 500, { error: { code: error.code || 'adapter_error', message: error instanceof AdapterError ? error.message : 'Adapter failed' } }); }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return { server, state };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const settings = readSettings(process.argv[2]);
  const { server } = createAdapter({ settings });
  server.listen(settings.port, '127.0.0.1', () => console.log(`Command Code adapter listening on loopback:${settings.port}; request cap=${settings.maxRequests}`));
}
