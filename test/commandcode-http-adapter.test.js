import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { MODEL, validateRequest, buildWireRequest, createCollector, normalizeUsage } from '../services/commandcode-http-adapter/protocol.mjs';
import { requestUpstream, UPSTREAM_URL } from '../services/commandcode-http-adapter/upstream.mjs';
import { createHttpAdapter } from '../services/commandcode-http-adapter/server.mjs';
import { OpenAICompatibleChatClient } from '../src/chat-client.js';

const body = (extra = {}) => ({ model: MODEL, messages: [{ role: 'user', content: 'A  B\nC  D' }], max_tokens: 100, ...extra });
const tool = { type: 'function', function: { name: 'lookup', description: '查资料', parameters: { type: 'object', properties: { query: { type: 'string' } } } } };
const usage = { inputTokens: 100, outputTokens: 8, inputTokenDetails: { cacheReadTokens: 40 } };
const end = (finishReason = 'stop') => ({ type: 'finish', finishReason, totalUsage: usage });
const wireOptions = { sessionId: '8050132f-cf5a-4c34-a043-6d203b1ec4d6', workingDir: 'C:/adapter/work' };

test('HTTP 转换保留 system 顺序、正文格式、工具参数与对应结果；没有 CLI 包装提示词', () => {
  const request = body({ tools: [tool], temperature: 0.3, thinking: { type: 'disabled' }, messages: [
    { role: 'system', content: '名字：龙玉涛' }, { role: 'user', content: 'A  B\nC  D' },
    { role: 'system', content: '后续规则' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"query":"蕾忍"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: '证据  A\n下一行' },
  ] });
  const wire = buildWireRequest(request, wireOptions);
  assert.equal(wire.params.system, '名字：龙玉涛\n\n后续规则');
  assert.deepEqual(wire.params.messages[0], { role: 'user', content: [{ type: 'text', text: 'A  B\nC  D' }] });
  assert.deepEqual(wire.params.messages[1].content[0], { type: 'tool-call', toolCallId: 'call_1', toolName: 'lookup', input: { query: '蕾忍' } });
  assert.deepEqual(wire.params.messages[2].content[0], { type: 'tool-result', toolCallId: 'call_1', toolName: 'lookup', output: { type: 'text', value: '证据  A\n下一行' } });
  assert.equal(wire.params.reasoning_effort, 'off'); assert.equal(wire.params.temperature, 0.3); assert.equal(wire.params.max_tokens, 100);
  assert.equal(wire.params.tools.length, 1); assert.equal(wire.memory, null); assert.equal(wire.taste, null);
  assert.equal(buildWireRequest(body(), wireOptions).params.system, ' ');
  assert.deepEqual(buildWireRequest(body({ tools: [tool], tool_choice: 'none' }), wireOptions).params.tools, []);
});

test('未支持的能力在请求前拒绝，工具结果不能伪造或丢失关联', () => {
  for (const change of [
    { stream: true }, { response_format: { type: 'json_object' } }, { tool_choice: 'required' },
    { thinking: { type: 'adaptive' } }, { thinking: { type: 'disabled', budget_tokens: 1 } },
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'file:///private' } }] }] },
    { messages: [{ role: 'tool', tool_call_id: 'missing', content: 'fake' }] },
    { tools: [tool, tool] }, { max_tokens: 0 }, { temperature: NaN },
    { messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'lookup', arguments: '{' } }] }, { role: 'user', content: 'next' }] },
  ]) assert.throws(() => validateRequest(body(change)), { status: 422 });
});

