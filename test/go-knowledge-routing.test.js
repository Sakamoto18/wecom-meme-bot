import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RocoKnowledge } from '../src/roco-knowledge.js';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';
import { normalizeTurnPlan, canAnswerFromLocalLanguage } from '../src/reply-turn-planner.js';
import { OpenAICompatibleChatClient } from '../src/chat-client.js';
import { SwitchableChatClient } from '../src/chat-provider-switch.js';
import { MODEL, buildWireRequest } from '../services/commandcode-http-adapter/protocol.mjs';
import { generateConversationReply } from '../src/reply-engine.js';

const quiet = { log() {}, warn() {} };
// Public evolution excerpts already present in the production snapshot.
const specimens = [
  { name: '小丑豆豆', evidence: '进化小丑豆豆初阶 · 恶LV16 跟随1分钟小丑兔二阶 · 恶LV36 进化小丑公爵三阶 · 恶',
    answer: '小丑豆豆到16级并跟随1分钟后进化成小丑兔，小丑兔36级进化成小丑公爵。' },
  { name: '公平鸽', evidence: '进化公平鸽初阶 · 普通', answer: '本地图鉴的进化栏只有公平鸽自身，没有列出下一阶或进化条件。' },
];

function fixture(t, respond) {
  const dir = mkdtempSync(path.join(tmpdir(), 'go-knowledge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databaseFilePath = path.join(dir, 'roco.sqlite');
  const db = new DatabaseSync(databaseFilePath);
  db.exec('CREATE TABLE metadata(value TEXT); CREATE TABLE entries(payload TEXT)');
  db.prepare('INSERT INTO metadata VALUES (?)').run(JSON.stringify({ version: 1, importedAt: '2026-11-18', counts: { pet: 2 } }));
  for (const specimen of specimens) db.prepare('INSERT INTO entries VALUES (?)').run(JSON.stringify({
    id: `pet:${specimen.name}`, name: specimen.name, kind: 'pet', fields: { name: specimen.name },
    sections: { 进化: specimen.evidence }, url: `https://wiki.biligame.com/nrc/${encodeURIComponent(specimen.name)}`,
  }));
  db.close();
  const routeFile = path.join(dir, 'route.json');
  writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', userApprovedTrial: true }));
  const phase = new AsyncLocalStorage(), captured = [];
  const makeClient = go => new OpenAICompatibleChatClient({ apiKey: 'offline', model: go ? MODEL : 'deepseek-flash',
    baseUrl: go ? 'https://go.invalid' : 'https://official.invalid', systemPrompt: '【系统规则标记】遵循 bot 原有规则。',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      const row = { go, source: phase.getStore(), body,
        wire: go ? buildWireRequest(body, { sessionId: 'fixture', workingDir: 'fixture' }) : null };
      captured.push(row);
      return Response.json({ choices: [{ message: { content: await respond(row) }, finish_reason: 'stop' }] });
    } });
  const routed = new SwitchableChatClient({ routeFile, official: makeClient(false), httpTrial: makeClient(true), logger: quiet });
  return { captured,
    rocoKnowledge: new RocoKnowledge({ databaseFilePath, logger: quiet }),
    chatClient: { isConfigured: true, complete: (history, input, options = {}) => phase.run(options.usageSource,
      () => routed.complete(history, input, options)) } };
}

for (const specimen of specimens) for (const kind of ['fact', 'banter']) {
  test(`${specimen.name}: understood local wording cannot bypass actual knowledge retrieval (${kind})`, async t => {
    const f = fixture(t, ({ source, body, wire }) => {
      const input = JSON.parse(body.messages.at(-1).content);
      if (source === 'roco-route') {
        assert.ok(input.catalogue.some(([id]) => id === `pet:${specimen.name}`));
        return JSON.stringify({ relevant: true, confidence: .99, ids: [`pet:${specimen.name}`], sections: ['进化'] });
      }
      if (source === 'roco-evidence-coverage') return '{"domain":"roco","sufficient":true}';
      if (source === 'roco-game-knowledge') {
        assert.equal(input.evidence.records[0].章节.进化, specimen.evidence);
        assert.ok(wire.params.messages.some(m => m.content.some(c => c.text?.includes(specimen.evidence))));
        for (const marker of ['系统规则标记', '全局人格标记', '群内人格标记']) assert.ok(wire.params.system.includes(marker));
        return specimen.answer;
      }
      if (source === 'roco-grounding-review' || source === 'knowledge-review') return '{"supported":true}';
      // This is the broken path: without retrieval it can only give an empty answer.
      if (source === 'knowledge-answer' || source === 'knowledge-repair') return '{"answer":"没有查到资料","sourceIds":[]}';
      if (source === 'knowledge-coverage') return '{"sufficient":false}';
      assert.fail(`Unexpected stage ${source}`);
    });
    const service = new QqBotService({ ...f, conversationStore: new ConversationStore(), imageOcrEnabled: false,
      webSearchEnabled: false, memeStore: {}, logger: quiet,
      personaManager: { contextFor: () => '群内人格标记', priorityContextFor: () => '全局人格标记' },
      replyTurnPlanner: { enabled: true, async plan() { return normalizeTurnPlan({ knowledge_kind: kind,
        mode: 'explanation', local_language: { understood: true, meaning: '把当前对象叫法理解为一个游戏角色',
          ...(kind === 'fact' ? { answers_current_request: true } : {}) } }); } },
    });
    const result = await service.handleMessage({ message_type: 'group', group_id: 'test', user_id: 'user',
      bot_user_id: 'bot', mentions: [{ user_id: 'bot' }], text: `${specimen.name}怎么进化` });
    assert.equal(result.mode, 'game-knowledge');
    assert.equal(result.messages.filter(m => m.type === 'text').map(m => m.text).join(''), specimen.answer);
    assert.deepEqual(f.captured.map(row => row.source), ['roco-route', 'roco-evidence-coverage', 'roco-game-knowledge', 'roco-grounding-review']);
    assert.equal(f.captured.find(row => row.source === 'roco-game-knowledge').go, true);
    assert.equal(f.captured.find(row => row.source === 'roco-evidence-coverage').go, false); // 12s deadline uses official.
  });
}

test('Go wire carries full ordinary bot rules, knowledge and context without a coding wrapper', async t => {
  const f = fixture(t, () => '这回有头绪了，照这个方向试。');
  const result = await generateConversationReply({ chatClient: f.chatClient, content: '今天过得怎么样', modelInput: '今天过得怎么样',
    history: [{ role: 'user', content: '历史消息标记' }], knowledgeContext: '静态知识标记：A  B\n第二行',
    personaContext: '群内人格标记', priorityPersonaContext: '全局人格标记', memorySummary: '记忆摘要标记',
    webSearchEnabled: false });
  assert.ok(result.answer);
  const { body, wire } = f.captured.find(row => row.source === 'conversation-reply');
  assert.ok(wire, JSON.stringify({ thinking: body.thinking, maxTokens: body.max_tokens,
    bytes: Buffer.byteLength(JSON.stringify(body.messages)), messages: body.messages.map(m => ({ role: m.role, type: typeof m.content })) }));
  assert.equal(wire.params.system, body.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n'));
  for (const marker of ['系统规则标记', '机器人角色基础知识', '静态知识标记：A  B\n第二行', '全局人格标记', '群内人格标记', '记忆摘要标记']) {
    assert.ok(wire.params.system.includes(marker), marker);
  }
  assert.ok(wire.params.messages.some(m => m.content.some(c => c.text === '历史消息标记')));
  assert.equal(wire.memory, null); assert.equal(wire.skills, null); assert.equal(wire.taste, null);
});

test('genuine local wordplay still skips unnecessary game and web lookup', async t => {
  const f = fixture(t, ({ source }) => source === 'knowledge-review' ? '{"supported":true}'
    : '{"answer":"行，这回有头猪了。","sourceIds":[]}');
  const service = new QqBotService({ ...f, conversationStore: new ConversationStore(), imageOcrEnabled: false,
    webSearch: { search() { assert.fail('wordplay must not search'); } }, memeStore: {}, logger: quiet,
    replyTurnPlanner: { enabled: true, async plan() { return normalizeTurnPlan({ knowledge_kind: 'banter',
      local_language: { understood: true, meaning: '头猪就是头绪', answers_current_request: true } }); } },
  });
  const result = await service.handleMessage({ message_type: 'private', user_id: 'user', text: '头猪就是头绪啊' });
  assert.equal(result.mode, 'local-language');
  assert.deepEqual(f.captured.map(row => row.source), ['knowledge-answer', 'knowledge-review']);
});

test('local-answer permission requires a complete and consistent semantic plan', () => {
  const base = { knowledge_kind: 'banter', local_language: { understood: true, meaning: '群内用法', answers_current_request: true } };
  assert.equal(canAnswerFromLocalLanguage(normalizeTurnPlan(base)), true);
  for (const overrides of [
    { knowledge_kind: 'fact' }, { knowledge_kind: 'meme' },
    { local_language: { understood: true, meaning: '群内用法' } },
    { local_language: { understood: true, meaning: '群内用法', answers_current_request: false } },
    { search: { fact_needed: true } }, { search: { culture_needed: true } },
    { search: { fact_queries: ['测试角色的培养资料'] } },
  ]) assert.equal(canAnswerFromLocalLanguage(normalizeTurnPlan({ ...base, ...overrides })), false);
});
