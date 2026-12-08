import test from 'node:test';
import assert from 'node:assert/strict';
import { answerKnowledgeQuestion } from '../src/knowledge-answer.js';
import { generateConversationReply } from '../src/reply-engine.js';

const source = { url: 'https://fgo.wiki/w/test', description: '测试角色的技能提升红卡性能，宝具为红卡。', title: '测试角色' };
test('普通配置按正式实体继续搜索，保留已知机制与条件，不等待梗起源', async () => {
  const calls = [], searches = [];
  const result = await answerKnowledgeQuestion({ question: '角色配置礼装',
    chatClient: { async complete(_h, input, opts) {
      calls.push(opts.usageSource); const data = JSON.parse(input);
      if (opts.usageSource === 'knowledge-coverage') return JSON.stringify({ sufficient: data.sources.length > 0, queries: ['正式角色 技能 礼装'], missing: [] });
      if (opts.usageSource === 'knowledge-review') return '{"supported":true}';
      return JSON.stringify({ answer: '按红卡宝具来配，可以选择提升红卡性能的礼装；具体还要看初始NP需求。', sourceIds: [1] });
    } },
    webSearch: { async search(q, opts) { searches.push(q); assert.equal(opts.semanticCandidates, true); return { results: [source] }; } },
  });
  assert.equal(result.checked, true); assert.equal(searches.length, 1);
  assert.deepEqual(result.references, [source.url]); assert.match(result.answer, /红卡/);
  assert.ok(calls.every(c => c.startsWith('knowledge-')));
});
test('角色与玩笑只使用基座，坏输出可修正且不联网', async () => {
  let repairs = 0;
  const result = await answerKnowledgeQuestion({ question: '龙玉涛是谁', kind: 'persona',
    chatClient: { async complete(_h, input, opts) {
      assert.match(opts.systemPrompt, /角色基础知识/);
      if (opts.usageSource === 'knowledge-answer') return 'bad-json';
      if (opts.usageSource === 'knowledge-repair') { repairs++; return '{"answer":"龙图表情包里的那张脸，群里叫龙玉涛。","sourceIds":[]}'; }
      return JSON.stringify({ supported: Boolean(JSON.parse(input).draft.answer) });
    } }, webSearch: { search() { assert.fail('persona must not search'); } },
  });
  assert.equal(result.checked, true); assert.equal(repairs, 1); assert.match(result.answer, /龙图/);
});
test('无法支持的答案不发布，搜索轮次有界', async () => {
  let searches = 0, rounds = 0;
  const result = await answerKnowledgeQuestion({ question: '未知事实',
    chatClient: { async complete(_h, _i, o) {
      if (o.usageSource === 'knowledge-coverage') return JSON.stringify({ sufficient: false, queries: [`查询${rounds++}甲`, `查询${rounds}乙`], missing: ['资料冲突'] });
      if (o.usageSource === 'knowledge-review') return '{"supported":false,"issues":["不支持"]}';
      return '{"answer":"无依据的确定答案","sourceIds":[]}';
    } }, webSearch: { async search() { searches++; return { results: [] }; } },
  });
  assert.equal(searches, 4); assert.equal(result.checked, false);
  assert.doesNotMatch(result.answer, /无依据的确定答案/);
});
test('群内已解释的谐音直接接话，不访问网页或梗学习队列', async () => {
  const result = await generateConversationReply({ content: '头猪就是头绪啊', currentQuestion: '头猪就是头绪啊',
    turnPlan: { knowledgeKind: 'banter', localLanguage: { understood: true, answersCurrentRequest: true, meaning: '头猪在本轮是头绪的谐音替换' } },
    chatClient: { isConfigured: true, async complete(_h, _i, o) {
      if (o.usageSource === 'knowledge-review') return '{"supported":true}';
      return '{"answer":"行，这回有头猪了。","sourceIds":[]}';
    } }, webSearch: { search() { assert.fail('must not search'); } }, videoLearningGate() { assert.fail('must not learn video'); },
  });
  assert.equal(result.mode, 'local-language'); assert.equal(result.searchAttempted, false);
  assert.match(result.answer, /头猪/);
});

test('未知昵称先查原话，不让模型猜测的正式名限制搜索范围', async () => {
  const queries = [];
  await answerKnowledgeQuestion({ question: '新款小红配什么附件',
    chatClient: { async complete(_h, input, o) {
      const data = JSON.parse(input);
      if (o.usageSource === 'knowledge-coverage') return JSON.stringify({ subjectQuote: '新款小红', domain: '设备', sufficient: data.sources.length > 0, queries: ['旧款型号 附件'] });
      if (o.usageSource === 'knowledge-review') return '{"supported":true}';
      return '{"answer":"按新款的接口选择附件。","sourceIds":[1]}';
    } }, webSearch: { async search(q) { queries.push(q); return { results: [{url:'https://example.org/new', description:'新款小红使用新接口'}] }; } },
  });
  assert.deepEqual(queries, ['设备 "新款小红"']);
});

test('检索临时故障会持久续查，不能把无资料澄清标成核验成功', async () => {
  const queued = [];
  const result = await generateConversationReply({ content: '测试角色配置', currentQuestion: '测试角色配置',
    turnPlan: { knowledgeKind: 'fact' }, chatClient: { isConfigured: true, async complete(_h, _i, o) {
      if(o.usageSource==='knowledge-coverage') return '{"sufficient":false,"queries":["测试角色配置"]}';
      if(o.usageSource==='knowledge-review') return '{"supported":true}';
      return '{"answer":"暂时无资料","sourceIds":[]}';
    } }, webSearchEnabled: true, webSearch: { async search() { throw Error('timeout'); } },
    async videoLearningGate(info) { queued.push(info); return {action:'remind',taskKey:'durable'}; },
  });
  assert.equal(queued.length, 1); assert.equal(queued[0].researchNeeded, true);
  assert.equal(result.knowledgeChecked, false);
  assert.doesNotMatch(result.answer, /找到了一些/);
});
