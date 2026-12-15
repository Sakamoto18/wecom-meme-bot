import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SwitchableChatClient, createSwitchableChatClient, httpCooldownMs } from '../src/chat-provider-switch.js';
import { QqUsageTracker, UsageTrackedChatClient } from '../src/qq-usage-tracker.js';
import { ChatProviderError, OpenAICompatibleChatClient } from '../src/chat-client.js';

test('官方默认保持；热切换只转接纯文本，图片工具思考和短超时继续官方', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'chat-route-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json'); const calls = [];
  const client = new SwitchableChatClient({ routeFile,
    official: { isConfigured: true, model: 'deepseek-flash', async complete(...args) { calls.push(['official', args]); return 'official'; } },
    trial: { isConfigured: true, async complete(...args) { calls.push(['trial', args]); return 'trial'; } } });
  const history = [{ role: 'assistant', content: '上一句' }];
  assert.equal(await client.complete(history, '你好'), 'official');
  writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-trial', validated: false }));
  assert.equal(await client.complete([], '你好'), 'official');
  writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-trial', validated: true }));
  assert.equal(await client.complete(history, 'A  B\nC'), 'trial');
  assert.deepEqual(calls.at(-1)[1], [history, 'A  B\nC', {}]);
  for (const options of [{ tools: [{ type: 'function' }] }, { thinking: { type: 'enabled' } }, { timeoutMs: 8000 }]) assert.equal(await client.complete([], '问题', options), 'official');
  assert.equal(await client.complete([], [{ type: 'image_url', image_url: { url: 'image' } }]), 'official');
  assert.equal(await client.complete([], '超长资料'.repeat(20000)), 'official');
  assert.equal(await client.complete([], '问题', { deadlineAt: Date.now() + 1000 }), 'official');
  client.systemPrompt = '基座资料'.repeat(20000);
  assert.equal(await client.complete([], '短问题'), 'official');
  client.systemPrompt = '';
  client.trial.complete = async () => { throw Error('trial unavailable'); };
  await assert.rejects(client.complete([], '问题'), /trial unavailable/);
  writeFileSync(routeFile, JSON.stringify({ mode: 'official' }));
  assert.equal(await client.complete([], '问题'), 'official');
});

test('具体客户端先计量，再组合路由，CLI 用量不会冒充官方收费', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'chat-route-cost-'));
  const tracker = new QqUsageTracker({ databaseFilePath: path.join(dir, 'usage.sqlite') });
  t.after(() => { tracker.close(); rmSync(dir, { recursive: true, force: true }); });
  const route = path.join(dir, 'route.json'); writeFileSync(route, JSON.stringify({ mode: 'commandcode-trial', validated: true }));
  const client = createSwitchableChatClient({ env: { LLM_API_KEY: 'official-secret', LLM_MODEL: 'deepseek-flash', COMMANDCODE_ADAPTER_TOKEN: 'adapter-secret', QQ_LLM_ROUTE_FILE: route }, tracker,
    fetchImpl: async (url, options) => { const body = JSON.parse(options.body);
      assert.equal(options.headers.Authorization, url.startsWith('http://127.') ? 'Bearer adapter-secret' : 'Bearer official-secret');
      return Response.json({ model: body.model, usage: { prompt_tokens: 100, completion_tokens: 10 }, choices: [{ message: { content: 'ok' } }] }); } });
  await client.complete([], 'text', { usageSource: 'trial' });
  await client.complete([], 'fact', { usageSource: 'fact', thinking: { type: 'enabled' } });
  const rows = tracker.ensureOpen().prepare("SELECT source,model,input_tokens FROM qq_usage_events WHERE kind='llm'").all();
  assert.deepEqual(rows.map(r => [r.source, r.model, r.input_tokens]), [['trial', 'commandcode-cli/deepseek-v4.1-flash', 100], ['fact', 'deepseek-flash', 100]]);
});

