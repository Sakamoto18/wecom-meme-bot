import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Jimp } from 'jimp';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';
import { MediaResolver } from '../src/media-resolver.js';
import { ReplyTurnPlanner } from '../src/reply-turn-planner.js';
import { replyPriorityState, withReplyPriority } from '../src/reply-priority.js';

const firstQuestion = '甲的花架适合放在哪里？';
const firstAnswer = '花架放在窗边就好。';
const laterQuestion = '乙的画板应该配什么铅笔？';
const laterAnswer = '画板配一支软铅笔。';
const videoUrl = 'https://www.douyin.com/video/7312345678901234567';
const cachedUrl = 'https://cdn.example/fixture.mp4';
const pictures = await Promise.all([0xff0000ff, 0x00ff00ff].map(async color =>
  (await new Jimp({ width: 8, height: 8, color }).getBuffer('image/png')).toString('base64')));
const logger = { log() {}, warn() {}, info() {}, debug() {} };

// Only a deadlock trips the timer. Every successful ordering is established
// by entering a specific external operation, never by sleeping for a bit.
async function bounded(task, description) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(description)), 2000);
    })]);
  } finally { clearTimeout(timer); }
}

async function setup(t, blockedStage) {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const pending = [], calls = [], fetches = [];
  const block = async stage => {
    if (stage !== blockedStage) return;
    entered.resolve();
    await resume.promise;
  };
  const chatClient = { isConfigured: true, async complete(history, input, options) {
    const source = options.usageSource;
    calls.push({ source, history, input, options });
    if (source === 'reply-followup-relevance') return 'merge';
    if (source === 'image-understanding') {
      await block('vision');
      const index = input[0].text.match(/第 (\d+) 张图片/u)[1];
      return JSON.stringify({ description: '花架图' + index, visible_text: ['标注' + index] });
    }
    if (source === 'reply-turn-plan') return JSON.stringify({
      mode: 'banter', knowledge_kind: 'banter', answer_required: true, confidence: .98,
      history_ids: [], image_ids: [], style_use: false, reasoning_needed: false,
      retrieval: { game: false, meme: false, association: false },
      search: { fact_needed: false, culture_needed: false },
    });
    if (source === 'conversation-reply') {
      if (JSON.stringify(input).includes(firstQuestion)) {
        await block('text');
        return firstAnswer;
      }
      return laterAnswer;
    }
    throw Error('意外模型请求 ' + source);
  } };
  let mediaResolver, cacheDirectory;
  if (['vision', 'video'].includes(blockedStage)) {
    cacheDirectory = await mkdtemp(path.join(tmpdir(), 'qq-parallel-output-'));
    mediaResolver = new MediaResolver({ enabled: true, cacheDirectory, logger,
      providerResolver: async ({ url }) => {
        fetches.push(url);
        await block('video');
        return { sourceId: '7312345678901234567', contentKind: 'video', size: 1024, mediaUrl: cachedUrl };
      } });
    t.mock.method(mediaResolver, 'registerRemoteMedia', item => ({ ...item, url: item.mediaUrl }));
  }
  const store = new ConversationStore();
  const service = new QqBotService({ chatClient, conversationStore: store, mediaResolver, logger,
    imageOcrEnabled: false, webSearchEnabled: false, adminUsers: new Set(['admin']),
    longtuSemanticIndex: blockedStage === 'attachment'
      ? { async select({ answer }) {
        if (answer === firstAnswer) await block('attachment');
        return [];
      } } : undefined,
    replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger }),
    activeReplyDecider: { async shouldReply() {
      await block('observation');
      return { reply: false, reason: 'ai-no' };
    } } });
  const send = (user, text, overrides = {}) => {
    const payload = { message_type: 'group', group_id: 'g', bot_user_id: 'bot', user_id: user,
      message_id: 'msg-' + pending.length, text, mentions: [{ user_id: 'bot' }], ...overrides };
    const task = withReplyPriority(!payload.observe_only, () => service.handleMessage(payload));
    pending.push(task);
    return task;
  };
  t.after(async () => {
    resume.resolve();
    await bounded(Promise.allSettled(pending), '释放模拟操作后仍有请求未结束');
    if (mediaResolver) {
      mediaResolver.close();
      await rm(cacheDirectory, { recursive: true, force: true });
    }
  });
  const assertIdle = () => {
    assert.equal(service.groupProcessingQueues.size, 0);
    assert.equal(service.lastQueuedGroupReply.size, 0);
    assert.equal(service.followupTurns.turns.size, 0);
    assert.equal(store.queues.size, 0);
    assert.equal(replyPriorityState().activeReplies, 0);
  };
  return { calls, fetches, send, assertIdle, history: () => store.get('group:g'),
    holdAdmission: () => service.runGroupExclusive('g', () => block('admission')),
    media: user => send(user, videoUrl, { mentions: [], media_share: true }),
    waitForFirst: () => bounded(entered.promise, '首条消息未进入模拟操作 ' + blockedStage),
    release: resume.resolve };
}

function assertPairs(rows, expected) {
  assert.deepEqual(rows.map(row => row.role), expected.flatMap(() => ['user', 'assistant']));
  for (const [user, question, answer] of expected) {
    const i = rows.findIndex(row => row.role === 'user' && row.content.includes(question));
    assert.ok(i >= 0, question);
    assert.ok(rows[i].content.includes('仅供历史消歧）：' + user));
    assert.ok(rows[i + 1].content.includes('仅供历史消歧）：' + user));
    assert.ok(rows[i + 1].content.includes(answer));
  }
}
const firstPair = ['alice', firstQuestion, firstAnswer];
const laterPair = ['bob', laterQuestion, laterAnswer];

