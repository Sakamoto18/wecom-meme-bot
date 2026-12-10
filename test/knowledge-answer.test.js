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

test('纠错审核认可局部语义依据，修正保留角色，不因没有网页拒答', async () => {
  const history = [{ role: 'assistant', content: '刚才把谐音还原错了。' }];
  let reviews = 0;
  const out = await answerKnowledgeQuestion({ question: '不是潮吹？', kind: 'banter', history,
    personaContext: '龙玉涛：简短、直白，错了就认。', priorityPersonaContext: '别拿群友撒气',
    knowledgeContext: '用户纠正图中文字的谐音，只要求释义，不是性描写。',
    chatClient: { async complete(_h, input, o) {
      const data = JSON.parse(input);
      if (o.usageSource === 'knowledge-review') {
        assert.match(o.systemPrompt, /局部谐音解释\/纠错可由当前原话/);
        assert.match(data.knowledgeContext, /用户纠正/);
        return JSON.stringify({ supported: ++reviews > 1, needsResearch: false, issues: ['应认具体误读'] });
      }
      if (o.usageSource === 'knowledge-repair') {
        assert.match(data.personaContext, /龙玉涛/); assert.equal(data.priorityPersonaContext, '别拿群友撒气');
        return JSON.stringify({ answer: '对，是这个谐音，我刚才读岔了。', sourceIds: [] });
      }
      return JSON.stringify({ answer: '原来的说法也没错。', sourceIds: [] });
    } }, webSearch: { search() { assert.fail('local correction must not search'); } },
  });
  assert.equal(out.checked, true); assert.equal(out.needsResearch, false);
  assert.match(out.answer, /读岔/); assert.deepEqual(out.searched, []);
});

test('审核失败时不给无依据草稿与引用，也不连续重复客服兜底或增加模型重写', async () => {
  const counts = {};
  const opts = { question: '某个未知词的出处', chatClient: { async complete(_h, _i, o) {
    counts[o.usageSource] = (counts[o.usageSource] || 0) + 1;
    if (o.usageSource === 'knowledge-coverage') return '{"sufficient":false,"queries":[]}';
    if (o.usageSource === 'knowledge-review') return '{"supported":false,"issues":["没有根据"]}';
    return '{"answer":"胡编来源","sourceIds":[1]}';
  } }, webSearchEnabled: false, sources: [source] };
  const first = await answerKnowledgeQuestion(opts);
  const second = await answerKnowledgeQuestion({ ...opts, history: [{ role: 'assistant', content: first.answer }] });
  assert.notEqual(first.answer, second.answer);
  assert.doesNotMatch(second.answer, /胡编|可核实|复核|检索|资料/);
  assert.equal(second.checked, false); assert.deepEqual(second.references, []);
  assert.equal(Object.values(counts).reduce((a,b) => a+b, 0), 10);
});

test('空结果和只有部分线索也加入续查；已解答、用户歧义和局部释义不加任务', async () => {
  for (const scenario of ['empty', 'partial', 'answered', 'clarification']) {
    const queued = [];
    const result = await generateConversationReply({ content: '测试问题', currentQuestion: '测试问题',
      turnPlan: { knowledgeKind: 'fact' }, chatClient: { isConfigured: true, async complete(_h, _i, o) {
        if (o.usageSource === 'knowledge-coverage') return JSON.stringify({ sufficient: scenario === 'answered',
          queries: ['测试问题'], needsUserInput: scenario === 'clarification', clarification: scenario === 'clarification' ? '需要型号' : '' });
        if (o.usageSource === 'knowledge-review') return JSON.stringify({ supported: scenario !== 'empty', needsResearch: scenario !== 'answered' });
        return JSON.stringify({ answer: '已知部分是红卡，其他条件还不清楚。', sourceIds: [1] });
      } }, webSearchEnabled: true, webSearch: { async search() { return { results: scenario === 'partial' ? [source] : [] }; } },
      async videoLearningGate(info) { queued.push(info); return { action: 'remind' }; },
    });
    assert.equal(queued.length, ['empty', 'partial'].includes(scenario) ? 1 : 0, scenario);
    if (scenario === 'partial') { assert.equal(queued[0].evidenceSources[0].url, source.url); assert.match(result.answer, /已知部分/); }
  }
});

