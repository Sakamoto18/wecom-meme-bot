import test from 'node:test';
import assert from 'node:assert/strict';
import { QqBotService } from '../src/qq-service.js';
import { ActiveReplyDecider } from '../src/active-reply.js';
import { QqMemoryStore } from '../src/qq-memory-store.js';
import { QqGroupMemory } from '../src/group-memory.js';
import { RocoKnowledge } from '../src/roco-knowledge.js';
import { ReplyTurnPlanner } from '../src/reply-turn-planner.js';
import { buildMessages } from '../src/chat-client.js';
import { LiveDiscussion, discussionContext } from '../src/live-discussion.js';
import { Jimp } from 'jimp';

const logger = { log() {}, warn() {}, info() {} };
function fixture(t, complete, extra = {}) {
  let clock = Date.parse('2026-12-20T11:00:00+08:00');
  const now = () => clock;
  const chatClient = { isConfigured: true, complete };
  const activeReplyDecider = new ActiveReplyDecider({ enabled: true, chatClient, now, logger, random: () => 0.99 });
  const conversationStore = new QqMemoryStore({ databaseFilePath: ':memory:', now });
  const groupMemory = new QqGroupMemory({ databaseFilePath: ':memory:', enabledGroups: ['test'], now, logger });
  t.after(() => { conversationStore.close(); groupMemory.close(); });
  const service = new QqBotService({ now, chatClient, logger, conversationStore, groupMemory, activeReplyDecider,
    replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger }), observationHistoryMessages: 2,
    groupBackgroundSummariesEnabled: false, webSearchEnabled: false, imageOcrEnabled: false,
    groupPassiveDecisionCooldownMs: 0, discussionDecisionCooldownMs: 0, peakDiscussionDecisionCooldownMs: 0, ...extra });
  let id = 0;
  const send = (user, text, options) => {
    clock += 4000;
    return service.handleMessage({ message_type: 'group', group_id: 'test', bot_user_id: 'bot',
      observe_only: true, message_id: String(++id), user_id: user, sender_name: '成员' + user, text, ...options });
  };
  return { service, send };
}

const conversation = [["甲","洛克王国世界这版本抓精灵太费球了"],["乙","我昨晚丢了四十个才抓到"],["丙","先压血再丢啊"],["甲","残血也一直跑"],["乙","你用的什么球"],["丁","高级球划算吗"],["丙","高级球贵一倍啊"]];
const publicQuery = '洛克王国世界 高级球 捕捉概率 价格';
test('跨人热聊即使被分到多个局部话题，接话、规划、图鉴和查证仍能找到大主题', async t => {
  let target = false;
  const trace = new Map(), searches = [];
  const { send } = fixture(t, async (history, input, opts) => {
    const src = opts.usageSource;
    if (target) trace.set(src, JSON.stringify(buildMessages(history, input, opts)));
    if (src === 'active-reply-decision') return target ? 'help' : 'no';
    if (src === 'reply-turn-plan') {
      const candidates = JSON.parse(opts.sharedContext.split('\n').at(-1)).history_candidates;
      const pick = candidates.find(row => JSON.stringify(row).includes('洛克王国世界这版本'))?.id;
      return JSON.stringify({ video_request: null, history_ids: [pick], retrieval: { game: true },
        topic_relation: 'continue', knowledge_kind: 'fact', confidence: 0.99,
        discussion: { history_id: pick, topic: '洛克王国世界', focus: '捕捉性价比', public_query: publicQuery } });
    }
    if (src === 'roco-route') return JSON.stringify({ relevant: true, confidence: .95, ids: [], question: '高级球划算吗' });
    if (src === 'roco-evidence-coverage') return JSON.stringify({ domain: 'roco', sufficient: false, search_queries: [] });
    if (src.includes('review')) return '{"supported":true,"needs_search":false}';
    return '高级球贵一倍，得看捕捉成功率能不能补回差价。';
  }, { rocoKnowledge: new RocoKnowledge({ logger }), webSearchEnabled: true,
    webSearch: { async search(q) { searches.push(q); return { results: [] }; } } });
  for (const [i, [user, text]] of conversation.entries()) {
    target = i === conversation.length - 1;
    await send(user, text);
  }
  for (const source of ['active-reply-decision', 'reply-turn-plan', 'roco-route', 'roco-evidence-coverage']) {
    assert.ok(trace.get(source)?.includes('洛克王国世界这版本'), source);
  }
  assert.ok(trace.get('active-reply-decision').includes('先压血再丢'));
  assert.ok(trace.get('roco-route').includes('捕捉性价比'));
  assert.deepEqual(searches, [publicQuery]);
});

const photos = await Promise.all([0xff0000ff, 0x00ff00ff, 0x0000ffff].map(async color =>
  (await new Jimp({ width: 32, height: 32, color }).getBuffer('image/png')).toString('base64')));
