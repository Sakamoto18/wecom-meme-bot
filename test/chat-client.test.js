import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAICompatibleChatClient } from '../src/chat-client.js';

test('OpenAI 兼容客户端携带角色、历史与当前消息', async () => {
  let capturedUrl;
  let capturedOptions;
  const client = new OpenAICompatibleChatClient({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com/',
    model: 'test-model',
    systemPrompt: '你是测试角色',
    fetchImpl: async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return new Response(JSON.stringify({
        choices: [{ message: { content: '测试回复' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const answer = await client.complete([
    { role: 'user', content: '上一问' },
    { role: 'assistant', content: '上一答' },
  ], '这一问', {
    stableSystemPrompt: '稳定回复规则',
    additionalSystemPrompt: '本轮联网摘要',
    revisionSystemPrompt: '根据复核结果重写',
    prioritySystemPrompt: '全局人格最高业务优先级',
    thinking: { type: 'disabled' },
  });
  const body = JSON.parse(capturedOptions.body);

  assert.equal(answer, '测试回复');
  assert.equal(capturedUrl, 'https://api.example.com/chat/completions');
  assert.equal(capturedOptions.headers.Authorization, 'Bearer test-key');
  assert.equal(body.model, 'test-model');
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.deepEqual(body.messages.map((message) => message.role), [
    'system', 'system', 'system', 'user', 'assistant', 'system', 'system', 'user',
  ]);
  assert.equal(body.messages[1].content, '全局人格最高业务优先级');
  assert.equal(body.messages[2].content, '稳定回复规则');
  assert.equal(body.messages[3].content, '上一问');
  assert.equal(body.messages[4].content, '上一答');
  assert.equal(body.messages[5].content, '本轮联网摘要');
  assert.equal(body.messages[6].content, '根据复核结果重写');
  assert.equal(body.messages.at(-1).content, '这一问');
  assert.deepEqual(body.messages, [
    { role: 'system', content: '你是测试角色' },
    { role: 'system', content: '全局人格最高业务优先级' },
    { role: 'system', content: '稳定回复规则' },
    { role: 'user', content: '上一问' },
    { role: 'assistant', content: '上一答' },
    { role: 'system', content: '本轮联网摘要' },
    { role: 'system', content: '根据复核结果重写' },
    { role: 'user', content: '这一问' },
  ]);
});

test('OpenAI 兼容客户端将上游错误转成可诊断信息', async () => {
  const client = new OpenAICompatibleChatClient({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com',
    model: 'test-model',
    fetchImpl: async () => new Response(JSON.stringify({
      error: { message: '余额不足' },
    }), { status: 402, headers: { 'Content-Type': 'application/json' } }),
  });

  await assert.rejects(
    client.complete([], '你好'),
    /HTTP 402.*余额不足/,
  );
});

test('OpenAI 兼容客户端允许单次请求覆盖角色提示词', async () => {
  let capturedBody;
  const client = new OpenAICompatibleChatClient({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com',
    model: 'test-model',
    systemPrompt: '默认角色',
    fetchImpl: async (url, options) => {
      capturedBody = JSON.parse(options.body);
      return new Response(JSON.stringify({
        choices: [{ message: { content: '整理后的摘要' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  await client.complete([], '需要整理的对话', {
    systemPrompt: '长期记忆整理器',
  });

  assert.equal(capturedBody.messages[0].content, '长期记忆整理器');
  assert.doesNotMatch(capturedBody.messages[0].content, /默认角色/);
});

test('OpenAI 兼容客户端可把模式提示放到历史之后以复用历史前缀', async () => {
  let capturedBody;
  const client = new OpenAICompatibleChatClient({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com',
    model: 'test-model',
    systemPrompt: '固定角色',
    fetchImpl: async (_url, options) => {
      capturedBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    },
  });

  await client.complete([
    { role: 'user', content: '旧问题' },
    { role: 'assistant', content: '旧回答' },
  ], '新问题', {
    cachePrefixSystemPrompt: '共享知识',
    stableSystemPrompt: '本轮模式',
    stableSystemPromptAfterHistory: true,
    additionalSystemPrompt: '本轮资料',
  });

  assert.deepEqual(capturedBody.messages, [
    { role: 'system', content: '固定角色' },
    { role: 'system', content: '共享知识' },
    { role: 'user', content: '旧问题' },
    { role: 'assistant', content: '旧回答' },
    { role: 'system', content: '本轮模式' },
    { role: 'system', content: '本轮资料' },
    { role: 'user', content: '新问题' },
  ]);
});

test('OpenAI 兼容客户端允许单次请求覆盖超时时间', async () => {
  const client = new OpenAICompatibleChatClient({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com',
    model: 'test-model',
    timeoutMs: 5,
    fetchImpl: async (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }),
  });

  await assert.rejects(
    client.complete([], '复杂问题', { timeoutMs: 10 }),
    error => /请求超时（10ms）/.test(error.message) && error.code === 'request_timeout',
  );
});

test('工具调用会回灌 assistant/tool 消息并继续生成最终回答', async () => {
  const requests = [];
  const client = new OpenAICompatibleChatClient({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com',
    model: 'test-model',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (requests.length === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'call-1',
                type: 'function',
                function: { name: 'web_search', arguments: '{"query":"今天日期"}' },
              }],
            },
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: '最终回答' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const answer = await client.complete([], '现在几号', {
    tools: [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }],
    onToolCall: async ({ name, arguments: args }) => `tool:${name}:${args.query}`,
  });

  assert.equal(answer, '最终回答');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].tool_choice, 'auto');
  assert.equal(requests[1].messages.at(-2).role, 'assistant');
  assert.equal(requests[1].messages.at(-2).tool_calls[0].id, 'call-1');
  assert.deepEqual(requests[1].messages.at(-1), {
    role: 'tool',
    tool_call_id: 'call-1',
    content: 'tool:web_search:今天日期',
  });
});

test('工具处理器抛错不会让整轮回复失败', async () => {
  let requestCount = 0;
  const client = new OpenAICompatibleChatClient({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com',
    model: 'test-model',
    fetchImpl: async (_url, options) => {
      requestCount += 1;
      const body = JSON.parse(options.body);
      if (requestCount === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { tool_calls: [{
            id: 'call-2', type: 'function', function: { name: 'web_search', arguments: '{}' },
          }] } }],
        }), { status: 200 });
      }
      const toolMessage = body.messages.find((message) => message.role === 'tool');
      assert.match(toolMessage.content, /工具调用失败/);
      return new Response(JSON.stringify({ choices: [{ message: { content: '降级回答' } }] }), { status: 200 });
    },
  });
  const answer = await client.complete([], '问题', {
    tools: [{ type: 'function', function: { name: 'web_search' } }],
    onToolCall: async () => { throw new Error('upstream down'); },
  });
  assert.equal(answer, '降级回答');
});

test('上游不支持 tools 时去掉工具重试一次', async () => {
  const requests = [];
  const client = new OpenAICompatibleChatClient({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com',
    model: 'test-model',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (requests.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'tools are not supported' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '普通回答' } }] }), { status: 200 });
    },
  });
  const answer = await client.complete([], '问题', {
    tools: [{ type: 'function', function: { name: 'web_search' } }],
    onToolCall: async () => 'unused',
  });
  assert.equal(answer, '普通回答');
  assert.ok(Array.isArray(requests[0].tools));
  assert.equal('tools' in requests[1], false);
});
