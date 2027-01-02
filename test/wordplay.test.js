import test from 'node:test';
import assert from 'node:assert/strict';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';
import { ReplyTurnPlanner, needsTurnRetrieval, normalizeTurnPlan, TURN_PLANNER_SYSTEM_PROMPT } from '../src/reply-turn-planner.js';
import { generateConversationReply } from '../src/reply-engine.js';
import { ChatProviderError } from '../src/chat-client.js';
import { withReplyPriority } from '../src/reply-priority.js';
import { withQqReplyBudget } from '../src/qq-reply-budget.js';

const incoming = { mode: 'attack', style_use: true, wordplay: true, reasoning_needed: false,
  speech_act: 'correction_with_banter', attack: { decision: 'reply', target: 'current_speaker' } };
const question = '你是不是没看懂为什么烟的反义词是水果，笨比玩意';
const answer = '烟拆成火和因，火对水，因对果。我还搁那吸二手烟呢。';
const unrelated = '笑点就是抽烟打在水果忍者身上。';

async function run(review, draft = unrelated, prompt = question) {
  const calls = [];
  const result = await generateConversationReply({ content: prompt, currentQuestion: prompt,
    history: prompt === question ? [{ role: 'user', content: '烟的反义词是水果' },
      { role: 'assistant', content: '抽二手烟等于吃烂苹果' }] : [],
    modelInput: prompt, turnPlan: normalizeTurnPlan(prompt === question ? incoming : noisyPlan), webSearchEnabled: false,
    chatClient: { isConfigured: true, async complete(_, input, options) {
      calls.push({ input, options });
      if (options.usageSource === 'wordplay-review') {
        if (!review) throw timeout();
        return JSON.stringify({ covers_clues: true, consistent: true, focused: true, ...review });
      }
      return draft;
    } } });
  return { calls, result };
}

test('文字游戏由规划判断，纠错语气压过错误攻击决策，保留普通互损', () => {
  const plan = normalizeTurnPlan(incoming);
  assert.match(TURN_PLANNER_SYSTEM_PROMPT, /字形部件/);
  assert.equal(plan.topicRelation, 'correction');
  assert.equal(plan.reasoningNeeded, true);
  assert.equal(plan.attack.decision, 'none');
  assert.equal(plan.styleUse, false);
  assert.equal(normalizeTurnPlan({ ...incoming, wordplay: false, speech_act: 'tease' }).attack.decision, 'reply');
  assert.equal(normalizeTurnPlan({ mode: 'banter', current_task: question }).wordplay, false);
});

test('解字谜的旧答和新题一起复核，单词联想可被完整对应替换，去掉强制回骂', async () => {
  const { calls, result } = await run({ action: 'replace', answer });
  assert.equal(result.answer, answer);
  assert.deepEqual(calls.map(c => c.options.usageSource), ['conversation-reply', 'wordplay-review']);
  assert.match(calls[1].input, /二手烟/);
  assert.match(calls[1].input, /水果忍者/);
  assert.match(calls[0].options.additionalSystemPrompt, /两端都能解释/);
  assert.doesNotMatch(calls[0].options.stableSystemPrompt, /必须依据龙玉涛知识直接回击|再顺着同一语气直接回击一句/);
  assert.equal(result.roleReplyHadAttack, false);
});

test('完整解法保留，拒绝、超时和无效修正都不发送编造的梗', async () => {
  assert.equal((await run({ action: 'keep' }, answer)).result.answer, answer);
  for (const decision of [null, { action: 'unknown' }, { action: 'replace', answer: '' }]) {
    const { result } = await run(decision);
    assert.doesNotMatch(result.answer, /水果忍者/);
    assert.equal(result.wordplayReview, 'unconfirmed');
  }
});

