import test from 'node:test';
import assert from 'node:assert/strict';
import { ReplyTurnPlanner, normalizeTurnPlan, needsTurnRetrieval } from '../src/reply-turn-planner.js';
import { generateConversationReply } from '../src/reply-engine.js';
import { LongtuSemanticIndex } from '../src/longtu-semantic.js';

const quiet = { log() {}, warn() {}, debug() {} };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test('one planning call selects complete owned history and preserves search/learning decisions', async () => {
  const own = [{ role: 'user', content: '发送者甲：柜子里有蛇【当时图片摘要】眼镜蛇盘在电池上' },
    { role: 'assistant', content: '先请专业人员处理。' }];
  let calls = 0;
  const planner = new ReplyTurnPlanner({ logger: quiet, chatClient: { isConfigured: true,
    async complete(_history, _input, options) {
      calls++;
      assert.equal(options.usageSource, 'reply-turn-plan');
      const data = JSON.parse(options.sharedContext.split('\n').at(-1));
      assert.equal(data.speakerUserId, '甲');
      assert.deepEqual(data.history_candidates[0].messages, own);
      assert.match(options.systemPrompt, /不是本轮背景/);
      return JSON.stringify({ history_ids: [0], mode: 'explanation', confidence: .9,
        search: { fact_needed: true, fact_queries: ['配电柜眼镜蛇处理规范'] },
        local_language: { updates: [{ action: 'upsert', phrase: '蛇柜', meaning: '柜子里有蛇', evidence: '蛇柜就是柜子里有蛇' }] } });
    } } });
  const plan = await planner.plan({ content: '那电工怎么办', speakerUserId: '甲',
    histories: [[...own, { role: 'user', content: '发送者乙：晚饭吃火锅' }]] });
  assert.equal(calls, 1);
  assert.deepEqual(plan.historySelection.history, own);
  assert.equal(plan.search.factNeeded, true);
  assert.equal(plan.localLanguage.updates[0].phrase, '蛇柜');
});

test('empty/invalid combined selection never forces recent history or adds a second classifier', async () => {
  for (const ids of [[], [123], ['0'], undefined]) {
    let calls = 0;
    const planner = new ReplyTurnPlanner({ logger: quiet, chatClient: { isConfigured: true,
      complete: async () => { calls++; return JSON.stringify({ mode: 'banter', history_ids: ids }); } } });
    const result = await planner.plan({ content: '新话题', histories: [[{ role: 'user', content: '旧话题' }]] });
    assert.equal(calls, 1);
    if (Array.isArray(ids) && !ids.length) assert.deepEqual(result.historySelection.history, []);
    else assert.equal(result, null);
  }
});

test('only confident explicit library exclusions skip scans; unknown and meme tasks keep recall', () => {
  for (const kind of ['game', 'meme', 'association']) {
    for (const raw of [{}, { confidence: .6, retrieval: { [kind]: false } },
      { confidence: .9, retrieval: { [kind]: null } }, { confidence: .9, retrieval: { [kind]: 'false' } }]) {
      assert.equal(needsTurnRetrieval(normalizeTurnPlan(raw), kind), true);
    }
    assert.equal(needsTurnRetrieval(normalizeTurnPlan({ confidence: .9, retrieval: { [kind]: false } }), kind), false);
  }
  assert.equal(needsTurnRetrieval(normalizeTurnPlan({ confidence: .9, knowledge_kind: 'meme', retrieval: { meme: false } }), 'meme'), true);
  const normalized = normalizeTurnPlan({ mode: 'banter' });
  assert.equal(normalizeTurnPlan(normalized).reasoningExplicit, false);
});

test('plain chat avoids forced reasoning while preserving persona; complex/uncertain turns retain reasoning', async () => {
  for (const [change, thinking] of [[{}, 'disabled'], [{ reasoning_needed: true }, 'enabled'],
    [{ reasoning_needed: undefined }, 'enabled'], [{ confidence: .4 }, 'enabled'],
    [{ response_detail: 'complete' }, 'enabled']]) {
    const calls = [];
    await generateConversationReply({ content: '又坐了一天办公室', modelInput: '又坐了一天办公室',
      roleplayImmersion: true, priorityPersonaContext: '测试人格：自然接话，不介绍自己。', webSearchEnabled: false,
      turnPlan: normalizeTurnPlan({ mode: 'banter', reasoning_needed: false, confidence: .9,
        retrieval: { meme: false, association: false }, style_use: false, ...change }),
      chatClient: { isConfigured: true, async complete(_h, _input, options) {
        calls.push(options); return '椅子都快给你坐出包浆了。';
      } } });
    const generation = calls.find(c => c.usageSource === 'conversation-reply');
    assert.equal(generation.thinking.type, thinking, JSON.stringify(change));
    assert.match(generation.prioritySystemPrompt, /测试人格：自然接话/);
    assert.ok(!calls.some(c => ['meme-recall', 'association-transfer'].includes(c.usageSource)));
  }
});

