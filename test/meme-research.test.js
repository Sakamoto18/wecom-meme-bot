import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MemeResearch, assessMemeResearch } from '../src/meme-research.js';
import { recallMeme, reviewMemeUse } from '../src/meme-recall.js';
import { MemeKnowledgeStore } from '../src/meme-knowledge.js';
import { VideoLearningStore } from '../src/video-learning-store.js';
import { VideoLearningCoordinator } from '../src/video-learning.js';
import { validateWebMemeReview } from '../src/web-meme-learning.js';
import { normalizeXhsSearchResults } from '../src/xhs-search.js';

const bodies = [
  '这个测试梗由直播语音倒放产生，网友将空耳编成忍术并配上忍者图像进行二创，受到惊吓时可以用“吓我一跳我释放忍术”接话。',
  '在这个测试梗中，忍者表情配合倒放直播语音，构成一系列空耳忍术；朋友吓到自己时，用“吓我一跳我释放忍术”夸张接梗。',
];
const rows = bodies.map((description, i) => ({ title: '公开梗资料', description, url: `https://source${i}.example${i}.org/article` }));
const draft = { claims: [
  { kind: 'meaning', text: '把倒放直播语音空耳成忍术的二创梗。', evidence: bodies.map((quote, i) => ({ sourceId: i + 1, quote })) },
  { kind: 'usage', text: '受惊时以释放忍术夸张接话。', evidence: [{ sourceId: 2, quote: bodies[1] }] },
], uncertainties: ['未核实具体原句声音对应'] };
const review = { confidence: 'high', approvedClaims: [0, 1], independentSources: true };

test('梗研究按模型选择补读小红书评论，复用原笔记身份和搜索缓存', async t => {
  const f = fixture(t);
  f.learner.searchVideos = null;
  let round = 0;
  const original = f.client.complete.bind(f.client);
  f.client.complete = async (history, input, options) => {
    if (options.usageSource.endsWith('-plan')) return JSON.stringify({ queries: ['测试梗 同一原句'],
      sources: ['xiaohongshu'], xhs_include_comments: ++round > 1 });
    if (options.usageSource.endsWith('-review')) return JSON.stringify({ confidence: 'low', approvedClaims: [] });
    return original(history, input, options);
  };
  const requests = [];
  f.webSearch.search = async (_term, options) => {
    requests.push(options);
    return { results: normalizeXhsSearchResults([{
      noteId: 'abc123', url: `https://www.xiaohongshu.com/explore/abc123?xsec_token=fixture${requests.length}`,
      title: '同一篇笔记', body: bodies[0],
      comments: options.xhsIncludeComments ? [{ id: '1', text: '补读到的评论接法' }] : [],
      readStatus: { body: 'read', comments: options.xhsIncludeComments ? 'sampled' : 'unread' },
    }]) };
  };
  const result = await f.learner.run(f.task);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(options => options.forceRefresh !== true));
  assert.ok(requests.every(options => options.sources[0] === 'xiaohongshu'));
  assert.equal(result.state.sources.length, 1);
  assert.match(result.state.sources[0].text, /补读到的评论接法/);
  assert.match(result.state.sources[0].url, /fixture2/);
  assert.equal(result.state.sources[0].id, 1);
});
const quiet = { warn() {}, log() {} };
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'meme-research-'));
  let now = Date.UTC(2026, 11, 6, 10);
  const options = { databaseFilePath: path.join(dir, 'tasks.sqlite'), now: () => now };
  const store = new VideoLearningStore(options);
  const memoryOptions = { databaseFilePath: path.join(dir, 'knowledge.sqlite'), now: () => now };
  const memory = new MemeKnowledgeStore(memoryOptions);
  const closables = [store, memory];
  t.after(() => { for (const c of closables) c.close(); rmSync(dir, { recursive: true, force: true }); });
  const calls = [], searches = [];
  const client = { isConfigured: true, async complete(_h, input, o) {
    if (o.usageSource === 'meme-research-assess') return JSON.stringify({ kind: 'meme', needsResearch: true, term: '测试梗' });
    calls.push({ input: JSON.parse(input), source: o.usageSource });
    if (o.usageSource.endsWith('-plan')) return JSON.stringify({ queries: [calls.filter(c => c.source.endsWith('-plan')).length === 1 ? '测试梗 倒放线索' : '测试梗 忍术二创机制'], videoQuery: '倒放忍术' });
    if (o.usageSource.endsWith('-pick-video')) return JSON.stringify({ bvid: 'BV1aa411c7xx' });
    if (o.usageSource.endsWith('-draft')) return JSON.stringify(draft);
    if (o.usageSource.endsWith('-review')) return JSON.stringify(review);
    if (o.usageSource.endsWith('-usage')) return JSON.stringify({ aliases: [], hooks: [{ text: '吓我一跳我释放忍术', sourceId: 1, quote: '吓我一跳我释放忍术' }] });
    throw new Error(o.usageSource);
  } };
  const webSearch = { async search(term, options) { searches.push(options.query);return { results: rows }; } };
  const learner = new MemeResearch({ store, chatClient: client, memeKnowledge: memory, webSearch,
    now: () => now, logger: quiet, searchVideos: async () => [{ bvid: 'BV1aa411c7xx', title: '忍术二创' }],
    watchVideo: async () => ({ seconds: 20, observations: [{ events: '忍者配合字幕做动作' }], audioStatus: 'unavailable' }) });
  const task = store.createOrJoinTask({ topic: '测试梗', question: '这个倒放空耳梗怎么用',
    metadata: { research: true, researchInputs: [{ question: '直播语音倒放空耳成忍术' }], waiters: [] } }).task;
  return { dir, closables, store, memory, memoryOptions, options, learner, client, calls, searches, task, webSearch, now: () => now, advance: ms => { now += ms; } };
}