test('网页图和视频截图网格逐张保留，不降级成只有文字的问题',()=>{
  const pictures=[{type:'text',text:'按顺序比较画面'},
    {type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8=',detail:'high'}},
    {type:'image_url',image_url:{url:'https://example.com/frame.jpg'}}];
  const wire=buildWireRequest(body({messages:[{role:'user',content:pictures}]}),wireOptions);
  assert.deepEqual(wire.params.messages[0].content,[{type:'text',text:'按顺序比较画面'},
    {type:'image',image:'data:image/png;base64,aGVsbG8=',mimeType:'image/png'},
    {type:'image',image:'https://example.com/frame.jpg'}]);
});

test('思考参数和工具前的推理完整往返，最终正文不包含推理；大文字资料和6500输出额度保留', async () => {
  const c=createCollector({allowedTools:['lookup']});
  c.consume({type:'reasoning-delta',text:'private reasoning'});
  c.consume({type:'tool-call',toolCallId:'r1',toolName:'lookup',input:{query:'蕾忍'}});c.consume(end('tool-calls'));
  const assistant=c.result().message;
  assert.equal(assistant.content,'');assert.equal(assistant.reasoning_content,'private reasoning');
  const material='完整资料'.repeat(18000);
  const wire=buildWireRequest(body({thinking:{type:'enabled'},max_tokens:6500,tools:[tool],messages:[
    {role:'system',content:material},{role:'user',content:'查知识库'},assistant,
    {role:'tool',tool_call_id:'r1',content:'已查到证据'},
  ]}),wireOptions);
  assert.equal(wire.params.reasoning_effort,'medium');assert.equal(wire.params.system,material);assert.equal(wire.params.max_tokens,6500);
  assert.deepEqual(wire.params.messages[1].content[0],{type:'reasoning',text:'private reasoning'});
  let attempts=0;
  const client=new OpenAICompatibleChatClient({apiKey:'test',baseUrl:'http://unused',model:MODEL,fetchImpl:async(_url,request)=>{
    if(++attempts===1)return Response.json({choices:[{message:assistant,finish_reason:'tool_calls'}]});
    const messages=JSON.parse(request.body).messages;
    assert.equal(messages.find(m=>m.role==='assistant').reasoning_content,'private reasoning');
    return Response.json({choices:[{message:{content:'证据回答',reasoning_content:'more private reasoning'},finish_reason:'stop'}]});
  }});
  assert.equal(await client.complete([],'查知识库',{thinking:{type:'enabled'},tools:[tool],onToolCall:()=> '已查到证据'}),'证据回答');
  assert.equal(attempts,2);
});

test('SSE 正文不会被解析成工具；只接受声明过的完整正式调用', () => {
  const c = createCollector({ allowedTools: ['lookup'] });
  c.consume({ type: 'text-delta', text: '<tool_call>not executable</tool_call>' });
  c.consume({ type: 'tool-input-start', id: 'call_1', toolName: 'lookup' });
  c.consume({ type: 'tool-input-delta', id: 'call_1', delta: '{broken' });
  c.consume({ type: 'tool-call', toolCallId: 'call_1', toolName: 'lookup', input: { query: 'real' } });
  c.consume(end('tool-calls'));
  assert.equal(c.result().message.tool_calls.length, 1);
  assert.equal(c.result().message.tool_calls[0].function.arguments, '{"query":"real"}');
  assert.equal(c.result().message.content, '<tool_call>not executable</tool_call>');
  for (const event of [
    { type: 'tool-call', toolCallId: 'x', toolName: 'shell', input: {} },
    { type: 'tool-call', toolCallId: 'x', toolName: 'lookup', input: 'bad' },
    { type: 'tool-call', toolCallId: 'x', toolName: 'lookup', input: {}, providerExecuted: true },
  ]) assert.throws(() => createCollector({ allowedTools: ['lookup'] }).consume(event), { code: 'invalid_upstream_tool' });
});

test('拒绝缺失 finish、截断、未知事件、冲突工具、未完工具和无用量响应', () => {
  const cases = [
    [{ type: 'text-delta', text: 'partial' }],
    [{ type: 'text-delta', text: 'partial' }, end('length')],
    [{ type: 'text-delta', text: 'answer' }, { type: 'finish', finishReason: 'stop' }],
    [{ type: 'tool-input-start', id: 'x' }, end('tool-calls')],
    [end('tool-calls')], [end()], [{ type: 'unknown-event' }],
    [{ type: 'text-delta', text: 'partial' }, { type: 'error', error: { message: 'private secret' } }],
    [{ type: 'tool-call', toolCallId: 'x', toolName: 'lookup', input: {} }, { type: 'tool-call', toolCallId: 'x', toolName: 'lookup', input: { changed: true } }],
  ];
  for (const events of cases) assert.throws(() => { const c = createCollector({ allowedTools: ['lookup'] }); for (const e of events) c.consume(e); c.result(); }, { status: 502 });
  assert.equal(normalizeUsage({ inputTokens: 5, outputTokens: 2, inputTokenDetails: { cacheReadTokens: 6 } }), null);
});

test('官方协议允许 finish 后的元数据尾帧，仍拒绝正文、工具、重复结束和错误尾帧', () => {
  const c = createCollector({ allowedTools: ['lookup'] });
  c.consume({ type: 'tool-call', toolCallId: 'call_1', toolName: 'lookup', input: { query: '蕾忍' } });
  c.consume(end('tool-calls'));
  const expected = c.result();
  c.consume({ type: 'provider-metadata', providerMetadata: { arbitrary: { text: 'not an answer', inputTokens: 999 } } });
  c.consume({ type: 'cache-write-tokens', cacheWriteTokens: 50 });
  assert.deepEqual(c.result(), expected);
  for (const event of [{ type: 'text-delta', text: 'late' },
    { type: 'tool-call', toolCallId: 'late', toolName: 'lookup', input: {} }, end(),
    { type: 'error' }, { type: 'abort' }, { type: 'unknown-trailer' }]) {
    assert.throws(() => c.consume(event), { status: 502 });
  }
});

const sse = events => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\r\n\r\n`).join('');
test('实际 SSE 字节边界、UTF8、usage 与分阶段耗时可解析，仅发一次固定 URL 请求', async () => {
  const text = sse([{ type: 'start' }, { type: 'text-delta', text: '龙玉涛\nA  B' }, { type: 'finish-step', usage }, end(), '[DONE]']);
  const bytes = new TextEncoder().encode(text); let index = 0, calls = 0, metrics;
  const response = new Response(new ReadableStream({ pull(c) { if (index >= bytes.length) c.close(); else { c.enqueue(bytes.slice(index, index + 3)); index += 3; } } }), { headers: { 'Content-Type': 'text/event-stream' } });
  const result = await requestUpstream({ body: body(), apiKey: 'eval-private-key', ...wireOptions,
    onMetrics: value => { metrics = value; }, fetchImpl: async (url, options) => {
      calls++; assert.equal(url, UPSTREAM_URL); assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer eval-private-key');
      assert.equal(JSON.parse(options.body).params.system, ' '); return response;
    } });
  assert.equal(calls, 1); assert.equal(result.message.content, '龙玉涛\nA  B');
  assert.deepEqual(result.usage, { prompt_tokens: 100, completion_tokens: 8, total_tokens: 108, prompt_tokens_details: { cached_tokens: 40 } });
  assert.equal(metrics.upstreamStatus, 200); assert.ok(metrics.durationMs >= metrics.firstTextMs);
  assert.ok(!JSON.stringify(metrics).includes('eval-private-key')); assert.ok(!JSON.stringify(metrics).includes('龙玉涛'));
});

test('HTTP 错误、断流和取消不会重试、泄漏上游正文或返回部分成功', async () => {
  let calls = 0;
  await assert.rejects(requestUpstream({ body: body(), apiKey: 'secret', ...wireOptions, fetchImpl: async () => {
    calls++; return new Response('secret reflected from upstream', { status: 403 });
  } }), error => error.status === 403 && error.code === 'upstream_http_403' && !error.message.includes('secret'));
  assert.equal(calls, 1);
  await assert.rejects(requestUpstream({ body: body(), apiKey: 'secret', ...wireOptions, fetchImpl: async () =>
    new Response(sse([{ type: 'text-delta', text: 'partial' }, '[DONE]']), { headers: { 'Content-Type': 'text/event-stream' } }) }), { code: 'incomplete_upstream_stream' });
  const controller = new AbortController();
  const pending = requestUpstream({ body: body(), apiKey: 'secret', ...wireOptions, signal: controller.signal, fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  }) });
  controller.abort(); await assert.rejects(pending, { code: 'client_cancelled' });
});

test('内部接口的裸 JSON 行与标准 SSE 使用相同的完整事件校验', async () => {
  const events = [{ type: 'start' }, { type: 'text-delta', delta: 'A  B\n龙玉涛' }, { ...end(), finishReason: '', rawFinishReason: 'stop' }];
  const result = await requestUpstream({ body: body(), apiKey: 'secret', ...wireOptions, fetchImpl: async () =>
    new Response(events.map(e => JSON.stringify(e)).join('\r\n'), { headers: { 'Content-Type': 'text/event-stream' } }) });
  assert.equal(result.message.content, 'A  B\n龙玉涛'); assert.equal(result.usage.prompt_tokens, 100);
  await assert.rejects(requestUpstream({ body: body(), apiKey: 'secret', ...wireOptions, fetchImpl: async () =>
    new Response(JSON.stringify({ type: 'text-delta', text: 'unfinished' }), { headers: { 'Content-Type': 'text/event-stream' } }) }), { code: 'incomplete_upstream_stream' });
});

test('空闲超时有界、单次尝试，不泄漏响应内容', async () => {
  let calls = 0;
  await assert.rejects(requestUpstream({ body: body(), apiKey: 'secret', ...wireOptions, idleMs: 10, timeoutMs: 100,
    fetchImpl: async (_url, options) => { calls++; return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason))); } }), { code: 'upstream_idle_timeout' });
  assert.equal(calls, 1);
});

test('上游限额与 Retry-After 保留，HTTP 200 中的结构化限额也能识别', async () => {
  await assert.rejects(requestUpstream({ body: body(), apiKey: 'secret', ...wireOptions, fetchImpl: async () =>
    new Response('private', { status: 429, headers: { 'Retry-After': '7200' } }) }),
  error => error.status === 429 && error.retryAfterSeconds === 7200 && !error.message.includes('private'));
  for (const status of [401, 402, 403, 429]) {
    assert.throws(() => createCollector().consume({ type: 'error', error: JSON.stringify({ status, message: 'private' }) }),
      error => error.status === status && !error.message.includes('private'));
  }
});

test('正式日限额与评测累计限额分开；重启保留已用次数，次日正式配额恢复', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-daily-budget-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { token: 'p'.repeat(40), evalToken: 'e'.repeat(40), credentialFile: path.join(dir, 'prod.key'), evalCredentialFile: path.join(dir, 'eval.key'),
    ledger: path.join(dir, 'ledger.jsonl'), workDir: dir, maxRequests: 1, productionMaxRequestsPerDay: 1, maxInflight: 1, timeoutMs: 25000, idleMs: 12000 };
  writeFileSync(settings.credentialFile, 'prod-key'); writeFileSync(settings.evalCredentialFile, 'eval-key');
  writeFileSync(settings.ledger, JSON.stringify({ kind: 'start', at: '2026-12-08T01:00:00Z', credentialKind: 'evaluation' }) + '\n');
  let time = new Date('2026-12-08T23:59:00Z'), calls = 0;
  const adapter = createHttpAdapter({ settings, now: () => time, upstream: async () => { calls++; throw Error('simulated failure'); } });
  adapter.server.listen(0, '127.0.0.1'); await once(adapter.server, 'listening');
  t.after(() => { adapter.server.closeAllConnections(); adapter.server.close(); });
  const url = `http://127.0.0.1:${adapter.server.address().port}/v1/chat/completions`;
  const send = key => fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify(body()) });
  assert.equal(adapter.state().evaluationReady, false); assert.equal(adapter.state().ready, true);
  assert.equal((await send(settings.evalToken)).status, 503); assert.equal(calls, 0);
  assert.equal((await send(settings.token)).status, 500); assert.equal(calls, 1);
  const blocked = await send(settings.token); assert.equal(blocked.status, 429); assert.equal(blocked.headers.get('retry-after'), '60');
  const resumed = createHttpAdapter({ settings, now: () => time });
  assert.equal(resumed.state().ready, false); assert.equal(resumed.state().attempts, 2);
  time = new Date('2026-12-09T00:00:01Z');
  assert.equal(resumed.state().ready, true); assert.equal(resumed.state().evaluationReady, false);
  assert.equal((await send(settings.token)).status, 500); assert.equal(calls, 2);
});

