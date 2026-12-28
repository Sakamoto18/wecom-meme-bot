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

const group = { message_type: 'group', group_id: 'g', user_id: 'u', bot_user_id: 'bot' };
const originalUrls = input => input.filter(block => block.type === 'image_url').map(block => block.image_url.url);

test('先艾特再补图：先读原图和 OCR，再用一次规划筛选前文，保留联网核实与审核', async () => {
  const calls = [], searches = [];
  const chatClient = { isConfigured: true, async complete(history, input, options) {
    calls.push({ source: options.usageSource, input, options, history });
    switch (options.usageSource) {
      case 'image-understanding':
        return JSON.stringify({ description: '开馆时间通知', visible_text: ['星河博物馆延时开放'] });
      case 'reply-turn-plan':
        return JSON.stringify({ mode: 'verification', knowledge_kind: 'fact', answer_required: true,
          history_ids: [0], search: { fact_needed: true, fact_queries: ['星河博物馆延时开放'] } });
      case 'knowledge-coverage': return '{"sufficient":true}';
      case 'knowledge-answer': return '{"answer":"公告确认延长了开放时间。","sourceIds":[1]}';
      case 'knowledge-review': return '{"supported":true,"needsResearch":false}';
      default: return '{"ids":[]}';
    }
  } };
  const conversationStore = new ConversationStore();
  conversationStore.appendExchange('group:g', '先前问过哪家馆', '相关前文里的馆名');
  conversationStore.appendExchange('group:g', '无关的上一轮插话', '不相关的回答');
  const service = new QqBotService({ chatClient, conversationStore, logger: {},
    replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger: {} }),
    imageOcrEnabled: true, imageOcrRecognizer: async () => ['本地识别的通知标题'],
    webSearchEnabled: true, webSearch: { async search(query, options) {
      searches.push(options.query || query);
      return { results: [{ url: 'https://example.org/notice', description: '公告确认延长了开放时间。' }],
        resultCount: 1, context: '公告确认延长了开放时间。' };
    } } });
  // A prior upload in the group's local image cache must not add an extra
  // selector or be submitted instead of the image attached to this turn.
  assert.equal(service.rememberPayloadContextImages('group:g', { imageBase64s: [other] },
    { msgid: 'old', from: { userid: 'v' } }), 1);
  const bare = await service.handleMessage({ ...group, message_id: 'at', pure_bot_mention: true,
    mentions: [{ user_id: 'bot' }] });
  assert.equal(bare.mode, 'awaiting-followup');
  const result = await service.handleMessage({ ...group, message_id: 'pic', observe_only: true,
    text: '帮我核实一下这个公告', image_base64: mine });
  assert.equal(result.mode, 'grounded-knowledge');
  assert.match(result.messages[0].text, /延长了开放时间/);
  assert.deepEqual(calls.map(c => c.source), ['image-understanding', 'reply-turn-plan',
    'knowledge-coverage', 'knowledge-answer', 'knowledge-review']);
  assert.ok(searches.some(query => query.includes('星河博物馆延时开放')));
  for (const call of calls) assert.deepEqual(originalUrls(call.input), ['data:image/png;base64,' + mine]);
  const [vision, planner, , answer] = calls;
  assert.match(vision.input[0].text, /本地识别的通知标题/);
  assert.match(vision.input[0].text, /帮我核实一下这个公告/);
  assert.doesNotMatch(vision.input[0].text, /无关的上一轮插话/);
  assert.match(planner.options.sharedContext, /星河博物馆延时开放/);
  assert.match(planner.options.sharedContext, /无关的上一轮插话/);
  const evidence = JSON.parse(answer.input[0].text);
  assert.match(JSON.stringify(evidence.history), /相关前文里的馆名/);
  assert.doesNotMatch(JSON.stringify(evidence.history), /无关的上一轮插话/);
  assert.match(JSON.stringify(evidence.sources), /公告确认延长了开放时间/);
});