test('从用户线索检索、实际观看、独立审核、保存接法，重启后语义召回与接梗', async t => {
  const f = fixture(t);
  const out = await f.learner.run(f.task);
  assert.equal(out.pending, false); assert.equal(out.entry.confidence, 'high');
  assert.ok(f.calls.find(c => c.source.endsWith('-plan')).input.clues[0].question.includes('倒放'));
  assert.equal(out.state.videos[0].seconds, 20);
  assert.equal(out.entry.replyHooks[0], '吓我一跳我释放忍术');
  f.memory.close();
  const restarted = new MemeKnowledgeStore(f.memoryOptions); f.closables.push(restarted);
  const recalled = await recallMeme({ store: restarted, text: '你突然蹦出来，吓我一跳',
    chatClient: { isConfigured: true, complete: async () => JSON.stringify({ term: '测试梗', intent: 'default' }) } });
  assert.equal(recalled.semanticIntent, 'default');assert.equal(recalled.replyHooks[0], out.entry.replyHooks[0]);
  const answer = await reviewMemeUse({ entry: recalled, text: '吓我一跳', answer: '你好无聊',
    chatClient: { complete: async () => JSON.stringify({ ok: false, answer: '吓我一跳我释放忍术！' }) } });
  assert.equal(answer, '吓我一跳我释放忍术！');
});

test('不足的证据会用于下一轮换查询，不把用户说法入库', async t => {
  const f = fixture(t); let reviews = 0;
  const search = f.webSearch.search;
  f.webSearch.search = async (...args) => {
    const result = await search(...args);
    return f.searches.length < 2 ? result : { results: [...result.results,
      { url: 'https://additional.example.org/usage', title: '新的一手实例', description: bodies[0] + '这条新增资料展示另一种独立使用实例。' }] };
  };
  const complete = f.client.complete;
  f.client.complete = async (h, i, o) => o.usageSource.endsWith('-review') && ++reviews === 1
    ? JSON.stringify({ confidence: 'low', approvedClaims: [], uncertainties: ['尚需独立二创实例'] }) : complete(h, i, o);
  const out = await f.learner.run(f.task);
  assert.equal(out.entry.confidence, 'high');assert.equal(f.searches.length, 2);
  assert.notEqual(f.searches[0], f.searches[1]);
  assert.ok(f.calls.filter(c => c.source.endsWith('-plan'))[1].input.uncertainties.includes('尚需独立二创实例'));
});

