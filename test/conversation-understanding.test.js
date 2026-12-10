import test from 'node:test';
import assert from 'node:assert/strict';
import { generateConversationReply } from '../src/reply-engine.js';
import { selectRelevantReplyHistory } from '../src/recent-group-context.js';
import { ReplyTurnPlanner, normalizeTurnPlan } from '../src/reply-turn-planner.js';
import { classifySearchPolicy } from '../src/search-policy.js';

const images = [1, 2, 3].flatMap(i => [{ type: 'text', text: `当前图片 ${i}` },
  { type: 'image_url', image_url: { url: `data:image/png;base64,image${i}` } }]);

test('历史关联筛选和任务判断收到完整三张原图，不增加模型调用', async () => {
  const calls = [];
  const chatClient = { isConfigured: true, async complete(h, input, options) {
    calls.push(options.usageSource);
    assert.deepEqual(input.filter(b => b.type === 'image_url'), images.filter(b => b.type === 'image_url'));
    if (options.usageSource === 'reply-context-relevance') return '{"ids":[0]}';
    assert.match(options.sharedContext, /上轮误把饭盒当零食/);
    return JSON.stringify({ knowledge_kind: 'banter', mode: 'banter', current_task: '接住饭碗的字面双关',
      style_use: true, search: { allowed: true, fact_needed: false, culture_needed: false } });
  } };
  const history = [{ role: 'user', content: '饭碗保不住了' }, { role: 'assistant', content: '上轮误把饭盒当零食' }];
  const selected = await selectRelevantReplyHistory({ chatClient, content: '仔细看看掉的是啥', imageBlocks: images, histories: [history] });
  const planner = new ReplyTurnPlanner({ chatClient });
  const plan = await planner.plan({ content: '仔细看看掉的是啥', history: selected.history, imageBlocks: images });
  assert.equal(plan.styleUse, true); assert.equal(plan.search.factNeeded, false);
  assert.deepEqual(calls, ['reply-context-relevance', 'reply-turn-plan']);
});

test('同样的低信息图片可以接梗、查梗或查事实，由完整任务规划决定', () => {
  for (const [fact, culture] of [[false, false], [false, true], [true, false], [true, true]]) {
    const plan = normalizeTurnPlan({ search: { fact_needed: fact, culture_needed: culture } });
    const policy = classifySearchPolicy({ content: '这事故真是饭碗保不住了', hasImageContext: true,
      imageSearch: true, imageInformationLevel: 'low_information', plannerPlan: plan });
    assert.equal(policy.factEligible, fact); assert.equal(policy.cultureEligible, culture);
  }
});

for (const current of ['饭碗保不住了', 'Chrome 160是不是最强AI', '上海前两天很暖，你再看看呢']) {
  test(`真实失败场景的完整资料进入单次普通回复：${current}`, async () => {
    let calls = 0;
    const plan = normalizeTurnPlan({ mode: 'banter', style_use: false, search: { fact_needed: false, culture_needed: false } });
    const history = [{ role: 'user', content: '相关前文' }, { role: 'assistant', content: '旧回答，只是待纠正的候选' }];
    const reply = await generateConversationReply({ content: current, currentQuestion: current, modelInput: current,
      imageBlocks: images, hasImageContext: true, hasQuotedContent: true, history, turnPlan: plan,
      questionEvidence: { userText: current, quotedText: '用户补充的现实语境', images: [{ description: '候选不能锁死结论' }] },
      webSearchEnabled: true, webSearch: { search() { assert.fail('plan requested no eager search'); } },
      chatClient: { isConfigured: true, async complete(h, input, o) {
        calls++;
        assert.equal(o.usageSource, 'conversation-reply');
        assert.equal(input.filter(b => b.type === 'image_url').length, 3);
        const sent = JSON.stringify([h, input, o]);
        for (const marker of [current, '相关前文', '用户补充的现实语境']) assert.ok(sent.includes(marker));
        assert.doesNotMatch(sent, /图片梗主锚点（本轮优先级最高）|短句画面赏析/);
        assert.ok(o.tools.some(t => t.function.name === 'web_search'));
        return '接住当前话头。';
      } },
    });
    assert.equal(reply.mode, 'model'); assert.equal(calls, 1);
  });
}

test('用户不允许联网时，预检索和最终搜索工具都关闭', async () => {
  const turnPlan = normalizeTurnPlan({ search: { allowed: false, fact_needed: true, fact_queries: ['不应执行'] } });
  await generateConversationReply({ content: '只看图不要联网', turnPlan, imageBlocks: images,
    webSearch: { search() { assert.fail('must not search'); } },
    chatClient: { isConfigured: true, async complete(h, i, o) {
      assert.equal(o.tools, undefined); return '按你给的内容说。';
    } },
  });
});
