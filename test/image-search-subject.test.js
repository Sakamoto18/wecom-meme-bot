import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Jimp } from 'jimp';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';
import { ReplyTurnPlanner } from '../src/reply-turn-planner.js';
import { OpenAICompatibleChatClient } from '../src/chat-client.js';
import { SwitchableChatClient } from '../src/chat-provider-switch.js';
import { MODEL, buildWireRequest } from '../services/commandcode-http-adapter/protocol.mjs';
import { buildQuestionEvidence, evidenceScopedSearch, isEvidenceQueryAllowed } from '../src/question-evidence.js';
import { answerKnowledgeQuestion } from '../src/knowledge-answer.js';

const quiet = { log() {}, warn() {}, debug() {} };
const message = { chattype: 'group', from: { userid: '111888', name: '提问群友' }, chatid: '999888', bot_user_id: '222888',
  quote: { from: { userid: '333888', name: '引用作者昵称' } },
  mentions: [{ user_id: '333888', name: '引用作者昵称' }, { user_id: '222888', name: '机器人' }] };
const imageBlocks = [1, 2, 3, 4].flatMap(i => [{ type: 'text', text: `引用消息图片 ${i}` },
  { type: 'image_url', image_url: { url: `data:image/png;base64,fixture${i}` } }]);
const imageAnalysis = { items: [1, 2, 3, 4].map(i => ({ sourceLabel: `引用消息图片 ${i}`,
  description: `截图${i}`, comicMechanism: '并置反差', replyHook: '原有接话线索',
  candidateReadings: [{ reading: '候选解读', evidence: '图中文字' }], visibleText: [`片名线索${i}`], textClaims: ['评论猜测，不是身份事实'] })) };
const evidence = buildQuestionEvidence({ message, question: '@引用作者昵称(333888) 查一下这个人', imageBlocks, imageAnalysis });

function dataOf(input) { return JSON.parse(Array.isArray(input) ? input[0].text : input); }

test('协议提及与证据分离，保留全部图片；外部查询不能使用仅有元数据的姓名或 ID', async () => {
  const records = buildQuestionEvidence({ recordContext: '完整转发记录\n  保留空格' });
  assert.equal(records.recordContext, '完整转发记录\n  保留空格');
  assert.equal(evidence.userText, '[提及1] 查一下这个人');
  assert.equal(evidence.transportParticipants.find(p => p.ref === '提及1').id, '333888');
  const twoMentions = buildQuestionEvidence({ message, question: '@引用作者昵称(333888) 问 @机器人(222888) 这张图怎么说' });
  assert.equal(twoMentions.userText, '[提及1] 问 [提及2] 这张图怎么说');
  assert.equal(evidence.images.length, 4); assert.equal(evidence.attachments.length, 4);
  assert.equal(evidence.images[3].sourceLabel, '引用消息图片 4');
  assert.equal(evidence.images[3].comicMechanism, '并置反差');
  assert.equal(evidence.images[3].replyHook, '原有接话线索');
  assert.deepEqual(evidence.images[3].candidateReadings, imageAnalysis.items[3].candidateReadings);
  for (const q of ['引用作者昵称 资料', '333888', '111888', '提问群友 真人']) assert.equal(isEvidenceQueryAllowed(q, evidence), false);
  assert.equal(isEvidenceQueryAllowed('片名线索4 出处', evidence), true);
  let calls = 0;
  const scoped = evidenceScopedSearch({ async search() { calls++; } }, evidence);
  await assert.rejects(scoped.search('片名线索4', { query: '引用作者昵称' }), { code: 'metadata_only_search_subject' });
  assert.equal(calls, 0);
  const authored = buildQuestionEvidence({ message, question: '@机器人(222888) 解释“引用作者昵称”这个说法', imageBlocks });
  assert.equal(isEvidenceQueryAllowed('引用作者昵称 句式', authored), true, '独立写在正文的明确对象不被附件覆盖');
  assert.equal(buildQuestionEvidence({ message, question: '保留空格  A\nB' }).userText, '保留空格  A\nB');
});