test('格式错误与断网保留进度，重启继续；每天预算限制重试，线索不升级为事实', async t => {
  const f = fixture(t);
  f.client.complete = async (_h, _i, o) => o.usageSource === 'meme-research-assess'
    ? JSON.stringify({ kind: 'meme', needsResearch: true, term: '测试梗' }) : 'bad json';
  let out = await f.learner.run(f.task);
  assert.equal(out.pending, true); assert.equal(f.memory.lookupExact('测试梗'), null);
  assert.ok(f.store.getProgress(`meme-research:${f.task.taskKey}`).error);
  f.store.close();
  const restarted = new VideoLearningStore(f.options);f.closables.push(restarted);
  f.learner.store = restarted;
  await f.learner.run(f.task); await f.learner.run(f.task);
  const calls = f.calls.length;out = await f.learner.run(f.task);
  assert.equal(f.calls.length, calls);assert.ok(out.retryAt > f.now());
  assert.equal(f.learner.state(f.task).passes, 3);
  f.advance(86_400_000);await f.learner.run(f.task);assert.equal(f.learner.state(f.task).passes, 4);
});

test('新线索唤醒旧失败任务、合并活跃任务；重试不重复通知且保存后不再丢失', async t => {
  const f = fixture(t);
  f.store.updateTask(f.task.taskKey, { status: 'failed' });
  const coordinator = new VideoLearningCoordinator({ store: f.store, chatClient: f.client, memeKnowledge: f.memory,
    webSearch: f.webSearch, now: f.now, logger: quiet });
  coordinator.running = true; // control scheduler in this test
  coordinator.research = f.learner;
  coordinator.composeReply = async (_t, _w, entry) => entry ? entry.meaning : '还在继续查';
  const waiter = { chatType: 'private', userId: '1', messageId: '2' };
  const g = coordinator.gate({ term: '测试梗', researchNeeded: true, question: '新线索：Lex倒放', waiter });
  assert.equal(g.taskKey, f.task.taskKey);
  coordinator.gate({ term: '测试梗', researchNeeded: true, question: '第二条线索', waiter });
  const task = f.store.getTask(g.taskKey);
  assert.ok(task.metadata.researchInputs.some(i => i.question === '第二条线索'));
  assert.equal(task.metadata.waiters.length, 1);
  await coordinator.processTask(task);
  assert.equal(f.store.getTask(task.taskKey).status, 'completed');
  assert.equal(coordinator.knowledgeFor('测试梗').confidence, 'high');
  assert.equal(coordinator.gate({ term: '测试梗', waiter }).action, 'use');
  const deliveries = f.store.ensureOpen().prepare('select count(*) as n from video_learning_deliveries').get().n;
  await coordinator.processTask(f.store.getTask(task.taskKey));
  assert.equal(f.store.ensureOpen().prepare('select count(*) as n from video_learning_deliveries').get().n, deliveries);
});

test('空语义选择不强行套旧梗；搜索命中数不能替代证据判断', async t => {
  const f = fixture(t);await f.learner.run(f.task);
  const chatClient = { isConfigured: true, complete: async () => JSON.stringify({ term: null }) };
  assert.equal(await recallMeme({ store: f.memory, chatClient, text: '测试梗同名人物是我同学，别玩梗' }), null);
  const assessment = await assessMemeResearch({ chatClient, term: '未知梗', question: '这是啥', sources: rows });
  assert.equal(assessment.needsResearch, false); assert.equal(assessment.kind, 'unclear');
});

test('同平台只有实际观看且独立审核确认的两个一手来源才能互证', () => {
  const sources = rows.map((r, i) => ({ id: i + 1, text: r.description, url: `https://www.bilibili.com/video/${i}`,
    domain: 'bilibili.com', researchObservation: true }));
  assert.equal(validateWebMemeReview(draft, review, sources).confidence, 'medium');
  assert.equal(validateWebMemeReview(draft, { ...review, independentVideoSources: [1, 2] }, sources).confidence, 'high');
  assert.notEqual(validateWebMemeReview(draft, { ...review, independentVideoSources: [1, 2] },
    sources.map(s => ({ ...s, researchObservation: false }))).confidence, 'high');
});