test('主动看图逐张保留当前上传，第一张不变时第二张更新仍可重新判断', async t => {
  const seen = [];
  const { service } = fixture(t, async (_history, input, opts) => {
    if (opts.usageSource === 'active-image-triage') {
      seen.push(input.filter(row => row.type === 'image_url').map(row => row.image_url.url.split(',')[1]));
      return '{"candidate":"yes","summary":"两张图的捕捉概率不同。","subject_kind":"document"}';
    }
  }, { passiveImageCooldownMs: 0 });
  for (const [index, second] of [photos[1], photos[2], photos[2]].entries()) {
    const item = await service.preparePassiveImage({ groupId: 'test', imageBase64s: [photos[0], second],
      quotedImageBase64s: [photos[2]], forwardImageBase64s: [photos[2]] }, { allowVisualTriage: true });
    if (index < 2) {
      assert.equal(item.prepared.imageCount, 2);
      assert.equal(item.analysis, undefined);
    } else assert.equal(item.reason, 'passive-image-repeat');
  }
  assert.deepEqual(seen, [photos.slice(0, 2), [photos[0], photos[2]]]);
});

test('群话题按入站顺序保留可追溯原话，支持插入新主题、回来接话、旧判定晚到和过期', () => {
  let now = 1;
  const live = new LiveDiscussion(() => now++);
  const send = (text, key = 'A') => live.admit(key, { text, messageId: String(now), userId: 'u' });
  const a = send('洛克王国世界');
  const record = (turn, topic, source, thread_id) => live.update(turn, {
    topic, focus: turn.current.text, source_ids: [source.current.id], thread_id,
  });
  record(a, '游戏', a);
  const b = send('昨晚球赛比分多少');
  record(b, '体育', b);
  const c = send('用普通的就行');
  const d = send('高级的划算吗');
  const e = send('别的群在说天气', 'B');
  assert.deepEqual(e.rows, []);
  assert.equal(record(e, '游戏', a), undefined);
  assert.equal(record(d, '捕捉', a, a.current.id).topic, '捕捉');
  assert.equal(record(c, '过时判断', a, a.current.id), undefined);
  assert.equal(record(d, '乱入', b, 99999), undefined);
  assert.deepEqual(c.rows.map(row => row.text), [a.current.text, b.current.text]);
  for (let i = 0; i < 40; i++) send('中间的发言' + i);
  const resumed = discussionContext(send('刚才的球还要买吗'));
  assert.deepEqual(resumed.threads.map(t => t.topic), ['捕捉', '体育']);
  assert.equal(resumed.recent.length, 26);
  assert.equal(resumed.recent[0].text, a.current.text);
  now += 21 * 60_000;
  const later = send('重新开始');
  assert.deepEqual(later.rows, []);
  assert.deepEqual(later.threads, []);
  assert.equal(record(d, '过期', a, a.current.id), undefined);
});

test('判定 no 也更新多人讨论，下一次判定能看见主题，空选和换题不带回旧资料', async t => {
  const decisions = [], answers = [];
  let target = false;
  const { send } = fixture(t, async (h, input, opts) => {
    if (opts.usageSource === 'active-reply-decision') {
      decisions.push(opts.sharedContext);
      return JSON.stringify({ decision: target ? 'help' : 'no', topic: '旧领域待判', focus: '捕捉概率',
        source_ids: [1] });
    }
    if (opts.usageSource === 'reply-turn-plan') return JSON.stringify({ history_ids: [], video_request: null,
      topic_relation: 'switch', discussion: { history_id: 0, topic: '旧领域待判', focus: '捕捉概率' } });
    answers.push(JSON.stringify(buildMessages(h, input, opts)));
    return '明天去球馆还得先约场地。';
  });
  await send('甲', '洛克王国世界的这次更新看了吗');
  await send('乙', '我昨天抓了只精灵，抓得很费劲');
  target = true;
  await send('丙', '明天去市里打篮球要不要预约？');
  assert.match(decisions.at(-1), /旧领域待判/);
  assert.ok(answers.length);
  assert.doesNotMatch(answers.join(''), /旧领域待判|捕捉概率|抓了只精灵/);
});

test('只有证据被规划明确选中才能绑定主题，越界、空选和换题都不能绑定', async () => {
  for (const [history_ids, history_id, topic_relation, expected] of [
    [[], 0, 'continue', false], [[0], 1, 'continue', false], [[0], 0, 'switch', false],
    [[0], 0, 'continue', true], [[999], 999, 'continue', false],
  ]) {
    const planner = new ReplyTurnPlanner({ logger, chatClient: { isConfigured: true,
      complete: async () => JSON.stringify({ history_ids, topic_relation, video_request: null,
        discussion: { history_id, topic: '洛克王国世界', focus: '高级球' } }) } });
    const plan = await planner.plan({ discussion: {}, activeReply: true, content: '划算吗',
      histories: [[{ role: 'user', content: '洛克王国世界的球' }]] });
    assert.equal(Boolean(plan?.discussion), expected);
  }
});

