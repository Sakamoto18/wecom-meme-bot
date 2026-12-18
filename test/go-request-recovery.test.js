import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SwitchableChatClient, httpCooldownMs } from '../src/chat-provider-switch.js';
import { ChatProviderError, OpenAICompatibleChatClient } from '../src/chat-client.js';
import { withReplyPriority } from '../src/reply-priority.js';
import { requestUpstream } from '../services/commandcode-http-adapter/upstream.mjs';
import { readSettings } from '../services/commandcode-http-adapter/server.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const failure = (code, status) => Object.assign(new ChatProviderError(code), { code, status });
function setup(t, go) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'go-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json');
  writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', userApprovedTrial: true }));
  const seen = [];
  const client = new SwitchableChatClient({ routeFile, logger: {},
    official: { isConfigured: true, async complete(_history, _input, options) {
      seen.push(['official', options.usageSource]); return 'official';
    } },
    httpTrial: { isConfigured: true, async complete(history, input, options) {
      seen.push(['go', options.usageSource]); return go(history, input, options);
    } } });
  return { client, seen };
}

for (const [code, status] of [
  ['upstream_idle_timeout', 504], ['upstream_timeout', 504], ['request_timeout', undefined],
  ['client_cancelled', 499], ['output_truncated', 502], ['invalid_structured_response', undefined],
  ['invalid_provider_response', undefined], ['connection_failed', undefined],
  ['upstream_transport_error', 502], ['upstream_http_500', 500], ['adapter_busy', 503],
]) {
  test(`${code}: only the failed request falls back; later catalogue and reply calls try Go`, async t => {
    let first = true;
    const { client, seen } = setup(t, async () => {
      if (first) { first = false; throw failure(code, status); }
      return 'go';
    });
    assert.equal(await client.complete([], 'image evidence', { usageSource: 'image-understanding' }), 'official');
    assert.equal(await client.complete([], 'catalogue', { usageSource: 'meme-recall' }), 'go');
    assert.equal(await client.complete([], 'reply', { usageSource: 'conversation-reply' }), 'go');
    assert.deepEqual(seen, [['go', 'image-understanding'], ['official', 'image-understanding'],
      ['go', 'meme-recall'], ['go', 'conversation-reply']]);
    assert.equal(client.httpCooldownUntil, 0);
  });
}

test('a superseded turn cannot launch another request or fail over to the official provider', async t => {
  const controller = new AbortController();
  const { client, seen } = setup(t, async () => {
    controller.abort();
    throw failure('client_cancelled', 499);
  });
  await withReplyPriority(true, async () => {
    await assert.rejects(client.complete([], 'old', { usageSource: 'reply-turn-plan' }), { name: 'AbortError' });
    await assert.rejects(client.complete([], 'retry', { usageSource: 'conversation-reply' }), { name: 'AbortError' });
  }, { signal: controller.signal });
  assert.deepEqual(seen, [['go', 'reply-turn-plan']]);
  assert.equal(client.httpCooldownUntil, 0);
});

test('Go receives the entire caller budget without reserving paid fallback time', async t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { client, seen } = setup(t, async (_history, _input, options) => {
    assert.equal(options.timeoutMs, options.deadlineAt - Date.now()); return 'go';
  });
  for (const timeoutMs of [8000, 25000, 60000, 90000]) {
    assert.equal(await client.complete([], 'request', { timeoutMs, thinking: { type: 'enabled' } }), 'go');
  }
  assert.equal(await client.complete([], 'shorter remaining deadline', { timeoutMs: 60000, deadlineAt: now + 7500 }), 'go');
  assert.ok(seen.every(row => row[0] === 'go'));
});

test('exhausting the caller deadline neither starts a late official request nor cools down Go', async t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  let first = true;
  const { client, seen } = setup(t, async (_history, _input, options) => {
    if (first) {
      first = false; t.mock.timers.setTime(options.deadlineAt);
      throw failure('request_timeout');
    }
    return 'go';
  });
  await assert.rejects(client.complete([], 'slow', { timeoutMs: 8000 }), { code: 'request_timeout' });
  assert.equal(await client.complete([], 'next'), 'go');
  assert.deepEqual(seen.map(row => row[0]), ['go', 'go']);
});

test('after a confirmed quota reset, concurrent callers all return to Go', async t => {
  const now = 1_800_000_000_000, reset = now + 3600_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const releases = []; let calls = 0;
  const { client, seen } = setup(t, async () => {
    if (++calls === 1) throw Object.assign(failure('upstream_http_429', 429), { limitKind: 'five-hour', quotaResetAt: reset });
    return new Promise(resolve => releases.push(() => resolve('go')));
  });
  assert.equal(await client.complete([], 'quota'), 'official');
  assert.equal(await client.complete([], 'still limited'), 'official');
  t.mock.timers.setTime(reset);
  const a = client.complete([], 'first after reset'); await flush();
  const b = client.complete([], 'concurrent after reset'); await flush();
  releases.forEach(release => release());
  assert.deepEqual(await Promise.all([a, b]), ['go', 'go']);
  assert.equal(seen.filter(row => row[0] === 'official').length, 2);
  assert.equal(client.httpCooldownUntil, 0);
});

