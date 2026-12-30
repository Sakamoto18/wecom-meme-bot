import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTurnPlan, TURN_PLANNER_SYSTEM_PROMPT } from '../src/reply-turn-planner.js';
import { generateConversationReply } from '../src/reply-engine.js';

const incoming = { mode: 'attack', style_use: true, wordplay: true, reasoning_needed: false,
  speech_act: 'correction_with_banter', attack: { decision: 'reply', target: 'current_speaker' } };
const question = '你是不是没看懂为什么烟的反义词是水果，笨比玩意';
const answer = '烟拆成火和因，火对水，因对果。我还搁那吸二手烟呢。';
const unrelated = '笑点就是抽烟打在水果忍者身上。';

async function run(review, draft = unrelated) {
  const calls = [];
  const result = await generateConversationReply({ content: question, currentQuestion: question,
    history: [{ role: 'user', content: '烟的反义词是水果' }, { role: 'assistant', content: '抽二手烟等于吃烂苹果' }],
    modelInput: question, turnPlan: normalizeTurnPlan(incoming), webSearchEnabled: false,
    chatClient: { isConfigured: true, async complete(_, input, options) {
      calls.push({ input, options });
      if (options.usageSource === 'wordplay-review') {
        if (!review) throw Error('timeout');
        return JSON.stringify(review);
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