test('failed planning reuses mention judgment without another call; uncertain and complex turns retain reasoning', async () => {
  for (const [decision, extra, expected] of [
    [{ kind: 'continue', fast_reply_safe: true, confidence: .95 }, {}, 'disabled'],
    [{ kind: 'continue', fast_reply_safe: false, confidence: .95 }, {}, 'enabled'],
    [{ kind: 'continue', fast_reply_safe: true, confidence: .5 }, {}, 'enabled'],
    [null, {}, 'enabled'],
    [{ kind: 'continue', fast_reply_safe: true, confidence: .95 }, { hasImageContext: true }, 'enabled'],
    [{ kind: 'continue', fast_reply_safe: true, confidence: .95 }, {
      turnPlan: normalizeTurnPlan({ mode: 'explanation', reasoning_needed: true, confidence: .95 }),
    }, 'enabled'],
  ]) {
    const calls = [];
    await generateConversationReply({ content: '又坐了一天办公室', modelInput: '又坐了一天办公室',
      currentQuestion: '又坐了一天办公室', roleplayImmersion: true, directBotMention: true,
      priorityPersonaContext: '测试人格：自然接话。', webSearchEnabled: true,
      webSearch: { enabled: true, async search() { throw Error('Unexpected search'); } },
      ...extra, chatClient: { isConfigured: true, async complete(_history, _input, options) {
        calls.push(options);
        if (options.usageSource === 'mention-intent-reply') {
          if (!decision) throw Error('timeout');
          return JSON.stringify(decision);
        }
        return '椅子都快给你坐出包浆了。';
      } } });
    const generation = calls.find(c => c.usageSource === 'conversation-reply');
    assert.equal(generation.thinking.type, expected);
    assert.match(generation.prioritySystemPrompt, /测试人格/);
    assert.ok(generation.tools.some(t => t.function.name === 'web_search'));
    assert.ok(calls.filter(c => c.usageSource === 'mention-intent-reply').length <= 1);
  }
});

test('style and meme recall start independently; neither waits for the other to finish', { timeout: 2000 }, async () => {
  const started = deferred(), release = deferred();
  const selectors = new Set();
  const pending = generateConversationReply({ content: '这回又翻车了', modelInput: '这回又翻车了', webSearchEnabled: false,
    turnPlan: normalizeTurnPlan({ mode: 'banter', style_use: true }),
    tiebaStyleStore: { catalogue: () => [{ id: 'old-style', schemaVersion: 2, relation: {}, context: '原帖', reply: '原回复' }] },
    memeKnowledge: { recallCatalogue: () => [{ term: '老梗', meaning: '旧资料' }] },
    chatClient: { isConfigured: true, async complete(_h, _input, options) {
      if (['tieba-style-select', 'meme-recall'].includes(options.usageSource)) {
        selectors.add(options.usageSource);
        if (selectors.size === 2) started.resolve();
        await release.promise;
        return options.usageSource === 'meme-recall' ? '{"term":null}' : '{"id":"none"}';
      }
      return '下集别又是同一套操作。';
    } } });
  try { await started.promise; assert.equal(selectors.size, 2); }
  finally { release.resolve(); }
  assert.ok((await pending).answer);
});

test('large image catalogue batches run two at a time, cover old entries and retain final semantic choice', { timeout: 2000 }, async () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ sha256: String(i), description: `候选${i}`, scenes: [], visibleText: [] }));
  const started = deferred(), release = deferred();
  const seen = [];
  const index = new LongtuSemanticIndex({ library: { listImageSemantics: () => rows },
    memeStore: { getLongtuCandidates: async () => rows }, logger: quiet,
    chatClient: { isConfigured: true, async complete(_h, input, options) {
      const data = JSON.parse(input);
      if (options.usageSource === 'longtu-semantic-retrieve') {
        seen.push(...data.candidates.map(c => c.description));
        if (seen.length === 200) started.resolve();
        await release.promise;
        return '{"ids":[0]}';
      }
      assert.equal(options.usageSource, 'longtu-semantic-select');
      assert.deepEqual(data.candidates.map(c => c.description), ['候选0', '候选160']);
      return '{"ids":[1],"confidence":"high"}';
    } } });
  const pending = index.select({ content: '今天累瘫了', answer: '先歇会儿' });
  try { await started.promise; assert.equal(new Set(seen).size, 200); }
  finally { release.resolve(); }
  assert.deepEqual(await pending, ['160']);
});