test('续查任务已送达回执跨重启去重，不把待核实记忆当成学会', async t => {
  const f = fixture(t);
  const payload = { persistentResearch: true, waiterKey: 'private:1:2', text: '继续查' };
  const delivery = f.store.enqueueDelivery(f.task.taskKey, 'failure', payload);
  assert.ok(delivery.deliveryId);
  f.store.completeDelivery(delivery.deliveryId);
  assert.equal(f.store.getDelivery(delivery.deliveryId).status, 'sent');
  assert.equal(f.store.enqueueDelivery(f.task.taskKey, 'failure', payload).deliveryId, delivery.deliveryId);
  f.store.updateTask(f.task.taskKey, { status: 'completed', result: { found: true,
    entry: { term: '测试梗', confidence: 'medium', meaning: '还只是一个猜测' } } });
  const coordinator = new VideoLearningCoordinator({ store: f.store, memeKnowledge: f.memory });
  assert.equal(coordinator.knowledgeFor('测试梗'), null);
});

test('历史误入队的游戏配置改走事实回答，完成后不伪造已学梗条目', async t => {
  const f = fixture(t);
  f.learner.chatClient = { async complete(_h, _i, o) {
    if (o.usageSource === 'meme-research-assess') return '{"kind":"fact","needsResearch":false,"term":"测试角色"}';
    if (o.usageSource === 'knowledge-coverage') return '{"sufficient":true}';
    if (o.usageSource === 'knowledge-review') return '{"supported":true}';
    return '{"answer":"按已经查明的机制选择礼装。","sourceIds":[]}';
  } };
  const outcome = await f.learner.run(f.task);
  assert.equal(outcome.pending, false); assert.equal(outcome.resolution.checked, true);
  assert.equal(outcome.entry, undefined);
  assert.equal(f.memory.lookup('测试梗'), null);
  assert.equal(f.store.getProgress(`meme-research:${f.task.taskKey}`).resolution.answer, outcome.resolution.answer);
});

test('待识别概念当轮做中性搜索，保存线索供重启换查询，不原地等一天', async t => {
  const f = fixture(t); let coverage = 0;
  f.learner.chatClient = { async complete(_h, input, o) {
    const data = JSON.parse(input);
    if (o.usageSource === 'meme-research-assess') {
      assert.equal(data.question, '最新纠正线索');
      return '{"kind":"unclear","needsResearch":false,"term":"测试词","queries":["测试词 原句"]}';
    }
    if (o.usageSource === 'knowledge-coverage') return JSON.stringify({ sufficient: false,
      queries: [coverage++ < 2 ? '测试词 原句' : '测试词 变体'], missing: ['实际含义'] });
    if (o.usageSource === 'knowledge-review') return '{"supported":false,"issues":["不足"]}';
    return '{"answer":"未证实的说法","sourceIds":[]}';
  } };
  f.store.updateTask(f.task.taskKey, { metadata: { ...f.task.metadata,
    researchInputs: [{ question: '最新纠正线索', context: [] }] } });
  let result = await f.learner.run(f.task);
  assert.equal(result.pending, true); assert.equal(f.searches.length, 1);
  assert.equal(result.state.sources.length, 2); assert.equal(result.state.attempts[0].query, '测试词 原句');
  result = await f.learner.run(f.store.getTask(f.task.taskKey));
  assert.deepEqual(f.searches, ['测试词 原句', '测试词 变体']);
  assert.equal(f.memory.lookupExact('测试梗'), null);
});

test('后台无新结果不发重复进度，查明后只向等待者送达一次答案', async t => {
  const f = fixture(t);
  const coordinator = new VideoLearningCoordinator({ store: f.store, now: f.now, logger: quiet });
  f.store.updateTask(f.task.taskKey, { metadata: { ...f.task.metadata,
    waiters: [{ key: 'private:1:2', chatType: 'private', userId: '1', messageId: '2' }] } });
  let resolved = false, notifications = 0;
  coordinator.research = { async run() { return { pending: !resolved, retryAt: f.now() + 60_000,
    resolution: { checked: true, needsResearch: !resolved, answer: resolved ? '原来是这个意思。' : '还不清楚。' } }; } };
  coordinator.composeReply = async task => { notifications++; return task.result.resolution.answer; };
  await coordinator.processResearchTask(f.store.getTask(f.task.taskKey));
  await coordinator.processResearchTask(f.store.getTask(f.task.taskKey));
  assert.equal(notifications, 0);
  assert.equal(f.store.getTask(f.task.taskKey).result.found, false);
  resolved = true;
  await coordinator.processResearchTask(f.store.getTask(f.task.taskKey));
  await coordinator.processResearchTask(f.store.getTask(f.task.taskKey));
  assert.equal(notifications, 1); assert.equal(f.store.getTask(f.task.taskKey).status, 'completed');
});