const pass = { action: 'keep', covers_clues: true, consistent: true, focused: true };
const tower = '2000年出生的那代人发育确实快，两岁就比世贸双塔高了。';
const towerAnswer = '两岁都2002年了，双塔在2001年就倒了，哪是孩子长得快。';
const squid = '由于需要另外付钱，我们决定不点鱿鱼须';
const grass = '草率，是评估草原生态系统的关键';
const noisyPlan = { mode: 'attack', attack: { decision: 'reply' }, first_beat: 'anchor_meme',
  knowledge_kind: 'meme', answer_required: false, reasoning_needed: false, puzzle_kind: 'logic',
  style_use: true, retrieval: { game: true, meme: true, association: true }, confidence: 0.3,
  meme: { anchor: '水果忍者' }, topic_relation: 'switch' };

test('脑筋急转弯优先于矛盾的攻击和召回字段，普通接话仍按规划选材', () => {
  for (const kind of ['logic', 'wordplay', 'mixed']) {
    const plan = normalizeTurnPlan({ ...noisyPlan, puzzle_kind: kind });
    assert.equal(plan.puzzleKind, kind);
    assert.equal(plan.firstBeat, 'answer');
    assert.equal(plan.styleUse, false);
    assert.equal(plan.reasoningNeeded, true);
    assert.equal(plan.attack.decision, 'none');
    for (const library of ['game', 'meme', 'association']) assert.equal(needsTurnRetrieval(plan, library), false);
  }
  for (const kind of ['none', undefined, 'invented']) {
    const normal = normalizeTurnPlan({ ...noisyPlan, puzzle_kind: kind, current_task: tower });
    assert.equal(normal.wordplay, false);
    assert.equal(normal.attack.decision, 'reply');
    assert.equal(needsTurnRetrieval(normal, 'meme'), true);
  }
});

test('独立新题不把成员历史、上一道题、语料库和联想带进任一轮，主动接话也开推理', async () => {
  const hits = [], calls = [];
  const store = new Proxy({}, { get(_target, field) { hits.push(field); } });
  const result = await generateConversationReply({
    turnPlan: normalizeTurnPlan(noisyPlan), activeReply: true, content: tower,
    history: [{ role: 'user', content: squid }], memorySummary: grass, modelInput: '成员历史中的二手烟',
    questionEvidence: { version: 1, userText: tower }, knowledgeContext: '旧素材', groupTopicPrompt: '旧话题',
    tiebaStyleStore: { recallCatalogue() { hits.push('style'); } }, memeKnowledge: store, memeCorpus: store,
    videoLearningGate() { hits.push('learning'); }, groupStyleProvider() { hits.push('group-style'); },
    chatClient: { isConfigured: true, async complete(h, input, settings) {
      calls.push({ h, input, settings });
      return settings.usageSource === 'wordplay-review' ? JSON.stringify(pass) : towerAnswer;
    } },
  });
  assert.equal(result.answer, towerAnswer);
  assert.deepEqual(hits, []);
  assert.deepEqual(calls.map(c => c.settings.usageSource), ['active-reply', 'wordplay-review']);
  assert.equal(calls[0].settings.thinking.type, 'enabled');
  assert.match(calls[0].settings.systemPrompt, /比较双方/);
  for (const call of calls) {
    assert.match(JSON.stringify(call), /2000年/);
    assert.doesNotMatch(JSON.stringify(call), /鱿鱼须|草率|二手烟|水果忍者|旧素材|旧话题/);
  }
});

