import test from 'node:test';
import assert from 'node:assert/strict';
import { Jimp } from 'jimp';
import { ConversationStore } from '../src/conversation-store.js';
import { QqBotService } from '../src/qq-service.js';
import { ReplyTurnPlanner } from '../src/reply-turn-planner.js';

const png = async color => (await new Jimp({ width: 8, height: 8, color }).getBuffer('image/png')).toString('base64');
const [mine, other] = await Promise.all([png(0xff0000ff), png(0x00ff00ff)]);
async function run(ids, { legacy = false } = {}) {
  const calls = [];
  const chatClient = { isConfigured: true, async complete(history, input, options) {
    calls.push({ input, options, history });
    if (options.usageSource === 'reply-image-relevance') return JSON.stringify({ ids });
    if (options.usageSource === 'reply-turn-plan') {
      if (ids === 'timeout') throw Error('timeout');
      return JSON.stringify({ mode: 'banter', confidence: .95, history_ids: [], image_ids: ids,
        retrieval: { game: false, meme: false, association: false }, style_use: false });
    }
    return '这个设计看着挺合适。';
  } };
  const conversationStore = new ConversationStore();
  conversationStore.appendExchange('group:g', '上一轮提问', '上一轮回答');
  const service = new QqBotService({ chatClient, conversationStore, imageOcrEnabled: false,
    replyTurnPlanner: legacy ? null : new ReplyTurnPlanner({ chatClient, logger: {} }), logger: {} });
  const result = await service.handleMessage({ message_type: 'group', group_id: 'g', message_id: 'q',
    user_id: 'u', bot_user_id: 'bot', mentions: [{ user_id: 'bot' }], text: '你觉得这个设计如何',
    recent_group_context: { group_id: 'g', messages: [
      { message_id: 'b', user_id: 'v', sender_name: '乙', text: '乙的图片' },
      { message_id: 'a', user_id: 'u', sender_name: '甲', text: '甲的图片' }],
    images: [{ message_id: 'b', base64: other }, { message_id: 'a', base64: mine }] } });
  assert.ok(result.messages.length);
  const bySource = source => calls.filter(call => call.options.usageSource === source);
  const plans = bySource('reply-turn-plan');
  assert.equal(plans.length, legacy ? 0 : 1);
  assert.equal(bySource('reply-image-relevance').length, legacy ? 1 : 0);
  assert.equal(bySource('reply-context-relevance').length, 0);
  if (!legacy) {
    assert.equal(plans[0].input.filter(block => block.type === 'image_url').length, 2);
    const context = JSON.parse(plans[0].options.sharedContext.split('\n').at(-1));
    assert.equal(context.speakerUserId, 'u');
    assert.deepEqual(context.image_candidates.map(c => [c.sender, c.own]), [['甲', true], ['乙', false]]);
    assert.match(JSON.stringify(context.history_candidates), /上一轮回答/);
  }
  return bySource('conversation-reply').at(-1);
}

test('无引用艾特用一次规划完成图文筛选，只向正文传入显式选中的他人历史图片', async () => {
  const answer = await run([1]);
  assert.equal(answer.input.filter(block => block.type === 'image_url').length, 1);
  assert.match(JSON.stringify(answer.input), /群聊历史图片.*其他成员的相关参考图片.*之前由乙发送/);
  assert.doesNotMatch(JSON.stringify(answer.input), /之前由甲发送/);
});
test('拒选、无选择、非法 ID 及规划超时均不向正文注入候选', async () => {
  for (const ids of [[], undefined, [0, 900], ['1'], 'timeout']) {
    const answer = await run(ids);
    assert.ok(answer);
    assert.doesNotMatch(JSON.stringify(answer.input), /image_url|之前由甲发送|之前由乙发送/);
  }
});
test('未启用规划器仍调用独立历史图片选择', async () => {
  const answer = await run([0], { legacy: true });
  assert.match(JSON.stringify(answer.input), /当前提问人自己的图片.*之前由甲发送/);
});