test('相同材料不重复生成和审核梗义，新线索仍能触发新一轮判断', async t => {
  const f = fixture(t); let drafts = 0, reviews = 0;
  const complete = f.client.complete;
  f.client.complete = async (h, i, o) => {
    if (o.usageSource === 'meme-research-draft') drafts++;
    if (o.usageSource === 'meme-research-review') { reviews++; return '{"confidence":"low","approvedClaims":[],"uncertainties":["缺独立资料"]}'; }
    return complete(h, i, o);
  };
  await f.learner.run(f.task);
  await f.learner.run(f.task);
  assert.equal(drafts, 1); assert.equal(reviews, 1);
  f.store.updateTask(f.task.taskKey, { metadata: { ...f.task.metadata, researchInputs: [{ question: '新的用户线索', context: [] }] } });
  await f.learner.run(f.store.getTask(f.task.taskKey));
  assert.equal(drafts, 2); assert.equal(reviews, 2);
  assert.equal(f.memory.lookupExact('测试梗'), null);
});

test('图片续查持久保留图片证据，重启任务仍按图中文字查来源', async t => {
  const f = fixture(t);
  const questionEvidence = { userText: '查一下这个人', quotedText: '',
    attachments: [{ sourceLabel: '引用图片 1', digest: 'image-a' }],
    images: [{ sourceLabel: '引用图片 1', visibleText: ['星河访谈'] }],
    transportParticipants: [{ id: '333888', name: '引用作者昵称' }] };
  f.store.updateTask(f.task.taskKey, { metadata: { research: true, researchInputs: [{
    question: questionEvidence.userText, context: [], questionEvidence }], waiters: [] } });
  const stages = [];
  f.client.complete = async (_h, input, o) => {
    const d = JSON.parse(input); stages.push(o.usageSource);
    assert.deepEqual(d.questionEvidence, questionEvidence);
    if (o.usageSource === 'meme-research-assess') return '{"kind":"fact","needsResearch":false,"queries":["星河访谈 来源"]}';
    if (o.usageSource === 'knowledge-coverage') return JSON.stringify({ sufficient: d.sources.length > 0,
      queries: ['引用作者昵称 真人', '星河访谈 来源'] });
    if (o.usageSource === 'knowledge-review') return '{"supported":true,"needsResearch":false}';
    return '{"answer":"图中文字是星河访谈，先沿公开节目来源核对。","sourceIds":[]}';
  };
  const result = await f.learner.run(f.store.getTask(f.task.taskKey));
  assert.equal(result.pending, false);
  assert.deepEqual(f.searches, ['星河访谈 来源']);
  assert.ok(stages.includes('knowledge-answer')); assert.ok(stages.includes('knowledge-review'));
});

test('相同指代问题配不同图片不合并后台任务，同图新证据可补充', async t => {
  const f = fixture(t);
  const coordinator = new VideoLearningCoordinator({ store: f.store, logger: quiet, chatClient: f.client });
  coordinator.tick = async () => {}; coordinator.research = f.learner;
  const base = { term: '查一下这个人', question: '查一下这个人', researchNeeded: true,
    waiter: { chatType: 'group', groupId: 'group', userId: 'user', messageId: 'msg' } };
  const ev = { userText: base.question, attachments: [{ sourceLabel: '引用图片 1', digest: 'a' }], images: [] };
  assert.equal(coordinator.gate({ ...base, term: '', questionEvidence: ev }), null);
  const a = coordinator.gate({ ...base, questionEvidence: ev });
  const b = coordinator.gate({ ...base, questionEvidence: { ...ev, attachments: [{ sourceLabel: '引用图片 1', digest: 'b' }] } });
  assert.notEqual(a.taskKey, b.taskKey);
  const updated = { ...ev, quotedText: '新提供的标题' };
  const c = coordinator.gate({ ...base, questionEvidence: updated });
  assert.equal(c.taskKey, a.taskKey);
  assert.deepEqual(f.store.getTask(a.taskKey).metadata.researchInputs.at(-1).questionEvidence, updated);
});
