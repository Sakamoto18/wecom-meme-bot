import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { OpenAICompatibleChatClient, ChatProviderError } from '../src/chat-client.js';
import { SwitchableChatClient } from '../src/chat-provider-switch.js';
import { answerKnowledgeQuestion } from '../src/knowledge-answer.js';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';
import { createQqApiServer } from '../src/qq-api.js';
import { normalizeReplyResult } from '../src/reply-resilience.js';
import { generateConversationReply } from '../src/reply-engine.js';

const quiet = { log() {}, warn() {}, info() {}, error() {} };
const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
const call = (id = 'call-1', args = '{}') => ({ id, type: 'function', function: { name: 'lookup', arguments: args } });
const envelope = (message, finish_reason) => ({ choices: [{ message, ...(finish_reason ? { finish_reason } : {}) }] });
function client(fetchImpl) {
  return new OpenAICompatibleChatClient({ apiKey: 'offline', baseUrl: 'https://offline.invalid', model: 'fixture', fetchImpl });
}
function switcher(t, go, official, logger = quiet) {
  const dir = mkdtempSync(path.join(tmpdir(), 'go-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json');
  writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', userApprovedTrial: true }));
  return new SwitchableChatClient({ routeFile, httpTrial: go, official, logger });
}

for (const [name, payload] of [
  ['object content', envelope({ content: { text: 'bad' } })],
  ['array content', envelope({ content: ['bad'] })],
  ['truncated content', envelope({ content: 'partial answer' }, 'length')],
  ['filtered content', envelope({ content: 'partial answer' }, 'content_filter')],
  ['non-array tool calls', envelope({ content: 'bad', tool_calls: {} })],
  ['invalid later arguments', envelope({ tool_calls: [call(), call('call-2', '{bad')] })],
  ['null arguments', envelope({ tool_calls: [call('call-1', 'null')] })],
  ['array arguments', envelope({ tool_calls: [call('call-1', '[]')] })],
  ['unknown function', envelope({ tool_calls: [{ ...call(), function: { name: 'unknown', arguments: '{}' } }] })],
  ['missing id', envelope({ tool_calls: [{ ...call(), id: '' }] })],
  ['duplicate id', envelope({ tool_calls: [call(), call()] })],
]) {
  test(`provider schema rejects ${name} before any tool side effects`, async () => {
    let usage = 0, invoked = 0;
    await assert.rejects(client(async () => Response.json(payload)).complete([], 'test', {
      tools, onUsage() { usage++; }, onToolCall() { invoked++; return 'done'; },
    }), ChatProviderError);
    assert.equal(invoked, 0); assert.equal(usage, 1);
  });
}

test('malformed Go output falls back once; even a broken logger cannot block recovery', async t => {
  let go = 0, official = 0;
  const chat = switcher(t,
    client(async () => { go++; return Response.json(envelope({ content: {} })); }),
    client(async () => { official++; return Response.json(envelope({ content: '完整回答' })); }),
    { warn() { throw Error('log unavailable'); } });
  assert.equal(await chat.complete([], 'test'), '完整回答');
  assert.equal(go, 1); assert.equal(official, 1);
});

test('malformed response after a tool resumes official with completed results and no replay', async t => {
  let go = 0, invoked = 0;
  const chat = switcher(t,
    client(async () => Response.json(++go === 1 ? envelope({ tool_calls: [call()] }) : envelope({ content: {} }))),
    client(async (_url, request) => {
      const body = JSON.parse(request.body);
      assert.equal(body.messages.filter(m => m.role === 'tool').length, 1);
      assert.equal(body.messages.find(m => m.role === 'tool').content, 'already done');
      assert.equal(body.tool_choice, 'none');
      return Response.json(envelope({ content: '已完成' }));
    }));
  assert.equal(await chat.complete([], 'test', { tools, maxToolRounds: 1, maxToolCalls: 1,
    onToolCall() { invoked++; return 'already done'; } }), '已完成');
  assert.equal(invoked, 1);
});

for (const [name, options] of [['none', { toolChoice: 'none' }], ['exhausted', { maxToolCalls: 0 }]]) {
  test(`tool choice ${name} cannot execute a provider's forbidden tool`, async () => {
    let invoked = 0;
    await assert.rejects(client(async () => Response.json(envelope({ tool_calls: [call()] }))).complete([], 'test', {
      tools, ...options, onToolCall() { invoked++; },
    }), ChatProviderError);
    assert.equal(invoked, 0);
  });
}

for (const name of ['cycle', 'bigint']) {
  test(`unserializable ${name} tool result keeps the action recorded and continues`, async () => {
    let requests = 0, invoked = 0;
    const chat = client(async (_url, request) => {
      if (++requests === 1) return Response.json(envelope({ tool_calls: [call()] }));
      const body = JSON.parse(request.body);
      assert.match(body.messages.find(m => m.role === 'tool').content, /已执行.*不可重复/);
      return Response.json(envelope({ content: '操作已执行，结果暂不可读取。' }));
    });
    await chat.complete([], 'test', { tools, onToolCall() {
      invoked++; const result = { value: 1n };
      if (name === 'cycle') { delete result.value; result.self = result; }
      return result;
    } });
    assert.equal(invoked, 1); assert.equal(requests, 2);
  });
}

const source = { url: 'https://example.com/source', description: '可核实资料' };
for (const [stage, invalid] of [
  ['coverage', null], ['coverage', []], ['coverage', { sufficient: false, missing: 'wrong type' }],
  ['answer', null], ['answer', { answer: { fake: true } }], ['answer', []],
  ['review', null], ['review', { supported: 'true' }],
]) {
  test(`knowledge ${stage} handles ${JSON.stringify(invalid)} without publishing invalid facts`, async () => {
    let count = 0;
    const result = await answerKnowledgeQuestion({ question: '测试问题', sources: [source], webSearchEnabled: false,
      chatClient: { async complete(_h, _input, options) {
        count++;
        const current = options.usageSource.replace('knowledge-', '');
        if (current === stage || (stage === 'answer' && current === 'repair')) return JSON.stringify(invalid);
        return JSON.stringify(current === 'coverage' ? { sufficient: false, missing: ['依据不足'] }
          : current === 'review' ? { supported: stage !== 'coverage' }
            : { answer: '尚未核实的断言', sourceIds: [1] });
      } } });
    assert.equal(result.checked, false);
    assert.doesNotMatch(result.answer, /尚未核实的断言|\[object Object\]/);
    assert.ok(count <= 5);
  });
}

test('invalid structured Go answer uses official fallback inside the existing request boundary', async t => {
  let go = 0, official = 0;
  const chat = switcher(t, client(async () => { go++; return Response.json(envelope({ content: 'null' })); }),
    client(async (_url, request) => {
      official++; const { messages } = JSON.parse(request.body);
      const reviewing = messages[0].content.includes('核对草稿');
      return Response.json(envelope({ content: JSON.stringify(reviewing ? { supported: true }
        : { answer: '龙图表情包里的那张脸，群里叫龙玉涛。', sourceIds: [] }) }));
    }));
  const result = await answerKnowledgeQuestion({ question: '龙玉涛是谁', kind: 'persona', chatClient: chat });
  assert.equal(result.checked, true); assert.match(result.answer, /龙玉涛/);
  // The malformed draft must not divert the separate review call from Go.
  assert.equal(go, 2); assert.equal(official, 2);
});

for (const fault of ['append', 'async-append', 'logger', 'summary', 'async-summary', 'feedback']) {
  test(`QQ API keeps generated formatted text when optional ${fault} fails`, async t => {
    const store = new ConversationStore();
    const answer = '搭配建议：\n\n- 第一项  保留空格\n- 第二项：保留换行';
    if (fault === 'append') store.appendExchange = () => { throw Error('disk full'); };
    if (fault === 'async-append') store.appendExchange = async () => { throw Error('disk full'); };
    const service = new QqBotService({ conversationStore: store, imageOcrEnabled: false, webSearchEnabled: false,
      chatClient: { isConfigured: true, async complete() { return answer; } }, memeStore: {},
      logger: fault === 'logger' ? Object.fromEntries(['log', 'warn', 'info', 'error'].map(key => [key, () => { throw Error('logger failed'); }])) : quiet });
    if (fault === 'summary') service.scheduleMemorySummary = () => { throw Error('summary failed'); };
    if (fault === 'async-summary') service.scheduleMemorySummary = async () => { throw Error('summary failed'); };
    if (fault === 'feedback') service.rememberAbstractAssociationFeedback = () => { throw Error('cache failed'); };
    const server = createQqApiServer({ apiToken: 'offline', service });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/qq/message`, {
      method: 'POST', headers: { Authorization: 'Bearer offline', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: fault, message_type: 'private', user_id: 'fixture', text: '给出搭配建议' }),
    });
    const result = await response.json();
    assert.equal(response.status, 200); assert.equal(result.ok, true);
    assert.equal(result.messages.filter(m => m.type === 'text').map(m => m.text).join('\n'), answer);
    await new Promise(resolve => setImmediate(resolve));
  });
}

test('all early reply modes share safe diagnostics while preserving text and explicit silence', () => {
  const answer = '说明：\n\n- 保留  空格\n```js\n  const x = 1;\n```';
  for (const mode of ['model', 'pure-mention', 'idle-mention', 'generated-attack', 'protected-identity',
    'grounded-knowledge', 'reference-answer', 'local-language', 'game-knowledge', 'general-knowledge',
    'web-knowledge', 'longtu-knowledge', 'learning-pending']) {
    const result = normalizeReplyResult({ mode, answer, searchAttempted: true, searchResult: null,
      naturalnessIssues: 'bad', groundingQueries: {}, review: { valid: false, issues: null } });
    assert.equal(result.answer, answer); assert.equal(result.searchResult?.resultCount, undefined);
    assert.deepEqual(result.naturalnessIssues, []); assert.equal(result.review.valid, false);
    assert.doesNotThrow(() => result.review.issues.join('|'));
  }
  assert.equal(normalizeReplyResult({ mode: 'learning-pending', answer: '' }).answer, '');
  for (const invalid of [null, {}, { mode: 'model', answer: '' }, { mode: 'model', answer: {} }]) {
    assert.throws(() => normalizeReplyResult(invalid), TypeError);
  }
});

test('a new addressed question gets a nonempty answer without repeating the learning reminder call', async () => {
  const result = await generateConversationReply({ content: '学一下这个视频',
    videoLearningRequest: { directLink: true, preferredUrl: 'https://www.bilibili.com/video/BV1aa411c7xx' },
    videoLearningGate: () => ({ action: 'silent', taskKey: 'pending-task' }),
    chatClient: { isConfigured: true, async complete() { assert.fail('joined task needs no new reminder generation'); } },
    webSearchEnabled: false });
  assert.equal(result.mode, 'learning-pending'); assert.ok(result.answer.trim());
});

test('summary failures are observed, never detached unhandled rejections', async () => {
  for (const asynchronous of [false, true]) {
    const store = new ConversationStore();
    store.scheduleSummary = store.scheduleMemberMemory = asynchronous
      ? async () => { throw Error('summary failure'); } : () => { throw Error('snapshot failure'); };
    const service = new QqBotService({ conversationStore: store, chatClient: { isConfigured: true }, memeStore: {}, logger: quiet });
    await service.scheduleMemorySummary('fixture');
    await service.scheduleMemberMemorySummary('group', 'member');
  }
});

test('ordinary @ and private replies work with Go or official fallback on both QQ identities', async t => {
  for (const officialIdentity of [false, true]) for (const group of [false, true]) for (const failGo of [false, true]) {
    let go = 0, official = 0;
    const chatClient = switcher(t, client(async () => {
      go++;
      return failGo ? Response.json({ error: { message: 'quota' } }, { status: 429 })
        : Response.json(envelope({ content: '今天过得还挺充实。' }));
    }), client(async () => { official++; return Response.json(envelope({ content: '今天过得还挺充实。' })); }));
    const service = new QqBotService({ chatClient, conversationStore: new ConversationStore(),
      imageOcrEnabled: false, webSearchEnabled: false, memeStore: {}, logger: quiet });
    const bot = officialIdentity ? 'qqofficial:123:user:bot' : 'bot';
    const result = await service.handleMessage({ message_id: 'fixture', message_type: group ? 'group' : 'private',
      group_id: officialIdentity ? 'qqofficial:123:group:test' : 'group', user_id: 'fixture-user',
      bot_user_id: bot, mentions: group ? [{ user_id: bot }] : [], text: '今天过得怎么样' });
    assert.equal(result.messages[0].text, '今天过得还挺充实。');
    assert.equal(go, 1); assert.equal(official, Number(failGo));
  }
});
