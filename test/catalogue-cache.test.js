import test from 'node:test';
import assert from 'node:assert/strict';
import { recallMeme } from '../src/meme-recall.js';
import { LongtuSemanticIndex } from '../src/longtu-semantic.js';
import { selectReplyStyle } from '../src/tieba-style-learning.js';
import { RocoKnowledge } from '../src/roco-knowledge.js';
import { selectLearnedAssociation } from '../src/association-learning.js';

function capture(answer) {
  const calls = [];
  return { calls, isConfigured: true, async complete(history, input, options) {
    calls.push({ input, data: JSON.parse(input), history, options });
    return JSON.stringify(answer(JSON.parse(input), options));
  } };
}
function prefix(call, dynamicKey) {
  return call.input.slice(0, call.input.indexOf(`,"${dynamicKey}":`));
}

test('全梗库跨问题复用目录前缀，末批老梗仍可选中，历史和更新不丢失', async () => {
  const catalogue = Array.from({ length: 321 }, (_, i) => ({ term: `梗${i}`, meaning: `语义证据${i}`,
    aliases: [`别称${i}`], lyrics: [{ line: `原句${i}`, source: '已核实' }], replyHooks: [`接法${i}`] }));
  const store = { recallCatalogue: () => catalogue, lookupExact: term => ({ ...catalogue.find(c => c.term === term), confidence: 'high' }) };
  const client = capture(data => ({ term: data.candidates.find(c => c.term === '梗320')?.term || null, intent: 'default' }));
  for (const [text, sender] of [['突然吓到我', '甲'], ['帮我接一句', '乙']]) {
    const result = await recallMeme({ store, chatClient: client, text, history: [{ role: 'user', content: `${sender}：上文` }] });
    assert.equal(result.term, '梗320');
  }
  assert.equal(client.calls.length, 4);
  for (let i = 0; i < 2; i++) {
    const a = client.calls[i], b = client.calls[i + 2];
    assert.equal(prefix(a, 'text'), prefix(b, 'text'));
    assert.deepEqual(a.data.candidates, catalogue.slice(i * 200, (i + 1) * 200).map(row => ({
      term: row.term, aliases: row.aliases, meaning: row.meaning,
      lyrics: [row.lyrics[0].line], cues: row.replyHooks,
    })));
    assert.equal(b.data.history[0].content, '乙：上文');
  }
  catalogue[0].meaning = '刚核实的新解释';
  await recallMeme({ store, chatClient: client, text: '第三个问题' });
  assert.notEqual(prefix(client.calls[0], 'text'), prefix(client.calls[4], 'text'));
  assert.equal(client.calls[4].data.candidates[0].meaning, '刚核实的新解释');
});

test('380 个高置信梗一次并发覆盖，短索引只用于选择，回答仍取得完整证据', async () => {
  const catalogue = Array.from({ length: 380 }, (_, i) => ({
    term: `旧词条${i}`, aliases: [`别称${i}`, `代号${i}`],
    meaning: '描述核心反差和常见用法。'.repeat(15),
    usage: ['用来回应意外反转。', '第二条场景。', '第三条场景。'],
    replyHooks: ['刚才谁说不来的？', '第二条接法。', '第三条接法。'],
    lyrics: [{ line: '哪里来的风', source: '已核实的出处与时间戳。'.repeat(4) }],
  }));
  const store = { recallCatalogue: () => catalogue,
    lookupExact: term => ({ ...catalogue.find(c => c.term === term), confidence: 'high' }) };
  const client = capture(data => ({ term: data.candidates.find(c => c.term === '旧词条379')?.term || null }));
  const pending = recallMeme({ store, chatClient: client, text: '突然吓到我' });
  assert.equal(client.calls.length, 2, '两个批次在等待首个模型结果前都已提交');
  const result = await pending;
  assert.equal(client.calls.length, 2);
  const candidates = client.calls.flatMap(c => c.data.candidates);
  assert.deepEqual(candidates.map(c => [c.term, c.aliases]), catalogue.map(c => [c.term, c.aliases]));
  assert.deepEqual(candidates[0].lyrics, ['哪里来的风']);
  assert.deepEqual(candidates[0].cues, ['刚才谁说不来的？', '用来回应意外反转。']);
  assert.ok(JSON.stringify(candidates).length < JSON.stringify(catalogue).length / 2);
  assert.equal(result.meaning, catalogue.at(-1).meaning);
  assert.deepEqual(result.lyrics, catalogue.at(-1).lyrics);
});