test('历史事实与出处按计划查，临时补查也传给复核，禁网时两条路都关闭', async () => {
  for (const allowed of [false, true]) {
    const queries = [], calls = [];
    const result = await generateConversationReply({
      turnPlan: normalizeTurnPlan({ ...noisyPlan, knowledge_kind: 'fact', search: { allowed, fact_needed: true,
        fact_queries: ['世贸双塔倒塌时间'], fact_sources: ['web'] } }), content: tower,
      webSearch: { async search(query, opts) {
        queries.push([query, opts.sources]); return { context: query + ' 2001年9月11日', resultCount: 1 };
      } },
      chatClient: { isConfigured: true, async complete(_h, input, settings) {
        calls.push({ input, settings });
        if (settings.usageSource === 'wordplay-review') return JSON.stringify(pass);
        if (settings.onToolCall) await settings.onToolCall({ name: 'web_search', arguments: { query: '原世贸中心遗址' } });
        return towerAnswer;
      } },
    });
    assert.equal(result.answer, towerAnswer);
    assert.equal(result.wordplayReview, 'kept');
    assert.deepEqual(queries, allowed ? [['世贸双塔倒塌时间', ['web']], ['原世贸中心遗址', ['web']]] : []);
    assert.deepEqual(calls[0].settings.tools?.map(t => t.function.name), allowed ? ['web_search'] : undefined);
    assert.equal(calls[1].input.includes('原世贸中心遗址'), allowed);
    assert.equal(calls[0].input.includes('2001年9月11日'), allowed);
  }
});

test('只解释半句、因果不成立、多加尾巴或复核漏项均不能放行', async () => {
  for (const field of ['covers_clues', 'consistent', 'focused']) {
    for (const flag of [false, undefined, 'true']) {
      const { result } = await run({ action: 'keep', [field]: flag });
      assert.equal(result.wordplayReview, 'unconfirmed');
      assert.doesNotMatch(result.answer, /水果忍者/);
    }
  }
  const focused = '元谋人早就不在了，你还担心他没牙吃饭啊。';
  const { result } = await run({ action: 'replace', answer: focused }, focused + '牙医和保安还在加班。',
    '元谋人的牙齿都在博物馆里了，他们怎么吃饭');
  assert.equal(result.answer, focused);
});

test('QQ 端新题只发解答，不自动附图、不走游戏或普通梗库', async () => {
  const calls = [], lookups = [];
  const chatClient = { isConfigured: true, async complete(_h, _input, options) {
    calls.push(options.usageSource);
    if (options.usageSource === 'reply-turn-plan') return JSON.stringify({ ...noisyPlan, video_request: null, history_ids: [] });
    if (options.usageSource === 'wordplay-review') return JSON.stringify(pass);
    return towerAnswer;
  } };
  const service = new QqBotService({ chatClient, conversationStore: new ConversationStore(),
    replyTurnPlanner: new ReplyTurnPlanner({ chatClient }), logger: { log() {}, warn() {} },
    longtuSemanticIndex: { select() { lookups.push('image'); } }, rocoKnowledge: { retrieve() { lookups.push('game'); } },
    webSearchEnabled: false });
  const reply = await service.handleMessage({ message_type: 'group', group_id: 'g', user_id: 'u', bot_user_id: 'bot',
    message_id: 'riddle', text: tower, mentions: [{ user_id: 'bot' }] });
  assert.deepEqual(reply.messages, [{ type: 'text', text: towerAnswer }]);
  assert.deepEqual(lookups, []);
  assert.deepEqual(calls, ['reply-turn-plan', 'conversation-reply', 'wordplay-review']);
});

test('补前一道题的提示不顶掉正在回答的新题，真补充仍合并', async () => {
  const store = new ConversationStore();
  store.appendExchange('group:g', squid, '还在说上一题的水果。');
  for (const target of ['earlier', 'merge']) {
    const calls = [];
    const service = new QqBotService({ conversationStore: store, chatClient: { isConfigured: true,
      async complete(_h, input, options) { calls.push({ input, options }); return target; } } });
    const payload = { messageType: 'group', groupId: 'g', userId: 'u', botUserId: 'bot', mentions: [] };
    const first = service.followupTurns.accept({ ...payload, text: grass, messageId: 'a' }, { direct: true });
    const text = target === 'earlier' ? '由于需 鱿鱼须，你看明白了吗' : '注意这个率字';
    const next = { ...payload, text, messageId: 'b' };
    const second = await service.followupTurns.accept(next, { direct: true });
    assert.match(calls[0].options.systemPrompt, /earlier/);
    assert.match(JSON.stringify(calls[0].input), /鱿鱼须.*草率/);
    assert.equal(first.stale(), target === 'merge');
    assert.equal(next.text, target === 'earlier' ? text : grass + '\n' + text);
    first.finish(); second.finish();
  }
});