test('HTTP 通道完整接管文字、图片、思考和短超时；普通失败只补答本次', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-route-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json'); writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', validated: true }));
  const calls = []; let fail = false;
  const official = { isConfigured: true, model: 'deepseek-flash', async complete(_h, _u, o) { calls.push(['official', o]); return 'official'; } };
  const httpTrial = { isConfigured: true, async complete(_h, _u, o) { calls.push(['http', o]); if (fail) throw new ChatProviderError('upstream failure'); return 'http'; } };
  const client = new SwitchableChatClient({ routeFile, official, httpTrial, logger: { warn() {} } });
  assert.equal(await client.complete([], 'lookup', { tools: [{ type: 'function' }], thinking: { type: 'disabled' } }), 'http');
  for (const options of [{ thinking: { type: 'enabled' }, maxTokens: 20000 }, { timeoutMs: 8000 }, { maxTokens: 6500 }]) {
    assert.equal(await client.complete([], 'question', options), 'http');
  }
  for (const options of [{ thinking: { type: 'adaptive' } }, { toolChoice: 'required' }, { timeoutMs: 0 }, { deadlineAt: Date.now() - 1000 }]) {
    await assert.rejects(client.complete([], 'question', options), {code:'unsupported_local_request'});
  }
  assert.equal(await client.complete([], [{ type: 'image_url', image_url: { url: 'https://example.com/image.png' } }]), 'http');
  assert.equal(await client.complete([], 'tiny', {timeoutMs:3000}), 'http');
  fail = true; calls.length = 0;
  assert.equal(await client.complete([], 'text', { timeoutMs: 20000 }), 'official');
  assert.deepEqual(calls.map(c => c[0]), ['http', 'official']);
  assert.ok(calls[1][1].timeoutMs <= 20000);
  assert.equal(client.httpCooldownUntil, 0);
  assert.equal(await client.complete([], 'next'), 'official');
  assert.deepEqual(calls.map(c => c[0]), ['http', 'official', 'http', 'official']);
  fail = false;
  assert.equal(await client.complete([], 'healthy again'), 'http');
});

test('大目录不截断资料，短超时和本地繁忙不把下一轮长请求切回官方', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'go-coverage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json');writeFileSync(routeFile, JSON.stringify({mode:'commandcode-http-trial',userApprovedTrial:true}));
  const seen=[];let failure;
  const client=new SwitchableChatClient({routeFile,logger:{},official:{isConfigured:true,async complete(){return 'official';}},
    httpTrial:{isConfigured:true,async complete(_h,input,o){seen.push({input,o});if(failure)throw failure;return 'go';}}});
  const catalogue='已核实完整知识'.repeat(13000);
  assert.equal(await client.complete([],catalogue,{timeoutMs:8000}),'go');
  assert.equal(seen[0].input,catalogue);assert.equal(seen[0].o.timeoutMs,8000);
  failure=new ChatProviderError('short timeout');
  assert.equal(await client.complete([],'short',{timeoutMs:8000}),'official');assert.equal(client.httpCooldownUntil,0);
  failure=Object.assign(new ChatProviderError('busy'),{status:503,code:'adapter_busy'});
  assert.equal(await client.complete([],'long'),'official');assert.equal(client.httpCooldownUntil,0);
  failure=null;assert.equal(await client.complete([],'next'),'go');
});

test('HTTP 工具已经执行后禁止整轮重放，避免重复副作用', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-tool-replay-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json'); writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', validated: true }));
  let toolCalls = 0, officialCalls = 0;
  const client = new SwitchableChatClient({ routeFile,
    official: { isConfigured: true, async complete() { officialCalls++; return 'official'; } },
    httpTrial: { isConfigured: true, async complete(_h, _u, o) { await o.onToolCall({ name: 'action' }); throw new ChatProviderError('after tool failure'); } } });
  await assert.rejects(client.complete([], 'action', { tools: [{ type: 'function' }], onToolCall: () => { toolCalls++; return 'done'; } }), /after tool failure/);
  assert.equal(toolCalls, 1); assert.equal(officialCalls, 0);
});

test('本地配额或调用方记账错误不会触发付费官方补答', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-no-budget-bypass-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json'); writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', validated: true }));
  let officialCalls = 0;
  const client = new SwitchableChatClient({ routeFile,
    official: { isConfigured: true, async complete() { officialCalls++; return 'official'; } },
    httpTrial: { isConfigured: true, async complete() { throw Object.assign(new Error('quota'), { name: 'QqUsageLimitError' }); } } });
  await assert.rejects(client.complete([], 'question'), { name: 'QqUsageLimitError' });
  client.httpTrial.complete = async (_h, _u, o) => o.onBeforeUpstreamRequest({});
  await assert.rejects(client.complete([], 'question', { onBeforeUpstreamRequest: () => { throw Error('ledger failed'); } }), /ledger failed/);
  assert.equal(officialCalls, 0); assert.equal(client.httpCooldownUntil, 0);
});

