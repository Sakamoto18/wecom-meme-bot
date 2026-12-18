import test from 'node:test';
import assert from 'node:assert/strict';
import { SwitchableChatClient } from '../src/chat-provider-switch.js';
import { budgetQqCall, withQqReplyBudget, markQqReplyStarted, setQqReplyKnowledge, qqReplyTiming } from '../src/qq-reply-budget.js';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';
import { ReplyTurnPlanner } from '../src/reply-turn-planner.js';

const opt = usageSource => ({ usageSource, timeoutMs: 25_000 });
test('queue time counts against one deadline, parallel selectors and post-draft work never reset it', async () => {
  let now = 500;
  await withQqReplyBudget(async () => {
    now += 2300;
    markQqReplyStarted();
    const a = budgetQqCall(opt('roco-route'));
    assert.equal(a.timeoutMs, 5200);
    now += 2400;
    for (const name of ['tieba-style-recall', 'meme-recall', 'association-transfer']) {
      assert.equal(budgetQqCall(opt(name)).deadlineAt, a.deadlineAt);
    }
    now += 2600;
    assert.throws(() => budgetQqCall(opt('tieba-style-select')), { name: 'ReplyBudgetExceeded' });
    assert.equal(qqReplyTiming().queueMs, 2300);
    now += 7600;
    const finish = budgetQqCall(opt('longtu-semantic-retrieve'));
    assert.equal(finish.timeoutMs, 2500);
    now += 1200;
    assert.equal(budgetQqCall(opt('longtu-semantic-select')).timeoutMs, 1300);
    now += 1000;
    assert.throws(() => budgetQqCall(opt('meme-use-review')), { name: 'ReplyBudgetExceeded' });
  }, () => now);
  assert.equal(qqReplyTiming(), null);
  assert.equal(budgetQqCall(opt('tieba-style-recall')).timeoutMs, 25_000);
});

test('late discretionary lookups stop before network or billing, primary evidence and explicit knowledge still work', async () => {
  const sent = [];
  const client = new SwitchableChatClient({ official: { isConfigured: true,
    async complete(_h, _i, options) { sent.push(options.usageSource); return 'fixture'; } } });
  let now = 100;
  const call = name => client.complete([], 'fixture', opt(name));
  await withQqReplyBudget(async () => {
    now += 20_001;
    for (const name of ['longtu-semantic-select', 'association-transfer', 'roco-route', 'meme-recall', 'mention-intent-reply']) {
      await assert.rejects(call(name), { name: 'ReplyBudgetExceeded' });
    }
    assert.deepEqual(sent, []);
    setQqReplyKnowledge({ retrieval: { game: true }, knowledgeKind: 'meme' });
    const required = ['roco-route', 'meme-recall', 'reply-turn-plan', 'conversation-reply', 'image-understanding',
      'tieba-style-extract', 'web-search-tool', 'protected-role-review'];
    for (const name of required) await call(name);
    assert.deepEqual(sent, required);
    await withQqReplyBudget(async () => { await call('tieba-style-select'); }, () => now);
    await assert.rejects(call('tieba-style-select'), { name: 'ReplyBudgetExceeded' });
  }, () => now);
});

test('slow planning still delivers the full draft, skipping overdue styling, association and image calls', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const calls = [];
  const chatClient = new SwitchableChatClient({ official: { isConfigured: true,
    async complete(_h, _input, options) {
      calls.push(options.usageSource);
      if (options.usageSource === 'reply-turn-plan') {
        t.mock.timers.tick(8900);
        return JSON.stringify({ mode: 'banter', confidence: .95, reasoning_needed: false, answer_required: true,
          history_ids: [], style_use: true, retrieval: { game: false, meme: false, association: true } });
      }
      if (options.usageSource === 'conversation-reply') {
        t.mock.timers.tick(9600);
        return '椅子都快给你坐出包浆了。';
      }
      throw Error('unexpected model request');
    } } });
  const logger = { log() {}, info() {}, warn() {} };
  const service = new QqBotService({ chatClient, conversationStore: new ConversationStore(), webSearchEnabled: false,
    replyTurnPlanner: new ReplyTurnPlanner({ chatClient }), logger, imageOcrEnabled: false });
  service.tiebaStyleStore = { catalogue: () => [{ id: 'x', schemaVersion: 2, relation: {}, context: '上文', reply: '举例' }] };
  service.longtuSemanticIndex = { select: () => chatClient.complete([], '', opt('longtu-semantic-select')) };
  const result = await service.handleMessage({ message_type: 'group', group_id: 'g', user_id: 'u', bot_user_id: 'bot',
    message_id: 'slow', text: '又坐了一天办公室', mentions: [{ user_id: 'bot' }] });
  assert.deepEqual(calls, ['reply-turn-plan', 'conversation-reply']);
  assert.equal(result.messages[0].text, '椅子都快给你坐出包浆了。');
  assert.equal(result.reply_timing.backend_ms, 18_500);
});
