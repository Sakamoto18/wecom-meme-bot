import test from 'node:test';
import assert from 'node:assert/strict';
import { withReplyContext } from '../src/reply-context.js';
import { generateConversationReply } from '../src/reply-engine.js';
import { normalizeTurnPlan } from '../src/reply-turn-planner.js';

const contexts = { content: '本轮正文标记', currentQuestion: '本轮正文标记', modelInput: '完整引用与记录标记',
  history: [{ role: 'user', content: '相关历史标记' }], memorySummary: '记忆标记', knowledgeContext: '固定知识标记',
  personaContext: '角色标记', priorityPersonaContext: '角色优先标记', protectedIdentityContext: '身份关系标记',
  groupTopicPrompt: '话题上下文标记', questionEvidence: { userText: '本轮正文标记', quotedText: '引用原文标记',
    images: [{ sourceLabel: '引用消息图片 1', visibleText: ['图片文字标记'] }] } };
const markers = ['本轮正文标记', '完整引用与记录标记', '相关历史标记', '记忆标记', '固定知识标记',
  '身份关系标记', '话题上下文标记', '引用原文标记', '图片文字标记'];

function check(h, i, o) {
  const sent = JSON.stringify([h, i, o]);
  for (const marker of markers) assert.ok(sent.includes(marker), `missing ${marker} in ${o.usageSource}`);
}

test('统一载体保留分支 JSON 结构、完整上下文和源顺序，去除重复像素，不增加请求', async () => {
  const media = [1, 2, 3].flatMap(i => [{ type: 'text', text: `引用图片 ${i}` },
    { type: 'image_url', image_url: { url: `https://images.invalid/${i}.png` } }]);
  let calls = 0;
  const client = withReplyContext({ async complete(h, i, o) {
    calls++; check(h, i, o);
    assert.equal(JSON.parse(i[0].text).answer, '原有结构');
    assert.deepEqual(i.filter(b => b.type === 'image_url').map(b => b.image_url.url),
      ['https://images.invalid/1.png', 'https://images.invalid/2.png', 'https://images.invalid/3.png']);
    assert.equal(o.revisionSystemPrompt, '必须输出 JSON');
    return 'ok';
  } }, { ...contexts, imageBlocks: media });
  await client.complete([], [{ type: 'text', text: '{"answer":"原有结构"}' }, ...media.slice(0, 2)],
    { revisionSystemPrompt: '必须输出 JSON' });
  assert.equal(calls, 1);
});

const cases = [
  ['reference-answer', { personaReferences: [{ id: 'r1', text: '只供了解原句' }],
    turnPlan: normalizeTurnPlan({ reference_use: { kind: 'explain', ids: ['r1'] } }) }],
  ['model', { turnPlan: normalizeTurnPlan({ knowledge_kind: 'banter',
    local_language: { understood: true, meaning: '群内用法', answers_current_request: true } }) }],
  ['grounded-knowledge', { turnPlan: normalizeTurnPlan({ knowledge_kind: 'fact' }) }],
  ['grounded-knowledge', { hasImageContext: true, turnPlan: normalizeTurnPlan({ knowledge_kind: 'fact' }) }],
  ['game-knowledge', { gameKnowledge: { ids: ['pet:test'], records: [{ 来源: 'https://example.org/wiki', 名字: '测试角色' }] } }],
  ['pure-mention', { pureBotMention: true }],
  ['idle-mention', { content: '在吗', currentQuestion: '在吗', directBotMention: true }],
  ['generated-attack', { content: '你这个傻逼', currentQuestion: '你这个傻逼' }],
  ['learning-pending', { videoLearningRequest: { directLink: true },
    videoLearningGate: async () => ({ action: 'remind', taskKey: 'test' }) }],
  ['model', {}],
];
for (const [mode, extra] of cases) test(`${mode} 出口的每次模型调用都能获取统一上下文`, async () => {
  const stages = [];
  const shared = { ...contexts, ...extra };
  const result = await generateConversationReply({ ...shared, webSearchEnabled: false,
    chatClient: { isConfigured: true, async complete(h, i, o) {
      stages.push(o.usageSource);
      const sent = JSON.stringify([h, i, o]);
      for (const marker of markers.filter(m => m !== '本轮正文标记')) assert.ok(sent.includes(marker), `${o.usageSource}: ${marker}`);
      if (o.usageSource === 'knowledge-coverage') return '{"sufficient":true}';
      if (o.usageSource === 'knowledge-review' || o.usageSource === 'roco-grounding-review') return '{"supported":true}';
      if (o.usageSource === 'knowledge-answer' || o.usageSource === 'knowledge-repair') return '{"answer":"这回按引用里的线索说。","sourceIds":[]}';
      if (o.usageSource === 'roco-evidence-coverage') return '{"domain":"roco","sufficient":true}';
      if (o.usageSource === 'mention-intent-reply') return '{"kind":"banter","reply":"在，啥事。"}';
      return '在，啥事。';
    } } });
  assert.equal(result.mode, mode); assert.ok(stages.length > 0);
});