for (const [route, rejectPng] of [['official', false], ['commandcode-http-trial', false], ['commandcode-http-trial', true]]) test(`${route}${rejectPng ? ' 图片重编码重试' : ''}: 引用两图→规划→联网→回答→审核→修正保持图片对象`, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'image-subject-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json');
  writeFileSync(routeFile, JSON.stringify({ mode: route, userApprovedTrial: true }));
  const phase = new AsyncLocalStorage(), calls = [], searches = [];
  let vision = 0, reviews = 0;
  const makeClient = go => new OpenAICompatibleChatClient({ apiKey: 'offline', model: go ? MODEL : 'deepseek-flash',
    baseUrl: go ? 'https://go.invalid' : 'https://official.invalid',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body), stage = phase.getStore();
      const input = body.messages.at(-1).content;
      const wire = go ? buildWireRequest(body, { sessionId: 'fixture', workingDir: 'fixture' }) : null;
      calls.push({ stage, body, wire, go });
      let answer;
      if (stage === 'image-understanding') answer = JSON.stringify({ description: `截图${++vision}`,
        visual_subject: '视频页面截图，人物身份不能凭脸确定', subject_kind: 'document',
        visible_text: [vision === 1 ? '公开节目：星河访谈' : '第二页：第二期'], text_claims: ['评论猜测人物姓名'],
        information_kind: 'public_event', confidence: 'high', search_queries: [] });
      else if (stage === 'reply-turn-plan') {
        const text = JSON.stringify(body.messages);
        assert.match(text, /星河访谈/); assert.match(text, /第二期/); assert.match(text, /transportParticipants/);
        answer = JSON.stringify({ knowledge_kind: 'fact', mode: 'verification', answer_required: true,
          search: { fact_needed: true, fact_queries: ['引用作者昵称 资料', '星河访谈 第二期 来源'] } });
      } else if (stage?.startsWith('knowledge-')) {
        const images = input.filter(b => b.type === 'image_url');
        if (rejectPng && stage === 'knowledge-coverage' && images[1]?.image_url.url.startsWith('data:image/png;')) {
          return Response.json({ error: { message: '.messages[1].image[1]: unsupported image' } }, { status: 400 });
        }
        if (rejectPng) assert.ok(images[1].image_url.url.startsWith('data:image/jpeg;'));
        const data = dataOf(input);
        assert.equal(data.questionEvidence.images.length, 2);
        assert.equal(data.questionEvidence.attachments.length, 2);
        assert.match(data.questionEvidence.images[1].visibleText.join(), /第二期/);
        assert.doesNotMatch(data.question, /引用作者昵称|333888/);
        assert.equal(input.filter(b => b.type === 'image_url').length, 2);
        if (go) assert.equal(wire.params.messages.at(-1).content.filter(b => b.type === 'image').length, 2);
        if (stage === 'knowledge-coverage') answer = JSON.stringify({ sufficient: true });
        else if (stage === 'knowledge-review') answer = JSON.stringify({ supported: ++reviews > 1,
          needsResearch: false, issues: ['只能说明公开标题线索，不能把评论猜测当人物身份'] });
        else answer = JSON.stringify({ answer: stage === 'knowledge-repair'
          ? '截图标题是《星河访谈》，第二张补了第二期，可以沿节目来源查。评论里的猜测不能当本人身份。'
          : '评论里猜的是某个人。', sourceIds: [] });
      } else assert.fail(`Unexpected stage: ${stage}`);
      return Response.json({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] });
    } });
  const routed = new SwitchableChatClient({ routeFile, official: makeClient(false), httpTrial: makeClient(true), logger: quiet });
  const chatClient = { isConfigured: true, complete: (h, i, o = {}) => phase.run(o.usageSource, () => routed.complete(h, i, o)) };
  const service = new QqBotService({ chatClient, replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger: quiet }),
    conversationStore: new ConversationStore(), imageOcrEnabled: false, memeStore: {}, logger: quiet, webSearchEnabled: true,
    webSearch: { async search(q, o) { searches.push(o.query || q); return { results: [{ url: 'https://example.org/program',
      title: '星河访谈 第二期', description: '公开节目第二期页面。' }], resultCount: 1, context: '公开节目第二期页面。' }; } },
  });
  const images = await Promise.all([0xff0000ff, 0x00ff00ff].map(color => new Jimp({ width: 32, height: 32, color }).getBuffer('image/png')));
  const result = await service.handleMessage({ message_type: 'group', group_id: '999888', user_id: '111888', sender_name: '提问群友',
    bot_user_id: '222888', mentions: message.mentions, quoted_user_id: '333888', quoted_sender_name: '引用作者昵称',
    quoted_message_id: 'image-message', quoted_image_base64s: images.map(b => b.toString('base64')),
    text: '@引用作者昵称(333888) 查一下这个人', has_image: true });
  assert.equal(result.mode, 'grounded-knowledge');
  assert.match(result.messages.map(m => m.text || '').join(''), /星河访谈/);
  assert.ok(searches.length > 0); assert.ok(searches.every(q => !/引用作者昵称|333888/.test(q)), searches.join());
  assert.equal(calls.some(c => c.stage === 'knowledge-repair'), true);
  if (rejectPng) { assert.ok(calls.some(c => c.go)); assert.ok(calls.some(c => !c.go)); }
  else assert.ok(calls.every(c => c.go === (route !== 'official')));
});