test('题面在引用和图片里时，解题与复核都保留原图和引用，结论不借用旧话题', async () => {
  const calls = [];
  const text = '图里这句你再读读';
  const url = 'data:image/png;base64,AAAA';
  const result = await generateConversationReply({ content: text, turnPlan: normalizeTurnPlan({
    ...noisyPlan, puzzle_kind: 'wordplay', topic_relation: 'correction', search: { fact_needed: true },
  }), questionEvidence: { version: 1, userText: text, quotedText: squid, attachments: [{ sourceLabel: '引用图' }] },
  imageBlocks: [{ type: 'image_url', image_url: { url } }], history: [{ role: 'user', content: squid }],
  webSearch: { async search() { calls.push('private'); } },
  chatClient: { isConfigured: true, async complete(_h, input, settings) {
    calls.push({ input, settings });
    return settings.usageSource === 'wordplay-review' ? JSON.stringify(pass) : '开头“由于需”念出来就是结尾的“鱿鱼须”。';
  } } });
  assert.equal(result.wordplayReview, 'kept');
  assert.equal(calls.length, 2);
  for (const { input, settings } of calls) {
    assert.equal(input.filter(b => b.image_url?.url === url).length, 1);
    assert.match(settings.additionalSystemPrompt, /quotedText.*鱿鱼须/);
    assert.match(input[0].text, /鱿鱼须/);
  }
});

test('隔题纠正只带语义选中的早先问答进解题和复核，不拿最新题补位', async () => {
  const calls = [];
  const question = '由于需，鱿鱼须，你现在听明白了吗？';
  const history = [{ role: 'user', content: squid }, { role: 'assistant', content: '须子得另外花钱。' },
    { role: 'user', content: grass }, { role: 'assistant', content: '是说草原的覆盖率。' }];
  const client = { isConfigured: true, async complete(_h, input, options) {
    if (options.usageSource === 'reply-turn-plan') return JSON.stringify({ puzzle_kind: 'wordplay',
      topic_relation: 'correction', video_request: null, history_ids: [0] });
    calls.push({ input, system: options.additionalSystemPrompt });
    return options.usageSource === 'wordplay-review' ? JSON.stringify(pass) : '开头“由于需”跟末尾“鱿鱼须”同音。';
  } };
  const plan = await new ReplyTurnPlanner({ chatClient: client }).plan({ content: question, histories: [history] });
  const result = await generateConversationReply({ content: question, history: plan.historySelection.history,
    turnPlan: plan, chatClient: client, webSearchEnabled: false });
  assert.equal(result.wordplayReview, 'kept');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call.input, /另外付钱.*须子得另外花钱/);
    assert.doesNotMatch(JSON.stringify(call), /草率|覆盖率/);
  }
});

test('无法解释因果时允许说明具体卡在哪里，不发布草稿或未验证的替换内容', async () => {
  const { result } = await run({ action: 'unknown', gap: 'cause', answer: '强行接一句' }, '速生林长得快。', tower);
  assert.equal(result.wordplayReview, 'unconfirmed');
  assert.match(result.answer, /没转过来/);
  assert.doesNotMatch(result.answer, /速生林|强行接一句/);
});

