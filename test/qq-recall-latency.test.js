import test from 'node:test';
import assert from 'node:assert/strict';
import { answerKnowledgeQuestion } from '../src/knowledge-answer.js';
import { generateConversationReply } from '../src/reply-engine.js';
import { normalizeTurnPlan } from '../src/reply-turn-planner.js';
import { budgetQqCall, setQqReplyKnowledge, qqRetrievalRemainingMs, withQqReplyBudget } from '../src/qq-reply-budget.js';

const evidence = { title: '试运行公告', url: 'https://example.com/notice', description: '新线路周一试运行。' };
const draft = { answer: '新线路周一试运行。', sourceIds: [1] };
const plan = normalizeTurnPlan({ mode: 'banter', answer_required: true, knowledge_kind: 'unclear',
  retrieval: { game: false, meme: true, association: false }, style_use: false,
  search: { allowed: true, culture_needed: true, culture_domain: 'general', culture_queries: ['新线路试运行公告'], culture_sources: ['web'] } });

test('显式梗召回的所有批次及复选共用一次时间，迟到的补图也有一次机会', async () => {
  for (const [start, expected] of [[2_000, 7_500], [9_800, 5_200], [18_000, 3_500]]) {
    let now = 0;
    await withQqReplyBudget(async () => {
      now = start;
      setQqReplyKnowledge(plan);
      const call = () => budgetQqCall({ usageSource: 'meme-recall', timeoutMs: 25_000 });
      assert.equal(call().timeoutMs, expected);
      now += 500;
      assert.equal(call().timeoutMs, expected - 500);
      now += expected - 900;
      assert.throws(() => budgetQqCall({ usageSource: 'meme-recall-final' }), { name: 'ReplyBudgetExceeded' });
    }, () => now);
  }
  assert.equal(qqRetrievalRemainingMs(), Infinity);
});

test('群聊明确请求的网页和梗目录并行，证据齐备的评估草稿经独立复核后直接回答', { timeout: 3000 }, async () => {
  const stages = [];
  const gate = Promise.withResolvers();
  let searches = 0;
  const chatClient = { isConfigured: true, async complete(_h, input, o) {
    stages.push(o.usageSource);
    if (o.usageSource === 'meme-recall') {
      gate.resolve();
      return '{"term":null}';
    }
    if (o.usageSource === 'meme-research-assess') {
      assert.match(o.revisionSystemPrompt, /draft/);
      assert.equal(JSON.parse(input).sources[0].id, 1);
      return JSON.stringify({ kind: 'fact', sufficient: true, needsResearch: false, draft });
    }
    if (o.usageSource === 'knowledge-review') {
      assert.deepEqual(JSON.parse(input).draft, draft);
      return '{"supported":true}';
    }
    throw Error('unexpected ' + o.usageSource);
  } };
  const result = await withQqReplyBudget(() => generateConversationReply({
    content: '新线路说的试运行是哪天？', turnPlan: plan, chatClient, videoLearningGate() { assert.fail(); },
    memeKnowledge: { recallCatalogue: () => [{ term: '示例' }] },
    webSearchEnabled: true, webSearch: { async search() {
      assert.deepEqual(stages, []);
      searches++;
      await gate.promise;
      return { context: evidence.description, resultCount: 1, results: [evidence] };
    } },
  }));
  assert.equal(searches, 1);
  assert.equal(result.answer, draft.answer);
  assert.equal(result.knowledgeChecked, true);
  assert.deepEqual(result.references, [evidence.url]);
  assert.deepEqual(stages, ['meme-recall', 'meme-research-assess', 'knowledge-review']);
});

test('证据核对可同时起草，拒绝越界引用，未通过复核的草稿不得发布', async () => {
  for (const mode of ['valid', 'bad-id', 'unsupported', 'missing']) {
    const stages = [];
    const result = await withQqReplyBudget(() => answerKnowledgeQuestion({ question: '何时试运行？',
      sources: [evidence], kind: 'fact', chatClient: { async complete(_h, _i, o) {
        stages.push(o.usageSource);
        if (o.usageSource === 'knowledge-coverage') return JSON.stringify({ sufficient: true,
          draft: mode === 'missing' ? undefined : { ...draft, sourceIds: mode === 'bad-id' ? [8] : [1] } });
        if (o.usageSource === 'knowledge-review') return JSON.stringify({ supported: mode !== 'unsupported' });
        return JSON.stringify(draft);
      } } }));
    assert.equal(stages.includes('knowledge-answer'), ['bad-id', 'missing'].includes(mode));
    assert.equal(result.checked, mode !== 'unsupported');
    assert.equal(result.answer === draft.answer, mode !== 'unsupported');
    assert.ok(stages.includes('knowledge-review'));
    if (!result.checked) assert.deepEqual(result.references, []);
  }
});

test('无效正文直接修复，不发空白复核，修复结果仍需核对', async () => {
  const calls = [];
  const result = await answerKnowledgeQuestion({ question: '用一个例子解释', kind: 'banter',
    chatClient: { async complete(_h, _i, o) {
      calls.push(o.usageSource);
      if (o.usageSource === 'knowledge-answer') return 'bad-json';
      return o.usageSource === 'knowledge-repair' ? JSON.stringify(draft) : '{"supported":true}';
    } } });
  assert.equal(result.checked, true);
  assert.deepEqual(calls, ['knowledge-answer', 'knowledge-repair', 'knowledge-review']);
});