test('识图无结果且结构化判断失败，不改搜会话身份；修正仍保留失败证据', async () => {
  const ev = buildQuestionEvidence({ message, question: '@引用作者昵称(333888) 查一下这个人', imageBlocks,
    imageAnalysis: { items: [{ failed: true, sourceLabel: '引用消息图片 1' }] } });
  const out = await answerKnowledgeQuestion({ questionEvidence: ev, question: ev.userText,
    initialQueries: ['引用作者昵称'], webSearch: { search() { assert.fail('no metadata fallback search'); } },
    chatClient: { async complete(_h, input, o) {
      assert.equal(dataOf(input).questionEvidence.images[0].failed, true);
      if (o.usageSource === 'knowledge-coverage') throw Error('invalid JSON');
      if (o.usageSource === 'knowledge-review') return '{"supported":true}';
      return '{"answer":"这张图的字没读清，没法顺着图中文字找来源。","sourceIds":[]}';
    } } });
  assert.deepEqual(out.searched, []); assert.doesNotMatch(out.answer, /引用作者昵称/);
});

test('同问题换图会使旧结论缓存失效；正文明确对象不因附图而改指', async () => {
  let drafts = 0;
  const client = { async complete(_h, input, o) {
    const d = dataOf(input); assert.equal(d.question, '查星海设备的接口，不是附件里的标题');
    if (o.usageSource === 'knowledge-coverage') return '{"sufficient":true}';
    if (o.usageSource === 'knowledge-review') return '{"supported":true,"needsResearch":false}';
    drafts++; return '{"answer":"按你正文里的星海设备查接口。","sourceIds":[]}';
  } };
  const ev = { ...evidence, userText: '查星海设备的接口，不是附件里的标题' };
  const opts = { chatClient: client, questionEvidence: ev, imageBlocks, webSearchEnabled: false };
  const first = await answerKnowledgeQuestion(opts);
  const same = await answerKnowledgeQuestion({ ...opts, previousResolution: first });
  assert.equal(same.answerReused, true);
  await answerKnowledgeQuestion({ ...opts, previousResolution: first, imageBlocks: imageBlocks.slice(0, 2) });
  assert.equal(drafts, 2);
  await answerKnowledgeQuestion({ ...opts, previousResolution: first, questionEvidence: { ...ev, quotedText: '新的引用补充' } });
  assert.equal(drafts, 3);
});

for (const stage of ['coverage', 'answer', 'review', 'repair']) test(`图片格式错误在 ${stage} 阶段向外透传，不能伪装成没查到`, async () => {
  const failure = new Error('unsupported image .image[1]');
  await assert.rejects(answerKnowledgeQuestion({ question: '按图查来源', imageBlocks, questionEvidence: evidence, webSearchEnabled: false,
    chatClient: { async complete(_h, _i, o) {
      if (o.usageSource === `knowledge-${stage}`) throw failure;
      if (o.usageSource === 'knowledge-coverage') return '{"sufficient":true}';
      if (o.usageSource === 'knowledge-review') return '{"supported":false}';
      return '{"answer":"图中文字是来源线索。","sourceIds":[]}';
    } } }), error => error === failure);
});