test('HTTP 用量单独计量；官方补答也保留独立账本记录', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-route-cost-'));
  const tracker = new QqUsageTracker({ databaseFilePath: path.join(dir, 'usage.sqlite') });
  t.after(() => { tracker.close(); rmSync(dir, { recursive: true, force: true }); });
  const routeFile = path.join(dir, 'route.json'); writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', validated: true }));
  let fail = false;
  const client = createSwitchableChatClient({ env: { LLM_API_KEY: 'official-secret', LLM_MODEL: 'deepseek-flash', COMMANDCODE_HTTP_TOKEN: 'http-secret', QQ_LLM_ROUTE_FILE: routeFile },
    tracker, logger: { warn() {} }, fetchImpl: async (url, options) => {
      const http = url.includes(':8796/'), request = JSON.parse(options.body);
      assert.equal(options.headers.Authorization, http ? 'Bearer http-secret' : 'Bearer official-secret');
      if (http && fail) return Response.json({ error: { message: 'upstream unavailable' } }, { status: 503 });
      return Response.json({ model: request.model, usage: { prompt_tokens: 20, completion_tokens: 5 }, choices: [{ message: { content: 'ok' } }] });
    } });
  await client.complete([], 'hello', { usageSource: 'http-ok' }); fail = true;
  await client.complete([], 'fallback', { usageSource: 'http-fallback' });
  const rows = tracker.ensureOpen().prepare("SELECT source,model,input_tokens FROM qq_usage_events WHERE kind='llm'").all();
  assert.deepEqual(rows.map(r => [r.source, r.model, r.input_tokens]), [
    ['http-ok', 'commandcode-http/deepseek-v4.1-flash', 20],
    ['http-fallback', 'commandcode-http/deepseek-v4.1-flash', 0],
    ['http-fallback', 'deepseek-flash', 20],
  ]);
});

test('内部账本在预留或结算时报错，也不能触发官方收费请求', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-accounting-error-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json'); writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', validated: true }));
  for (const phase of ['start', 'finish']) {
    let httpCalls = 0, officialCalls = 0;
    const tracker = { startLlmCall() { if (phase === 'start') throw Error('ledger start failed'); return {}; },
      finishLlmCall(reservation) { if (reservation && phase === 'finish') throw Error('ledger finish failed'); } };
    const raw = new OpenAICompatibleChatClient({ apiKey: 'local-key', baseUrl: 'http://127.0.0.1:1/v1', model: 'http-test', fetchImpl: async () => {
      httpCalls++; return Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1 }, choices: [{ message: { content: 'answer' } }] });
    } });
    const client = new SwitchableChatClient({ routeFile, httpTrial: new UsageTrackedChatClient(raw, tracker),
      official: { isConfigured: true, async complete() { officialCalls++; return 'official'; } } });
    await assert.rejects(client.complete([], 'question'), /ledger .* failed/);
    assert.equal(httpCalls, phase === 'start' ? 0 : 1); assert.equal(officialCalls, 0);
  }
});