test('多图 OCR 不止读首图，后图有信息可以进入接话判断', async t => {
  const { service } = fixture(t, async () => assert.fail('本地 OCR 足够'), { imageOcrEnabled: true });
  service.ocrImageBlock = async block => block.image_url.url.endsWith(photos[1])
    ? ['这次版本更新会调整精灵捕捉的道具价格，还会增加背包格子，上线后可以领取奖励。'.repeat(3)] : [];
  const item = await service.preparePassiveImage({ groupId: 'test', imageBase64s: photos.slice(0, 2) });
  assert.match(item.text, /图2.*背包格子/);
  assert.equal(item.prepared.imageCount, 2);
});

test('主动多图经快速筛选后逐张理解，规划与实际回答收到完整同序原图', async t => {
  const trace = [];
  const { send } = fixture(t, async (_h, input, opts) => {
    trace.push([opts.usageSource, Array.isArray(input)
      ? input.filter(b => b.image_url).map(b => b.image_url.url.split(',')[1]) : []]);
    if (opts.usageSource === 'active-image-triage') return '{"candidate":"yes","summary":"对比两图的颜色"}';
    if (opts.usageSource === 'image-understanding') return '{"description":"纯色底图"}';
    if (opts.usageSource === 'active-reply-decision') return 'help';
    if (opts.usageSource === 'reply-turn-plan') return '{"video_request":null,"history_ids":[],"image_ids":[]}';
    return '第一张是红底，第二张是绿底。';
  }, { groupMemory: null });
  const result = await send('甲', '这两张图颜色有啥区别？', { image_base64s: photos.slice(0, 2) });
  assert.ok(result.messages.length);
  for (const key of ['active-image-triage', 'image-understanding', 'reply-turn-plan', 'active-reply']) {
    assert.deepEqual(trace.filter(([src]) => src === key).flatMap(([, pics]) => pics), photos.slice(0, 2), key);
  }
});

test('上文群友发图未触发回复，另一个人追问时判定和规划能看图，图鉴与正文只带选中的来源', async t => {
  const trace = new Map();
  const { send } = fixture(t, async (_h, input, opts) => {
    const src = opts.usageSource;
    trace.set(src, Array.isArray(input) ? input.filter(b => b.image_url).map(b => b.image_url.url.split(',')[1]) : []);
    if (src === 'active-reply-decision') return 'help';
    if (src === 'reply-turn-plan') {
      const { image_candidates } = JSON.parse(opts.sharedContext.split('\n').at(-1));
      const id = image_candidates.find(im => im.messageId === '1').id;
      return JSON.stringify({ history_ids: [], image_ids: [id], video_request: null,
        retrieval: { game: true }, confidence: .99,
        discussion: { image_id: id, topic: '洛克王国世界', focus: '道具价格' } });
    }
    if (src === 'roco-route') return '{"relevant":true,"confidence":0.9,"ids":[]}';
    if (src === 'roco-evidence-coverage') return '{"domain":"roco","sufficient":true}';
    if (src === 'roco-grounding-review') return '{"supported":true,"needs_search":false}';
    return '得看捕捉成功率能不能补回差价。';
  }, { rocoKnowledge: new RocoKnowledge({ logger }), passiveImageEnabled: false });
  await send('甲', '', { image_base64s: [photos[0], photos[1]] });
  await send('乙', '', { image_base64s: [photos[2]] });
  await send('丙', '这两种球差价这么多，贵的划算吗？');
  for (const key of ['active-reply-decision', 'reply-turn-plan']) assert.deepEqual(trace.get(key), photos, key);
  for (const key of ['roco-route', 'roco-evidence-coverage', 'roco-game-knowledge', 'roco-grounding-review']) {
    assert.deepEqual(trace.get(key), photos.slice(0, 2), key);
  }
});

test('普通资料检索使用带作品和对象的公开问题，不外传群友昵称或退回孤立短句', async t => {
  for (const query of ['星海物语 高级球 捕捉概率', '成员甲 高级球', '']) {
    const searches = [];
    let target = false;
    const { send } = fixture(t, async (_h, _input, opts) => {
      if (opts.usageSource === 'active-reply-decision') return target ? 'help' : 'no';
      if (opts.usageSource === 'reply-turn-plan') return JSON.stringify({ history_ids: [0], video_request: null,
        confidence: .99, retrieval: { game: false, meme: false }, mode: 'verification',
        search: { allowed: true, fact_needed: true }, discussion: { history_id: 0, topic: '星海物语',
          focus: '高级球价格', public_query: query } });
      return '高级球的价格得跟成功率放在一起算。';
    }, { webSearchEnabled: true, webSearch: { async search(q) { searches.push(q); return { results: [] }; } } });
    await send('甲', '星海物语今天开始卖高级球了');
    target = true;
    await send('乙', '那贵一倍也划算吗？');
    assert.deepEqual(searches, query === '星海物语 高级球 捕捉概率' ? [query] : []);
  }
});