const banknote = '百元大钞其实是一张A3纸';
const timeout = () => Object.assign(new ChatProviderError('超时'), { code: 'request_timeout' });
test('百元大钞原题与引用追问不开放无计划搜索，超时后带原题短答并复核', async () => {
  for (const quoted of [false, true]) {
    const calls = [];
    const chatClient = { isConfigured: true, async complete(_h, input, settings) {
      if (settings.usageSource === 'reply-turn-plan') return JSON.stringify({
        puzzle_kind: quoted ? 'logic' : 'wordplay', video_request: null, history_ids: [],
        search: { allowed: true, fact_needed: false, culture_needed: false } });
      calls.push({ input, settings });
      if (calls.length === 1) throw timeout();
      if (settings.usageSource === 'wordplay-review') return JSON.stringify(pass);
      return '这道题得把纸张规格和面额一起读。';
    } };
    const service = new QqBotService({ chatClient, conversationStore: new ConversationStore(),
      replyTurnPlanner: new ReplyTurnPlanner({ chatClient }), logger: { log() {}, warn() {} },
      webSearchEnabled: true, webSearch: { enabled: true, async search() { throw Error('不该搜索'); } } });
    const reply = await service.handleMessage({ message_type: 'group', group_id: 'g', user_id: 'u',
      bot_user_id: 'bot', message_id: 'riddle', mentions: [{ user_id: 'bot' }],
      text: quoted ? '问你话呢' : banknote, ...(quoted ? { quoted_text: banknote,
        quoted_user_id: 'u', quoted_message_id: 'original' } : {}) });
    assert.equal(reply.messages.length, 1);
    assert.deepEqual(calls.map(c => c.settings.usageSource), ['conversation-reply', 'conversation-reply', 'wordplay-review']);
    for (const call of calls) {
      assert.ok(JSON.stringify(call).includes(banknote));
      assert.equal(call.settings.tools, undefined);
      assert.equal(call.settings.onToolCall, undefined);
      assert.ok(call.settings.timeoutMs < 20_000);
    }
    assert.equal(calls[1].settings.thinking.type, 'disabled');
  }
});

test('解题只恢复一次，不绕过复核、取消、权限或整轮预算', async () => {
  let errors, count = 0;
  const ask = () => generateConversationReply({ content: banknote, turnPlan: normalizeTurnPlan(noisyPlan),
    chatClient: { isConfigured: true, async complete() { count++; throw errors; } } });
  errors = timeout();
  assert.equal((await ask()).wordplayReview, 'unconfirmed');
  assert.equal(count, 2);
  const controller = new AbortController();
  controller.abort(Error('撤回'));
  await assert.rejects(withReplyPriority(true, ask, { signal: controller.signal }), /撤回/);
  for (errors of [new TypeError('程序错误'), Object.assign(new ChatProviderError('权限错误'), { status: 403 })]) {
    await assert.rejects(ask(), e => e === errors);
  }
  let clock = 0;
  count = 0;
  await withQqReplyBudget(async () => {
    clock = 19500;
    assert.equal((await ask()).wordplayReview, 'unconfirmed');
  }, () => clock);
  assert.equal(count, 0);
});

test('重试保留已查到的依据，空输出不能跳过独立复核或重复调用搜索', async () => {
  let searches = 0;
  const calls = [];
  const result = await generateConversationReply({ content: tower, turnPlan: normalizeTurnPlan({
    ...noisyPlan, search: { allowed: true, fact_needed: true, fact_queries: ['双塔倒塌时间'] },
  }), webSearch: { async search() { searches++; return { context: '倒塌时间为2001年9月11日' }; } },
  chatClient: { isConfigured: true, async complete(_, input, options) {
    calls.push({ input, options });
    if (calls.length === 1) return '';
    if (options.usageSource === 'wordplay-review') return 'null';
    return towerAnswer;
  } } });
  assert.equal(calls.length, 3);
  assert.equal(searches, 1);
  assert.equal(calls[1].options.tools, undefined);
  for (const call of calls) assert.match(call.input, /2001年9月11日/);
  assert.equal(result.wordplayReview, 'unconfirmed');
  assert.notEqual(result.answer, towerAnswer);
});