test('服务鉴权、独立评测凭证、并发排队可取消，持久次数和失败记账', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-adapter-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { token: 'p'.repeat(40), evalToken: 'e'.repeat(40), credentialFile: path.join(dir, 'prod.key'), evalCredentialFile: path.join(dir, 'eval.key'),
    ledger: path.join(dir, 'ledger.jsonl'), workDir: dir, maxRequests: 2, maxInflight: 1, timeoutMs: 25000, idleMs: 12000 };
  writeFileSync(settings.credentialFile, ''); writeFileSync(settings.evalCredentialFile, 'evaluation-upstream-key');
  let calls = 0, release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const adapter = createHttpAdapter({ settings, upstream: async options => {
    calls++; assert.equal(options.apiKey, 'evaluation-upstream-key'); entered();
    await new Promise(resolve => { release = resolve; });
    throw Object.assign(new Error('private raw error'), { code: 'not_trusted' });
  } });
  adapter.server.listen(0, '127.0.0.1'); await once(adapter.server, 'listening');
  t.after(() => { adapter.server.closeAllConnections(); adapter.server.close(); });
  const url = `http://127.0.0.1:${adapter.server.address().port}`;
  const send = (payload = body(), key = settings.evalToken) => fetch(`${url}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify(payload) });
  assert.equal((await send(body(), 'wrong')).status, 401);
  assert.equal((await send(body({ stream: true }))).status, 422);
  assert.equal(calls, 0);
  assert.equal((await send(body(), settings.token)).status, 503);
  const first = send(); await started;
  const abort = new AbortController();
  const queued = fetch(`${url}/v1/chat/completions`, {method:'POST',headers:{Authorization:`Bearer ${settings.evalToken}`},body:JSON.stringify(body()),signal:abort.signal});
  const cancelled = assert.rejects(queued);
  await new Promise(resolve=>setTimeout(resolve,15));assert.equal(calls,1);abort.abort();await cancelled;
  await new Promise(resolve=>setTimeout(resolve,15));release();
  const failed = await first; assert.equal(failed.status, 500); assert.ok(!(await failed.text()).includes('private raw error'));
  assert.equal(adapter.state().attempts, 1);
  const resumed = createHttpAdapter({ settings: { ...settings, maxRequests: 1 } });
  assert.equal(resumed.state().attempts, 1); assert.equal(resumed.state().evaluationReady, false);
  const ledger = readFileSync(settings.ledger, 'utf8');
  assert.ok(ledger.includes('"success":false')); assert.ok(!ledger.includes('evaluation-upstream-key')); assert.ok(!ledger.includes('A  B'));
  writeFileSync(settings.credentialFile, 'evaluation-upstream-key'); assert.equal(adapter.state().evaluationReady, false);
});

test('现有 bot 客户端完整执行 HTTP 工具往返，末尾预算 system 指令保留且两次分别记账', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-tools-e2e-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { token: 'p'.repeat(40), evalToken: 'e'.repeat(40), credentialFile: path.join(dir, 'prod.key'), evalCredentialFile: path.join(dir, 'eval.key'),
    ledger: path.join(dir, 'ledger.jsonl'), workDir: dir, maxRequests: 2, maxInflight: 1, timeoutMs: 25000, idleMs: 12000 };
  writeFileSync(settings.credentialFile, ''); writeFileSync(settings.evalCredentialFile, 'independent-eval-key');
  let upstreamCalls = 0, toolCalls = 0;
  const adapter = createHttpAdapter({ settings, upstream: options => requestUpstream({ ...options, fetchImpl: async (_url, request) => {
    upstreamCalls++; const wire = JSON.parse(request.body);
    let events;
    if (upstreamCalls === 1) {
      assert.equal(wire.params.tools[0].name, 'lookup');
      events = [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'lookup', input: { query: '蕾忍' } }, end('tool-calls')];
    } else {
      assert.equal(wire.params.messages.at(-1).role, 'tool');
      assert.equal(wire.params.messages.at(-1).content[0].output.value, 'verified evidence');
      assert.deepEqual(wire.params.tools, []);
      assert.ok(wire.params.system.includes('本轮工具预算已用完'));
      events = [{ type: 'text-delta', text: 'A  B\nC  D' }, end()];
    }
    events.push({ type: 'provider-metadata', providerMetadata: {} });
    return new Response(events.map(e => JSON.stringify(e)).join('\n'), { headers: { 'Content-Type': 'text/event-stream' } });
  } }) });
  adapter.server.listen(0, '127.0.0.1'); await once(adapter.server, 'listening');
  t.after(() => { adapter.server.closeAllConnections(); adapter.server.close(); });
  const client = new OpenAICompatibleChatClient({ baseUrl: `http://127.0.0.1:${adapter.server.address().port}/v1`, apiKey: settings.evalToken, model: MODEL });
  const reply = await client.complete([], '查蕾忍', { tools: [tool], maxToolRounds: 1, maxToolCalls: 1,
    onToolCall: ({ name, arguments: args }) => { toolCalls++; assert.equal(name, 'lookup'); assert.equal(args.query, '蕾忍'); return 'verified evidence'; } });
  assert.equal(reply, 'A  B\nC  D'); assert.equal(upstreamCalls, 2); assert.equal(toolCalls, 1);
  const rows = readFileSync(settings.ledger, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(r => r.kind === 'start').length, 2);
  assert.equal(rows.filter(r => r.kind === 'finish' && r.success && r.usageKnown).length, 2);
});