test('a transient error on the recovery request cannot renew the expired account cooldown', async t => {
  const now = 1_800_000_000_000, reset = now + 3600_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  let calls = 0;
  const { client } = setup(t, async () => {
    if (++calls === 1) throw Object.assign(failure('upstream_http_429', 429), { limitKind: 'five-hour', quotaResetAt: reset });
    if (calls === 2) throw failure('upstream_idle_timeout', 504);
    return 'go';
  });
  assert.equal(await client.complete([], 'quota'), 'official');
  t.mock.timers.setTime(reset);
  assert.equal(await client.complete([], 'slow recovery'), 'official');
  assert.equal(await client.complete([], 'immediate next request'), 'go');
  assert.equal(client.httpCooldownUntil, 0);
});

test('an older successful request cannot clear a newly confirmed account limit', async t => {
  const now = 1_800_000_000_000, reset = now + 3600_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  let calls = 0, release;
  const { client } = setup(t, async () => {
    if (++calls === 1) return new Promise(resolve => { release = resolve; });
    throw Object.assign(failure('upstream_http_429', 429), { limitKind: 'weekly', quotaResetAt: reset });
  });
  const earlier = client.complete([], 'older request'); await flush();
  assert.equal(await client.complete([], 'new limit'), 'official');
  release('go'); assert.equal(await earlier, 'go');
  assert.equal(client.httpCooldownUntil, reset);
});

test('only verified account windows justify long cooldowns; unknown limits and auth are rechecked soon', t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const status of [401, 402, 403, 429]) {
    assert.ok(httpCooldownMs({ status, retryAfterMs: 7 * 86400_000 }) <= 60000);
    assert.ok(httpCooldownMs({ status }) > 0);
  }
  assert.equal(httpCooldownMs({ status: 429, limitKind: 'unknown', quotaResetAt: now + 31 * 86400_000 }), 60000);
  assert.equal(httpCooldownMs({ status: 429, limitKind: 'monthly', quotaResetAt: now + 31 * 86400_000 }), 31 * 86400_000);
  assert.equal(httpCooldownMs({ status: 504, quotaResetAt: now + 31 * 86400_000 }), 0);
});

test('a real client response at six seconds completes within the eight-second Go budget', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const { client, seen } = setup(t, async () => 'unused');
  client.httpTrial = new OpenAICompatibleChatClient({ apiKey: 'offline', model: 'commandcode-http/test',
    baseUrl: 'https://offline.invalid', fetchImpl: async (_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      setTimeout(() => resolve(Response.json({ choices: [{ message: { content: 'go after six seconds' } }] })), 6000);
    }) });
  const answer = client.complete([], 'request', { timeoutMs: 8000 }); await flush();
  t.mock.timers.tick(6000);
  assert.equal(await answer, 'go after six seconds');
  assert.equal(seen.filter(row => row[0] === 'official').length, 0);
});

test('slow but progressing upstream output can finish after the old 25-second cutoff', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const result = requestUpstream({ body: { model: 'commandcode-http/deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'offline' }], max_tokens: 6500 },
    apiKey: 'offline', sessionId: 'offline-session', workingDir: '/offline',
    fetchImpl: async (_url, { signal }) => new Response(new ReadableStream({ start(controller) {
      const send = event => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      send({ type: 'start' });
      const first = setTimeout(() => send({ type: 'text-delta', text: 'complete result' }), 26000);
      const finish = setTimeout(() => {
        send({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 10, outputTokens: 2 } });
        controller.close();
      }, 40000);
      signal.addEventListener('abort', () => { clearTimeout(first); clearTimeout(finish); controller.error(signal.reason); }, { once: true });
    } }), { headers: { 'Content-Type': 'text/event-stream' } }) });
  // Attach rejection handling before advancing timers, including on the old implementation.
  const completed = result.then(value => ({ value }), error => ({ error }));
  await flush(); t.mock.timers.tick(26000); await flush();
  t.mock.timers.tick(14000);
  const outcome = await completed;
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.value.message.content, 'complete result');
});

test('adapter accepts longer bounded generation and idle budgets without relaxing concurrency', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'go-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  const settings = { port: 8796, token: 'a'.repeat(32), evalToken: 'b'.repeat(32),
    ledger: path.join(dir, 'usage.jsonl'), credentialFile: path.join(dir, 'production.key'),
    evalCredentialFile: path.join(dir, 'evaluation.key'), workDir: dir,
    maxRequests: 0, productionMaxRequestsPerDay: null, maxInflight: 2, timeoutMs: 60000, idleMs: 30000 };
  writeFileSync(file, JSON.stringify(settings));
  assert.equal(readSettings(file).timeoutMs, 60000);
  for (const invalid of [{ timeoutMs: 90001 }, { idleMs: 60001 }, { maxInflight: 3 }]) {
    writeFileSync(file, JSON.stringify({ ...settings, ...invalid }));
    assert.throws(() => readSettings(file), /Invalid/);
  }
});