test('Go 工具调用后限额，官方从已有结果续答，工具不重复且两家分别记账', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-continuation-'));
  const tracker = new QqUsageTracker({ databaseFilePath: path.join(dir, 'usage.sqlite') });
  t.after(() => { tracker.close(); rmSync(dir, { recursive: true, force: true }); });
  const routeFile = path.join(dir, 'route.json'); writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', validated: false, userApprovedTrial: true }));
  const seen = []; let tools = 0;
  const client = createSwitchableChatClient({ env: { LLM_API_KEY: 'official-secret', LLM_MODEL: 'deepseek-flash', COMMANDCODE_HTTP_TOKEN: 'http-secret', QQ_LLM_ROUTE_FILE: routeFile },
    tracker, logger: { warn() {} }, fetchImpl: async (url, options) => {
      const go = url.includes(':8796/'), body = JSON.parse(options.body); seen.push(go ? 'go' : 'official');
      if (seen.length === 1) return Response.json({ model: body.model, usage: { prompt_tokens: 10, completion_tokens: 2 }, choices: [{ message: { content: '',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"term":"蕾忍"}' } }] } }] });
      if (go) return Response.json({ error: { code: 'upstream_http_429', message: 'quota',
        limit_kind: 'five-hour', quota_reset_at: Date.now() + 3600_000 } }, { status: 429, headers: { 'Retry-After': '3600' } });
      assert.equal(body.messages.filter(m => m.role === 'user').length, 1);
      assert.equal(body.messages.find(m => m.role === 'tool').content, 'verified-nonce-123');
      assert.ok(body.messages.some(m => m.role === 'system' && m.content.includes('龙玉涛')));
      assert.equal(body.tool_choice, 'none');
      return Response.json({ model: body.model, usage: { prompt_tokens: 20, completion_tokens: 4 }, choices: [{ message: { content: 'verified answer' } }] });
    } });
  const reply = await client.complete([], '查资料', { systemPrompt: '你是龙玉涛', tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    maxToolCalls: 1, maxToolRounds: 1, onToolCall: () => { tools++; return 'verified-nonce-123'; } });
  assert.equal(reply, 'verified answer'); assert.equal(tools, 1); assert.deepEqual(seen, ['go', 'go', 'official']);
  assert.ok(client.httpCooldownUntil - Date.now() > 3590_000);
  const rows = tracker.ensureOpen().prepare("SELECT model,input_tokens FROM qq_usage_events WHERE kind='llm'").all();
  assert.deepEqual(rows.map(r => [r.model, r.input_tokens]), [['commandcode-http/deepseek-v4.1-flash', 10], ['commandcode-http/deepseek-v4.1-flash', 0], ['deepseek-flash', 20]]);
});

test('未知限额只短暂冷却；恢复期间的并发请求也优先 Go', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-recover-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json'); writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', userApprovedTrial: true }));
  let fail = true, goCalls = 0, officialCalls = 0; const releases = [];
  const client = new SwitchableChatClient({ routeFile, logger: { warn() {} },
    official: { isConfigured: true, async complete() { officialCalls++; return 'official'; } },
    httpTrial: { isConfigured: true, async complete(_h, _u, options) {
      goCalls++; assert.equal(options.timeoutMs, 60000);
      if (fail) throw Object.assign(new ChatProviderError('quota'), { status: 429 });
      await new Promise(resolve => { releases.push(resolve); }); return 'go';
    } } });
  assert.equal(await client.complete([], 'first'), 'official');
  assert.ok(client.httpCooldownUntil - Date.now() > 59000);
  assert.ok(client.httpCooldownUntil - Date.now() <= 60000);
  assert.equal(await client.complete([], 'second'), 'official'); assert.equal(goCalls, 1);
  client.httpCooldownUntil = Date.now() - 1; fail = false;
  const probe = client.complete([], 'probe');
  const concurrent = client.complete([], 'concurrent');
  await new Promise(resolve => setImmediate(resolve)); assert.equal(goCalls, 3);
  releases.forEach(release => release());
  assert.deepEqual(await Promise.all([probe, concurrent]), ['go', 'go']); assert.equal(client.httpCooldownUntil, 0);
  assert.equal(officialCalls, 2);
  assert.equal(httpCooldownMs({ status: 502 }), 0);
  assert.equal(httpCooldownMs({ status: 429, retryAfterMs: 7200000 }), 60000);
});

test('5 小时、7 天与月度限额都使用平台重置时间，到期下一次优先 Go', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'quota-reset-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json'); writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', userApprovedTrial: true }));
  for (const [kind, duration] of [['five-hour', 5 * 3600000], ['weekly', 7 * 86400000], ['monthly', 31 * 86400000]]) {
    const reset = Date.now() + duration;
    let goCalls = 0;
    const client = new SwitchableChatClient({ routeFile, logger: { log() {}, warn() {} },
      official: { isConfigured: true, complete: async () => 'official' },
      httpTrial: { isConfigured: true, async complete() {
        if (++goCalls === 1) throw Object.assign(new ChatProviderError('quota'), { status: 429, limitKind: kind, quotaResetAt: reset, retryAfterMs: 60000 });
        return 'go';
      } } });
    assert.equal(await client.complete([], '首次受限'), 'official');
    assert.equal(client.httpCooldownUntil, reset);
    t.mock.timers.setTime(reset - 1);
    assert.equal(await client.complete([], '窗口未重置'), 'official'); assert.equal(goCalls, 1);
    t.mock.timers.setTime(reset);
    assert.equal(await client.complete([], '窗口已重置'), 'go'); assert.equal(goCalls, 2);
    assert.equal(client.httpCooldownUntil, 0);
    assert.equal(await client.complete([], '正常后续'), 'go');
  }
});

test('单次 25 秒上下文请求耗尽本地时限，不使后续正文和图片全局绕过 Go', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'go-local-timeout-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json'); writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', userApprovedTrial: true }));
  let go = 0, official = 0;
  const client = new SwitchableChatClient({ routeFile, logger: {},
    official: { isConfigured: true, complete: async () => { official++; return 'fallback'; } },
    httpTrial: { isConfigured: true, async complete() {
      if (++go === 1) throw Object.assign(new ChatProviderError('request deadline'), { code: 'request_timeout' });
      return 'go';
    } } });
  assert.equal(await client.complete([], '筛选历史', { timeoutMs: 25000, thinking: { type: 'enabled' } }), 'fallback');
  assert.equal(client.httpCooldownUntil, 0);
  assert.equal(await client.complete([], [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=', detail: 'original' } }]), 'go');
  assert.equal(go, 2); assert.equal(official, 1);
});