test('附图规划返回非法历史 ID，不注入候选前文且保留本轮图片', async () => {
  const calls = [];
  const chatClient = { isConfigured: true, async complete(history, input, options) {
    calls.push({ source: options.usageSource, history, input });
    if (options.usageSource === 'image-understanding') return '{"description":"一张设计图"}';
    if (options.usageSource === 'reply-turn-plan') return '{"mode":"banter","history_ids":[999]}';
    return '这个设计有点意思。';
  } };
  const conversationStore = new ConversationStore();
  conversationStore.appendExchange('group:g', '未确认的旧问题', '未确认的旧答案');
  const service = new QqBotService({ chatClient, conversationStore, logger: {}, imageOcrEnabled: false,
    webSearchEnabled: false, replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger: {} }) });
  const result = await service.handleMessage({ ...group, message_id: 'q', mentions: [{ user_id: 'bot' }],
    text: '这图怎么样', image_base64: mine });
  assert.ok(result.messages.length);
  assert.ok(!calls.some(call => call.source === 'reply-context-relevance'));
  const answer = calls.find(call => call.source === 'conversation-reply');
  assert.deepEqual(answer.history, []);
  assert.deepEqual(originalUrls(answer.input), ['data:image/png;base64,' + mine]);
});

test('引用图及转发图仍先筛选相关前文，再结合前文读图', async () => {
  for (const attachment of [{ quoted_image_base64: mine, quoted_user_id: 'v', quoted_message_id: 'old' },
    { forward_image_base64s: [mine], forwarded_text: '甲发了[图片#1]' }]) {
    const calls = [];
    const chatClient = { isConfigured: true, async complete(history, input, options) {
      calls.push({ source: options.usageSource, input });
      if (options.usageSource === 'reply-context-relevance') return '{"ids":[0]}';
      if (options.usageSource === 'image-understanding') return '{"description":"展览现场"}';
      if (options.usageSource === 'reply-turn-plan') return '{"mode":"banter","style_use":false}';
      return '这展览确实热闹。';
    } };
    const conversationStore = new ConversationStore();
    conversationStore.appendExchange('group:g', '在聊展览', '展览的相关前文');
    const service = new QqBotService({ chatClient, conversationStore, logger: {}, imageOcrEnabled: false,
      webSearchEnabled: false, replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger: {} }) });
    await service.handleMessage({ ...group, message_id: 'q', mentions: [{ user_id: 'bot' }],
      text: '你怎么看这个场景', ...attachment });
    assert.deepEqual(calls.slice(0, 2).map(c => c.source), ['reply-context-relevance', 'image-understanding']);
    assert.match(calls[1].input[0].text, /展览的相关前文/);
  }
});

test('新图与上轮原图能按关联性合并，空选时正文只收到新图', async () => {
  for (const ids of [[0], []]) {
    const calls = [];
    const chatClient = { isConfigured: true, async complete(history, input, options) {
      calls.push({ source: options.usageSource, history, input });
      if (options.usageSource === 'image-understanding') return '{"description":"第二版设计图"}';
      if (options.usageSource === 'reply-turn-plan') return JSON.stringify({
        mode: 'banter', video_request: null, history_ids: [], image_ids: ids });
      return '这次用的颜色更深。';
    } };
    const service = new QqBotService({ chatClient, conversationStore: new ConversationStore(), logger: {},
      imageOcrEnabled: false, replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger: {} }) });
    service.rememberContextImages('group:g', [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + other } }],
      { items: [{ description: '第一版设计图' }] }, { msgid: 'old', from: { userid: 'u' } },
      { asker: 'u', question: '上一版怎么样', answer: '旧版是绿色的' });
    await service.handleMessage({ ...group, message_id: 'new', mentions: [{ user_id: 'bot' }],
      image_base64: mine, text: ids.length ? '跟之前的对比一下' : '新话题' });
    const urls = source => originalUrls(calls.find(c => c.source === source).input).map(x => x.split(',')[1]);
    assert.deepEqual(urls('image-understanding'), [mine]);
    assert.deepEqual(urls('reply-turn-plan'), [mine, other]);
    assert.deepEqual(urls('conversation-reply'), ids.length ? [other, mine] : [mine]);
  }
});