test('跨批竞争交给模型复选，批次失败、复选拒绝或词条失效均不强选', async () => {
  const catalogue = Array.from({ length: 201 }, (_, i) => ({ term: `词条${i}`, meaning: '语义证据'.repeat(35) }));
  for (const state of ['valid', 'timeout', 'invalid', 'empty', 'expired', 'downgraded']) {
    const store = { recallCatalogue: () => catalogue, lookupExact: term => state === 'expired'
      ? null : { term, confidence: state === 'downgraded' ? 'medium' : 'high' } };
    const client = capture(({ candidates }, options) => {
      if (options.usageSource === 'meme-recall-final') return { term: state === 'empty' ? null : '词条200' };
      if (candidates[0].term === '词条200') {
        if (state === 'timeout') throw new Error('timeout');
        if (state === 'invalid') return { term: '词条0' };
      }
      return { term: candidates[0].term };
    });
    const result = await recallMeme({ store, chatClient: client, text: '测试问题' });
    assert.equal(result?.term ?? null, state === 'valid' ? '词条200' : null, state);
    if (state === 'valid') {
      assert.equal(client.calls.at(-1).options.usageSource, 'meme-recall-final');
      assert.deepEqual(client.calls.at(-1).data.candidates, [catalogue[0], catalogue[200]]);
    }
  }
});

test('图库目录不受当前别名提示影响，提示仍完整传递且不能隐藏后面的图片', async () => {
  const rows = Array.from({ length: 161 }, (_, i) => ({ sha256: String(i), description: `图片${i}`,
    visibleText: [`文字${i}`], scenes: [`场景${i}`], keywords: [`主题${i}`] }));
  const client = capture((data, options) => options.usageSource === 'longtu-semantic-retrieve'
    ? { ids: data.candidates.filter(c => c.description === '图片160').map(c => c.id) }
    : { ids: [0], confidence: 'high' });
  const index = new LongtuSemanticIndex({ library: { listImageSemantics: () => rows },
    memeStore: { getLongtuCandidates: async () => rows }, chatClient: client, logger: {} });
  for (const [content, hint] of [['第一句话', '0'], ['另一个人的话', '1']]) {
    assert.deepEqual(await index.select({ content, answer: content, preferredShas: [hint] }), ['160']);
  }
  assert.equal(client.calls.length, 6);
  assert.equal(prefix(client.calls[0], 'aliasHintIds'), prefix(client.calls[3], 'aliasHintIds'));
  assert.deepEqual(client.calls[0].data.aliasHintIds, [0]);
  assert.deepEqual(client.calls[3].data.aliasHintIds, [1]);
  assert.equal(client.calls[4].data.candidates[0].description, '图片160');
  assert.equal(client.calls[3].data.currentMessage, '另一个人的话');
});

test('贴吧接话结构、游戏实体和联想证据在换人换题时保留稳定前缀及当前语境', async () => {
  const relation = { stance: '假配合', target: '当前对象', selfPosition: '自贬', turn: '反转', landing: '留白' };
  const cards = Array.from({ length: 25 }, (_, i) => ({ id: String(i), schemaVersion: 2, relation,
    mechanism: '顺着对方的话自嘲', usage: '自嘲语境', context: '有上文', reply: '原回复', terms: [] }));
  const style = capture((_data, o) => o.usageSource === 'tieba-style-recall' ? { ids: ['24'] } : { id: 'none' });
  const roco = new RocoKnowledge(); roco.catalogue = [['pet:1', '完整别名']];
  const route = capture(() => ({ relevant: false }));
  const association = capture(() => ({ id: 'none' }));
  for (const text of ['甲的新问题', '乙换了一个话题']) {
    await selectReplyStyle({ store: { catalogue: () => cards }, chatClient: style, text,
      history: [{ role: 'user', content: text }], turnPlan: { mode: 'banter' } });
    await roco.retrieve(text, { chatClient: route, quote: text, history: [{ role: 'user', content: text }] });
    await selectLearnedAssociation({ text, chatClient: association,
      store: { listAssociationCandidates: () => [{ target: '梗对象', mechanism: '已学的对应关系', source: 'memory' }] } });
  }
  assert.equal(style.calls.length, 4);
  assert.equal(prefix(style.calls[0], 'current'), prefix(style.calls[2], 'current'));
  assert.equal(style.calls[2].data.candidates.length, 25);
  assert.deepEqual(style.calls[3].data.candidates[0].relation, relation);
  assert.equal(style.calls[3].data.history[0].content, '乙换了一个话题');
  assert.equal(prefix(route.calls[0], 'current_message'), prefix(route.calls[1], 'current_message'));
  assert.deepEqual(route.calls[1].data.catalogue, roco.catalogue);
  assert.equal(route.calls[1].data.quote, '乙换了一个话题');
  assert.equal(prefix(association.calls[0], 'scene'), prefix(association.calls[1], 'scene'));
  assert.equal(association.calls[1].data.scene, '乙换了一个话题');
});