test('同群多图识别未完成时他人艾特和缓存视频先返回，旧规划看不到后来的问答', async t => {
  const f = await setup(t, 'vision');
  assert.equal((await f.media('warmup')).mode, 'media');
  const first = f.send('alice', firstQuestion, { image_base64s: pictures });
  await f.waitForFirst();
  const [later, cached] = await bounded(Promise.all([f.send('bob', laterQuestion), f.media('carol')]),
    '后续艾特或缓存视频被同群多图阻塞');
  assert.equal(later.messages[0].text, laterAnswer);
  assert.equal(cached.messages[0].url, cachedUrl);
  assert.equal(f.fetches.length, 1, '缓存视频不应再次访问抓取服务');
  assertPairs(f.history(), [laterPair]);

  f.release();
  assert.equal((await bounded(first, '多图回复未完成')).messages[0].text, firstAnswer);
  const vision = f.calls.filter(c => c.source === 'image-understanding');
  assert.equal(vision.length, pictures.length);
  assert.ok(vision.every(c => c.options.qqMultiImage === true));
  const original = pictures.map(data => 'data:image/png;base64,' + data);
  const attachments = c => c.input.filter(b => b.type === 'image_url').map(b => b.image_url.url);
  const requests = f.calls.filter(c => ['reply-turn-plan', 'conversation-reply'].includes(c.source)
    && Array.isArray(c.input) && c.input.some(b => b.type === 'image_url'));
  assert.deepEqual(requests.map(c => c.source), ['reply-turn-plan', 'conversation-reply']);
  for (const call of requests) {
    assert.deepEqual(attachments(call), original);
    const serialized = JSON.stringify(call);
    assert.match(serialized, /花架图1/);
    assert.match(serialized, /花架图2/);
    assert.ok(!serialized.includes(laterQuestion) && !serialized.includes(laterAnswer), '旧请求读到了未来问答');
  }
  assertPairs(f.history(), [firstPair, laterPair]);
  f.assertIdle();
});

for (const [stage, label] of [['text', '文字生成'], ['video', '视频抓取'], ['observation', '旁观判定']]) {
  test('同群' + label + '挂起时其他成员明确艾特仍能完成', async t => {
    const f = await setup(t, stage);
    const first = stage === 'video' ? f.media('alice') : f.send('alice', firstQuestion,
      stage === 'observation' ? { observe_only: true, mentions: [] } : {});
    await f.waitForFirst();
    const later = await bounded(f.send('bob', laterQuestion), label + '阻塞了同群后续文字');
    assert.equal(later.messages[0].text, laterAnswer);
    assertPairs(f.history(), [laterPair]);
    f.release();
    const result = await bounded(first, '首条消息未完成');
    if (stage === 'text') assert.equal(result.messages[0].text, firstAnswer);
    else assert.equal(result.mode, stage === 'video' ? 'media' : 'observed');
    assertPairs(f.history(), stage === 'text' ? [firstPair, laterPair] : [laterPair]);
    f.assertIdle();
  });
}

for (const [stage, label] of [['text', '生成正文'], ['attachment', '选择附图']]) {
  test(label + '中收到同一人的补充只替换本人旧回答，其他人可独立完成', async t => {
    const f = await setup(t, stage);
    const first = f.send('alice', firstQuestion);
    await f.waitForFirst();
    const addition = '补充条件是朝南的阳台';
    const followup = f.send('alice', addition, { observe_only: true, mentions: [] });
    const later = await bounded(f.send('bob', laterQuestion), '同一人的追问阻塞了其他群友');
    assert.equal(later.messages[0].text, laterAnswer);
    f.release();
    const [old, current] = await bounded(Promise.all([first, followup]), '同一人的补充未正确合并');
    assert.deepEqual(old, { mode: 'superseded', messages: [] });
    assert.equal(current.messages[0].text, firstAnswer);
    assertPairs(f.history(), [firstPair, laterPair]);
    assert.ok(f.history().find(row => row.content.includes(firstQuestion)).content.includes(addition));
    f.assertIdle();
  });
}

for (const [stage, label] of [['admission', '等待入队'], ['vision', '识别多图'], ['text', '生成正文'], ['attachment', '选择附图']]) {
  test('超管停止' + label + '中的回复，不发送也不记入群历史', async t => {
    const f = await setup(t, stage);
    const lock = stage === 'admission' ? f.holdAdmission() : null;
    const first = f.send('alice', firstQuestion, stage === 'vision' ? { image_base64s: pictures } : {});
    await f.waitForFirst();
    const stop = f.send('admin', '/stop', { mentions: [] });
    f.release();
    const [old, stopped] = await bounded(Promise.all([first, stop, lock]), '停止操作未完成');
    assert.deepEqual(stopped, { mode: 'admin-stopped', messages: [] });
    assert.equal(old.mode, 'admin-stop-preempted');
    assert.deepEqual(old.messages, []);
    assert.deepEqual(f.history(), []);
    if (stage === 'admission') assert.equal(f.calls.length, 0);
    f.assertIdle();
  });
}