test('续查保留旧查询和线索，已查原名后可换下一条查询', async () => {
  const searched = [];
  await answerKnowledgeQuestion({ question: '新款小红是什么', previousSearches: ['设备 "新款小红"'],
    chatClient: { async complete(_h, input, o) {
      const data = JSON.parse(input);
      if (o.usageSource === 'knowledge-coverage') {
        assert.ok(data.searched.includes('设备 "新款小红"'));
        return JSON.stringify({ sufficient: data.sources.length > 0, subjectQuote: '新款小红', domain: '设备', queries: ['新款小红 别名'] });
      }
      if (o.usageSource === 'knowledge-review') return '{"supported":true,"needsResearch":false}';
      return '{"answer":"已经确认了接口。","sourceIds":[1]}';
    } }, webSearch: { async search(q) { searched.push(q); return { results: [source] }; } },
  });
  assert.deepEqual(searched, ['新款小红 别名']);
});

test('角色正文被限定在 JSON answer 内，修正也保留最终格式约束', async () => {
  const { buildMessages } = await import('../src/chat-client.js');
  {
    let reviews = 0;
    const out = await answerKnowledgeQuestion({ question: '不是这个谐音？', kind: 'banter',
      personaContext: '说话像群友，只给正文。',
      chatClient: { async complete(h, i, o) {
        if (o.usageSource === 'knowledge-review') return JSON.stringify({ supported: ++reviews > 1 });
        const messages = buildMessages(h, i, o);
        assert.equal(messages.at(-2).role, 'system');
        assert.match(messages.at(-2).content, /必须输出严格 JSON 对象/);
        assert.match(messages.at(-2).content, /仅作用于 answer 字符串/);
        const value = '{"answer":"是这个谐音，我刚才读岔了。","sourceIds":[]}';
        assert.doesNotThrow(() => o.validateResponse(value));
        assert.throws(() => o.validateResponse('是这个谐音，我刚才读岔了。'), /结构化响应无效/);
        return value;
      } },
    });
    assert.equal(out.checked, true);
  }
});

test('空搜索造成的泛泛澄清不能阻止后台续查，真实歧义才等待用户', async () => {
  const result = await answerKnowledgeQuestion({ question: '测试梗最早来自哪里',
    chatClient: { async complete(_h, _i, o) {
      if (o.usageSource === 'knowledge-coverage') return '{"sufficient":false,"needsUserInput":false,"clarification":"你说的是哪种梗？","queries":[]}';
      if (o.usageSource === 'knowledge-review') return '{"supported":true,"needsResearch":true}';
      return '{"answer":"出处我还真说不准。","sourceIds":[]}';
    } }, webSearchEnabled: false,
  });
  assert.equal(result.checked, true); assert.equal(result.needsResearch, true);
});

test('续查无新证据复用结论，不重复生成审核；同网址更新或新线索恢复生成', async () => {
  let drafts = 0, reviews = 0;
  const opts = { question: '该概念的机制是什么', sources: [source], webSearchEnabled: false,
    chatClient: { async complete(_h, _i, o) {
      if (o.usageSource === 'knowledge-coverage') return '{"sufficient":false,"queries":[]}';
      if (o.usageSource === 'knowledge-review') { reviews++; return '{"supported":true,"needsResearch":true}'; }
      drafts++; return '{"answer":"已知部分是红卡，其他机制还没弄清。","sourceIds":[1]}';
    } },
  };
  const first = await answerKnowledgeQuestion(opts);
  const second = await answerKnowledgeQuestion({ ...opts, previousResolution: JSON.parse(JSON.stringify(first)) });
  assert.equal(second.answerReused, true); assert.equal(drafts, 1); assert.equal(reviews, 1);
  await answerKnowledgeQuestion({ ...opts, previousResolution: first,
    sources: [source, { ...source, description: source.description + '新增机制：NP充能。' }] });
  assert.equal(drafts, 2); assert.equal(reviews, 2);
  await answerKnowledgeQuestion({ ...opts, previousResolution: first, history: [{ role: 'user', content: '我是问新版本' }] });
  assert.equal(drafts, 3);
  await answerKnowledgeQuestion({ ...opts, previousResolution: { ...first, errors: ['上次结构化输出失败'] } });
  assert.equal(drafts, 4, '瞬时调用失败仍能重试');
});