test('显式取消本地生产次数上限后仍保留计数和独立评测预算', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-unlimited-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { token: 'p'.repeat(40), evalToken: 'e'.repeat(40), credentialFile: path.join(dir, 'prod.key'), evalCredentialFile: path.join(dir, 'eval.key'),
    ledger: path.join(dir, 'ledger'), workDir: dir, maxRequests: 0, productionMaxRequestsPerDay: null, maxInflight: 1, timeoutMs: 25000, idleMs: 12000 };
  writeFileSync(settings.credentialFile, 'prod'); writeFileSync(settings.evalCredentialFile, 'eval');
  let calls = 0;
  const adapter = createHttpAdapter({ settings, upstream: async () => { calls++; throw Error('offline stub'); },
    quotaFetchImpl: async () => new Response('{}', { status: 503 }) });
  adapter.server.listen(0, '127.0.0.1'); await once(adapter.server, 'listening');
  t.after(() => { adapter.server.closeAllConnections(); adapter.server.close(); });
  const url = `http://127.0.0.1:${adapter.server.address().port}`;
  for (let i = 0; i < 3; i++) assert.equal((await fetch(url + '/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${settings.token}` }, body: JSON.stringify(body()) })).status, 500);
  assert.equal(calls, 3); assert.equal(adapter.state().ready, true); assert.equal(adapter.state().evaluationReady, false);
  const quota = await (await fetch(url + '/quota', { headers: { Authorization: `Bearer ${settings.token}` } })).json();
  assert.equal(quota.localDaily.used, 3); assert.equal(quota.localDaily.cap, null); assert.equal(quota.localDaily.remaining, null);
});

test('后台只占一个槽位；群聊立即进入保留槽并越过排队学习', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'http-priority-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { token: 'p'.repeat(40), evalToken: 'e'.repeat(40), credentialFile: path.join(dir, 'prod.key'), evalCredentialFile: path.join(dir, 'eval.key'),
    ledger: path.join(dir, 'ledger.jsonl'), workDir: dir, maxRequests: 10, maxInflight: 2, timeoutMs: 25000, idleMs: 12000 };
  writeFileSync(settings.credentialFile, ''); writeFileSync(settings.evalCredentialFile, 'fake-key');
  const started = [], releases = new Map();
  const adapter = createHttpAdapter({ settings, upstream: async ({ body }) => {
    const name = body.messages[0].content; started.push(name);
    await new Promise(resolve => releases.set(name, resolve));
    return { message: { content: name }, finishReason: 'stop', usage: {} };
  } });
  adapter.server.listen(0, '127.0.0.1'); await once(adapter.server, 'listening');
  t.after(() => { for (const resolve of releases.values()) resolve(); adapter.server.closeAllConnections(); adapter.server.close(); });
  const url = `http://127.0.0.1:${adapter.server.address().port}/v1/chat/completions`;
  const send = (name, priority) => fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${settings.evalToken}`, 'X-Longtu-Priority': priority },
    body: JSON.stringify(body({ messages: [{ role: 'user', content: name }] })) });
  const until = async check => { for (let i = 0; !check(); i++) { assert.ok(i < 200, 'queue did not progress'); await new Promise(r => setTimeout(r, 5)); } };
  const learning1 = send('learning1', 'background'); await until(() => releases.has('learning1'));
  const learning2 = send('learning2', 'background'); await until(() => adapter.state().waiting === 1);
  assert.deepEqual(started, ['learning1']);
  const reply1 = send('reply1', 'foreground'); await until(() => releases.has('reply1'));
  const reply2 = send('reply2', 'foreground'); await until(() => adapter.state().waitingReplies === 1);
  releases.get('learning1')(); await learning1; await until(() => releases.has('reply2'));
  assert.deepEqual(started, ['learning1', 'reply1', 'reply2']);
  releases.get('reply1')(); await reply1; assert.ok(!releases.has('learning2'));
  releases.get('reply2')(); await reply2; await until(() => releases.has('learning2'));
  releases.get('learning2')(); await learning2; assert.equal(adapter.state().active, 0);
});
