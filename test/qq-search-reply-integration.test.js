import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createQqApiServer } from '../src/qq-api.js';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';
import { SwitchableChatClient } from '../src/chat-provider-switch.js';
import { normalizeTurnPlan } from '../src/reply-turn-planner.js';
import { generateConversationReply } from '../src/reply-engine.js';
import { unresolvedKnowledgeReply } from '../src/knowledge-response-policy.js';

function createService(options) {
  return { service: new QqBotService({
    conversationStore: new ConversationStore(), imageOcrEnabled: false,
    memeStore: { async pick() { return { filename: 'fixture.png', extension: '.png', buffer: Buffer.from('fixture') }; } },
    logger: { log() {}, warn() {}, info() {} }, ...options,
  }) };
}

test('群艾特经 Go 完成知识搜索后，QQ API 返回正文而不是统计字段异常', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qq-go-reply-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json');
  await writeFile(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', userApprovedTrial: true }));
  for (const searchFails of [false, true]) {
    let searches = 0;
    const goCalls = [];
    const chatClient = new SwitchableChatClient({ routeFile,
      official: { isConfigured: true, model: 'deepseek-flash', async complete() { assert.fail('本例应走 Go'); } },
      httpTrial: { isConfigured: true, async complete(_history, _input, options) {
        goCalls.push(options.usageSource);
        if (options.usageSource === 'knowledge-coverage') return JSON.stringify({ sufficient: searches > 0, queries: ['测试角色 技能'] });
        if (options.usageSource === 'knowledge-review') return '{"supported":true}';
        if (options.usageSource === 'knowledge-answer') return JSON.stringify({
          answer: searchFails ? unresolvedKnowledgeReply() : '测试角色有充能技能，装备可以优先补足启动。',
          sourceIds: searchFails ? [] : [1],
        });
        assert.fail(`Unexpected source ${options.usageSource}`);
      } } });
    const { service } = createService({ chatClient, webSearchEnabled: true,
      replyTurnPlanner: { enabled: true, async plan() { return normalizeTurnPlan({ mode: 'explanation', answer_required: true,
        knowledge_kind: 'fact', search: { fact_needed: true, fact_queries: ['测试角色 技能'] } }); } },
      webSearch: { async search() { searches++; if (searchFails) throw Error('模拟搜索故障');
        return { results: [{ url: 'https://example.com/character', title: '测试角色', description: '测试角色具有充能技能。' }] };
      } } });
    const logs = []; service.logger = { log: text => logs.push(text), warn: text => logs.push(text), info() {} };
    const server = createQqApiServer({ apiToken: 'local-test', service });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/qq/message`, {
        method: 'POST', headers: { Authorization: 'Bearer local-test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_id: `go-search-${searchFails}`, message_type: 'group', group_id: 'fixture-group',
          user_id: 'fixture-user', bot_user_id: 'fixture-bot', mentions: [{ user_id: 'fixture-bot' }], text: '测试角色的技能怎么搭配装备？' }),
      });
      const reply = await response.json();
      assert.equal(response.status, 200); assert.equal(reply.ok, true); assert.equal(reply.mode, 'grounded-knowledge');
      const answer = reply.messages.filter(m => m.type === 'text').map(m => m.text).join('\n');
      if (searchFails) {
        assert.equal(answer, unresolvedKnowledgeReply());
        assert.doesNotMatch(answer, /充能技能/);
      } else assert.match(answer, /充能技能/);
      assert.equal(searches, 1);
      assert.deepEqual(goCalls, ['knowledge-coverage', 'knowledge-answer', 'knowledge-review']);
      assert.ok(logs.some(text => text.includes('QQ 联网检索')));
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
});

test('引用解释分支保留完整搜索统计，包含未检索与已检索两种情况', async () => {
  for (const needsEvidence of [false, true]) {
    const phrase = '你舍得打破这份宁静吗？';
    let searches = 0;
    const calls = [];
    const result = await generateConversationReply({
      content: needsEvidence ? '这句最早出自哪里' : '解释一下刚才那句',
      personaReferences: [{ id: 'ref-1', text: phrase }, { id: 'ref-2', text: '不能带入的无关资料' }],
      turnPlan: normalizeTurnPlan({ knowledge_kind: needsEvidence ? 'fact' : 'persona',
        reference_use: { kind: 'explain', ids: ['ref-1'] }, search: { fact_needed: needsEvidence } }),
      webSearch: { async search() { searches++; return { results: [{url:'https://example.com/quote',title:'原文',description:'原文及语境'}] }; } },
      chatClient: { isConfigured: true, async complete(history, input, options) {
        calls.push({ input, options });
        if (options.usageSource === 'knowledge-coverage') return JSON.stringify({sufficient: searches > 0, queries: [phrase]});
        if (options.usageSource === 'knowledge-review') return '{"supported":true}';
        return JSON.stringify({ answer: '字面是在问要不要打断当前安静；单凭这句话不能确定出处。', sourceIds: searches ? [1] : [] });
      } },
    });
    assert.equal(result.mode, 'reference-answer');
    assert.equal(result.searchAttempted, needsEvidence);
    assert.equal(searches, Number(needsEvidence));
    assert.equal(calls.length, needsEvidence ? 4 : 2);
    assert.ok(calls.every(call => call.input.includes(phrase)));
    assert.equal(JSON.stringify(calls).includes('不能带入的无关资料'), false);
    assert.deepEqual(result.references, needsEvidence ? ['https://example.com/quote'] : []);
    assert.equal(result.searchResult.resultCount, Number(needsEvidence));
    assert.equal(result.searchResult.endpoint, needsEvidence ? 'https://example.com/quote' : '');
    assert.equal(result.searchMode, needsEvidence ? 'general' : '');
  }
});