test('最后的篇幅编辑也继承引用和图片证据', async () => {
  let edited = false;
  const result = await generateConversationReply({ ...contexts, webSearchEnabled: false,
    turnPlan: normalizeTurnPlan({ knowledge_kind: 'persona', response_detail: 'brief' }),
    chatClient: { isConfigured: true, async complete(h, i, o) {
      check(h, i, o);
      if (o.usageSource === 'knowledge-review') return '{"supported":true}';
      if (o.usageSource === 'reply-length-edit') { edited = true; return '{"keepFull":false,"answer":"按图里的标题找来源。"}'; }
      return JSON.stringify({ answer: '截图标题是来源线索，评论里的身份猜测不能当事实。'.repeat(15), sourceIds: [] });
    } } });
  assert.equal(edited, true); assert.equal(result.answer, '按图里的标题找来源。');
});

test('相同像素出现在不同附件位置时仍保留每个位置，仅去掉分支已携带的副本', async () => {
  const image = { type: 'image_url', image_url: { url: 'https://images.invalid/repeat.png' } };
  const media = [{ type: 'text', text: '当前图 1' }, image, { type: 'text', text: '引用图 1' }, image];
  const client = withReplyContext({ async complete(_h, input) {
    assert.equal(input.filter(b => b.type === 'image_url').length, 2);
    assert.deepEqual(input.filter(b => b.type === 'text').map(b => b.text), ['问题', '当前图 1', '引用图 1']);
  } }, { imageBlocks: media });
  await client.complete([], [{ type: 'text', text: '问题' }, ...media.slice(0, 2)]);
});

test('eight verified tiles are reused for material selection; answer, repair and verification keep all pixels', async () => {
  const { buildQuestionEvidence } = await import('../src/question-evidence.js');
  const media = Array.from({ length: 8 }, (_, i) => [
    { type: 'text', text: `长图切片 ${i + 1}/8` },
    { type: 'image_url', image_url: { url: `https://images.invalid/tile${i}.png` } },
  ]).flat();
  const imageAnalysis = { items: Array.from({ length: 8 }, (_, i) => ({
    sourceLabel: `长图切片 ${i + 1}/8`, failed: false, description: `内容${i}`,
    visibleText: [`原文${i}`], candidateReadings: [{ reading: `候选${i}`, confidence: 'low' }],
  })) };
  const evidence = buildQuestionEvidence({ question: '核查来源', imageBlocks: media, imageAnalysis });
  const counts = [];
  const client = withReplyContext({ complete: async (_h, input, settings) => {
    const seen = Array.isArray(input) ? input.filter(b => b.type === 'image_url').length : 0;
    counts.push(seen);
    const sent = JSON.stringify([input, settings]);
    for (let i = 0; i < 8; i++) {
      assert.ok(sent.includes(`原文${i}`)); assert.ok(sent.includes(`候选${i}`));
    }
    return 'ok';
  } }, { ...contexts, questionEvidence: evidence, imageBlocks: media });
  for (const usageSource of ['tieba-style-recall', 'tieba-style-select', 'meme-recall', 'meme-recall-final',
    'association-transfer', 'conversation-reply', 'knowledge-review', 'reply-expression-repair', 'reply-length-edit']) {
    await client.complete([], '原有选材请求', { usageSource });
  }
  assert.deepEqual(counts, [0, 0, 0, 0, 0, 8, 8, 8, 8]);

  for (const mutate of [e => { e.images.pop(); }, e => { e.images[0].failed = true; },
    e => { e.attachments[0].digest = 'wrong'; }, e => { e.images[0].sourceLabel = 'wrong'; }]) {
    const incomplete = structuredClone(evidence); mutate(incomplete);
    const fallback = withReplyContext({ complete: async (_h, input) => {
      assert.equal(input.filter(b => b.type === 'image_url').length, 8);
    } }, { questionEvidence: incomplete, imageBlocks: media });
    await fallback.complete([], '选材', { usageSource: 'meme-recall' });
  }
});
