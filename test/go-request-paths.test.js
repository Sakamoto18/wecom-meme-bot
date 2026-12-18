// Exercise production request builders through both local HTTP servers. Only
// the provider network edge is simulated; no QQ messages or paid calls occur.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Jimp } from 'jimp';
import { createHttpAdapter } from '../services/commandcode-http-adapter/server.mjs';
import { requestUpstream } from '../services/commandcode-http-adapter/upstream.mjs';
import { MODEL } from '../services/commandcode-http-adapter/protocol.mjs';
import { createSwitchableChatClient } from '../src/chat-provider-switch.js';
import { QqUsageTracker } from '../src/qq-usage-tracker.js';
import { QqBotService, prepareImageBlocks } from '../src/qq-service.js';
import { createQqApiServer } from '../src/qq-api.js';
import { ConversationStore } from '../src/conversation-store.js';
import { ReplyTurnPlanner } from '../src/reply-turn-planner.js';
import { learnReplyStyles } from '../src/tieba-style-learning.js';
import { answerKnowledgeQuestion } from '../src/knowledge-answer.js';
import { RocoKnowledge } from '../src/roco-knowledge.js';
import { DatabaseSync } from 'node:sqlite';

const quiet = { log() {}, warn() {}, info() {}, debug() {}, error() {} };
const finalAnswer = '这只眼镜蛇把电池柜占了，电工开门前还得先请捕蛇的。';
const imageAnswer = JSON.stringify({ description: '眼镜蛇盘在电池柜上', visual_subject: '眼镜蛇与电池柜',
  visual_confidence: 'high', information_kind: 'reaction', subject_kind: 'animal',
  scene_relation: '蛇占住电池柜', comic_mechanism: '真实危险与日常工作的反差',
  reply_hook: '电工开柜前先请捕蛇的', visible_text: [], keywords: [], search_queries: [] });
const plan = { knowledge_kind: 'banter', mode: 'banter', answer_required: true, first_beat: 'reaction',
  response_detail: 'brief', confidence: .95, search: { fact_needed: false, culture_needed: false },
  reasoning_needed: false, attack: { decision: 'none' } };
function answer(source) {
  if (source === 'reply-context-relevance') return '{"ids":[]}';
  if (source === 'reply-turn-plan') return JSON.stringify(plan);
  if (source === 'image-understanding') return imageAnswer;
  if (source === 'tieba-style-extract') return '{"cards":[]}';
  if (source === 'roco-route') return JSON.stringify({ relevant: true, confidence: .99, ids: ['pet:喵喵'], sections: ['资料'] });
  if (source === 'roco-evidence-coverage') return '{"domain":"roco","sufficient":true}';
  if (source === 'roco-grounding-review') return '{"supported":true}';
  if (source === 'roco-game-knowledge') return '喵喵是草系，特性氧循环，使用草系技能后回复 10% 生命。';
  if (source === 'knowledge-coverage') return '{"sufficient":true,"missing":[]}';
  if (source === 'knowledge-review') return '{"supported":true}';
  if (source === 'knowledge-answer') return '{"answer":"龙玉涛就是我，群里玩龙图时叫的那个。","sourceIds":[]}';
  return finalAnswer;
}
const envelope = content => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5 } });
const events = content => [{ type: 'text-delta', text: content }, { type: 'finish', finishReason: 'stop',
  totalUsage: { inputTokens: 10, outputTokens: 5 } }];
const stream = data => new Response(data.map(event => JSON.stringify(event)).join('\n'), { headers: { 'Content-Type': 'text/event-stream' } });
async function listen(server, t) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
async function setup(t, { fail, failStatus = 503, provider } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'go-paths-'));
  let tracker;
  // Windows cannot remove an open SQLite database. Hooks run in registration
  // order, so close the owner before deleting its temporary directory.
  t.after(() => { tracker?.close(); rmSync(dir, { recursive: true, force: true }); });
  const settings = { token: 'p'.repeat(40), evalToken: 'e'.repeat(40), credentialFile: path.join(dir, 'prod.key'),
    evalCredentialFile: path.join(dir, 'eval.key'), ledger: path.join(dir, 'adapter.jsonl'), workDir: dir,
    maxRequests: 0, productionMaxRequestsPerDay: null, maxInflight: 2, timeoutMs: 25000, idleMs: 12000 };
  writeFileSync(settings.credentialFile, 'offline-prod'); writeFileSync(settings.evalCredentialFile, 'offline-eval');
  const trace = [], officialRequests = [], requests = new Map(), scope = new AsyncLocalStorage();
  let officialCalls = 0;
  const adapter = createHttpAdapter({ settings, upstream: options => {
    const source = requests.get(JSON.stringify(options.body));
    return requestUpstream({ ...options, fetchImpl: async (_url, request) => {
      const wire = JSON.parse(request.body);
      trace.push({ source, body: options.body, wire });
      if (fail?.(source, wire)) return new Response('offline unavailable', { status: failStatus });
      return stream(provider ? provider(source, wire) : events(answer(source)));
    } });
  } });
  const adapterUrl = await listen(adapter.server, t);
  tracker = new QqUsageTracker({ databaseFilePath: path.join(dir, 'usage.sqlite') });
  const routeFile = path.join(dir, 'route.json');
  writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-http-trial', userApprovedTrial: true }));
  const switched = createSwitchableChatClient({ tracker, logger: quiet,
    systemPrompt: '你是龙玉涛，保留证据、角色和原文格式。',
    env: { LLM_API_KEY: 'offline-official', LLM_BASE_URL: 'https://official.invalid', LLM_MODEL: 'deepseek-flash',
      COMMANDCODE_HTTP_TOKEN: settings.token, COMMANDCODE_HTTP_BASE_URL: adapterUrl + '/v1', QQ_LLM_ROUTE_FILE: routeFile },
    fetchImpl: async (url, request) => {
      if (url.startsWith('https://official.invalid')) { officialCalls++; officialRequests.push(JSON.parse(request.body)); return Response.json(envelope(answer(scope.getStore()))); }
      assert.ok(url.startsWith(adapterUrl)); requests.set(request.body, scope.getStore()); return fetch(url, request);
    } });
  const chat = { isConfigured: true, model: MODEL, complete(h, input, options = {}) {
    return scope.run(options.usageSource, () => switched.complete(h, input, options));
  } };
  return { dir, settings, adapterUrl, routeFile, chat, switched, trace, tracker, officialRequests, officialCalls: () => officialCalls };
}
async function api(t, h, options = {}) {
  const service = new QqBotService({ chatClient: h.chat, conversationStore: new ConversationStore(),
    replyTurnPlanner: new ReplyTurnPlanner({ chatClient: h.chat, logger: quiet }), roleplayImmersion: true,
    imageOcrEnabled: false, webSearchEnabled: false, memeStore: {}, logger: quiet, ...options });
  const url = await listen(createQqApiServer({ apiToken: 'offline', service }), t);
  return async payload => {
    const response = await fetch(url + '/v1/qq/message', { method: 'POST',
      headers: { Authorization: 'Bearer offline', 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result)); assert.equal(result.ok, true);
    return result;
  };
}

for (const official of [false, true]) for (const kind of ['private-text', 'group-image', 'group-quoted-image', 'group-multi-image']) {
  test(`真实 QQ 请求经 Go HTTP 直到正文交付：${official ? '官方 QQ' : 'NapCat'} ${kind}`, async t => {
    const h = await setup(t); const send = await api(t, h);
    const png = (await new Jimp({ width: 40, height: 40, color: 0xffffffff }).getBuffer('image/png')).toString('base64');
    const quoted = kind === 'group-quoted-image', picture = kind !== 'private-text';
    const result = await send({ message_id: 'fixture', message_type: picture ? 'group' : 'private',
      group_id: official ? 'qqofficial:123:group:fixture' : 'group', user_id: 'speaker',
      bot_user_id: 'bot', mentions: picture ? [{ user_id: 'bot' }] : [], text: picture ? '这图怎么评价' : '今天过得怎么样',
      ...(quoted ? { quoted_user_id: 'another', quoted_message_id: 'quote', quoted_text: '看图', quoted_image_base64: png }
        : picture ? { image_base64s: kind === 'group-multi-image' ? [png, png] : [png] } : {}) });
    assert.ok(result.messages.some(m => m.type === 'text' && m.text));
    assert.equal(h.officialCalls(), 0);
    assert.ok(h.trace.some(x => x.source === 'reply-turn-plan'));
    const generation = h.trace.find(x => x.source === 'conversation-reply');
    assert.ok(generation); assert.equal(generation.wire.params.reasoning_effort, picture ? 'medium' : 'off');
    assert.match(generation.wire.params.system, /龙玉涛/);
    if (picture) {
      assert.ok(h.trace.some(x => x.source === 'image-understanding'));
      for (const request of h.trace.filter(x => x.source === 'image-understanding')) {
        const incoming = request.body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).find(p => p.type === 'image_url');
        const sent = request.wire.params.messages.flatMap(m => m.content).find(p => p.type === 'image');
        assert.equal(incoming.image_url.detail, 'original'); assert.equal(sent.image, incoming.image_url.url);
      }
      assert.ok(generation.wire.params.messages.flatMap(m => m.content).some(p => p.type === 'image'));
    }
    const rows = h.tracker.ensureOpen().prepare("SELECT model,succeeded FROM qq_usage_events WHERE kind='llm'").all();
    assert.ok(rows.length); assert.ok(rows.every(r => r.model === MODEL && r.succeeded === 1));
  });
}

for (const failStatus of [503, 403]) test(`Go ${failStatus === 503 ? '普通故障后仍优先尝试' : '鉴权冷却期间'}，真实 original 图片保留官方兜底`, async t => {
  const h = await setup(t, { fail: () => true, failStatus });
  await h.chat.complete([], '初始化故障', { usageSource: 'fixture-fault' });
  const send = await api(t, h);
  const png = (await new Jimp({ width: 20, height: 20, color: 0xffffffff }).getBuffer('image/png')).toString('base64');
  const result = await send({ message_id: 'fallback', message_type: 'private', user_id: 'speaker', text: '这图怎么评价', image_base64: png });
  assert.ok(result.messages.some(m => m.text)); assert.ok(h.officialCalls() >= 3);
  if (failStatus === 403) assert.equal(h.trace.length, 1);
  else {
    assert.ok(h.trace.some(request => request.source === 'image-understanding'));
    assert.ok(h.trace.some(request => request.source === 'conversation-reply'));
    assert.equal(h.trace.length, h.officialCalls());
  }
});

test('长图切片逐张经过 Go 协议，原图数据与顺序不丢失', async t => {
  const h = await setup(t);
  const png = (await new Jimp({ width: 800, height: 6000, color: 0xffffffff }).getBuffer('image/png')).toString('base64');
  const prepared = await prepareImageBlocks({ imageBase64: png }, quiet);
  const images = prepared.blocks.filter(p => p.type === 'image_url');
  assert.ok(images.length > 1);
  await h.chat.complete([], prepared.blocks, { usageSource: 'image-understanding' });
  assert.deepEqual(h.trace[0].wire.params.messages.flatMap(m => m.content).filter(p => p.type === 'image').map(p => p.image), images.map(p => p.image_url.url));
});

test('人格知识审核与贴吧学习使用真实调用配置进入 Go 并独立记账', async t => {
  const h = await setup(t);
  const result = await answerKnowledgeQuestion({ chatClient: h.chat, question: '龙玉涛是谁', kind: 'persona', webSearchEnabled: false });
  assert.equal(result.checked, true); assert.match(result.answer, /龙玉涛/);
  let saved = false;
  await learnReplyStyles({ learningBatch: () => [{ id: 'c1', forum: 'fixture', thread: 'test', context: '上文', text: '普通回复' }],
    saveLearning(rows, cards) { saved = true; assert.equal(rows.length, 1); assert.deepEqual(cards, []); }, setState() {} }, h.chat);
  assert.equal(saved, true); assert.equal(h.officialCalls(), 0);
  assert.equal(h.trace.find(x => x.source === 'tieba-style-extract').wire.params.max_tokens, 6500);
});

test('实际图鉴检索、正文与复核经过 Go，资料正文没有被适配层丢掉', async t => {
  const h = await setup(t);
  const dbPath = path.join(h.dir, 'roco.sqlite'), db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE metadata(value TEXT); CREATE TABLE entries(payload TEXT)');
  db.prepare('INSERT INTO metadata VALUES (?)').run(JSON.stringify({ version: 1, importedAt: '2026-11-13' }));
  for (const r of JSON.parse(readFileSync(new URL('./fixtures/roco/sample.json', import.meta.url))).records) db.prepare('INSERT INTO entries VALUES (?)').run(JSON.stringify(r));
  db.close();
  const send = await api(t, h, { rocoKnowledge: new RocoKnowledge({ databaseFilePath: dbPath, logger: quiet }) });
  const result = await send({ message_id: 'roco', message_type: 'private', user_id: 'speaker', text: '喵喵是什么属性和特性' });
  assert.equal(result.mode, 'game-knowledge'); assert.match(result.messages.map(m => m.text || '').join(''), /氧循环/);
  const generated = h.trace.find(x => x.source === 'roco-game-knowledge');
  assert.ok(generated); assert.match(JSON.stringify(generated.wire.params.messages), /氧循环/);
  assert.ok(h.trace.some(x => x.source === 'roco-grounding-review')); assert.equal(h.officialCalls(), 0);
});

test('思考工具完整往返和工具后故障恢复保留结果，不重复执行工具', async t => {
  for (const failAfterTool of [false, true]) {
    const h = await setup(t, {
      fail: (_source, wire) => failAfterTool && wire.params.messages.at(-1).role === 'tool',
      provider: (_source, wire) => wire.params.messages.at(-1).role === 'tool' ? events('资料已查到。') : [
        { type: 'reasoning-delta', text: 'offline private reasoning' },
        { type: 'tool-call', toolCallId: 'lookup_1', toolName: 'lookup', input: { query: '蕾忍' } },
        { type: 'finish', finishReason: 'tool-calls', totalUsage: { inputTokens: 10, outputTokens: 5 } },
      ],
    });
    let tools = 0;
    const result = await h.chat.complete([], '查资料', { usageSource: 'fixture-tools', thinking: { type: 'enabled' },
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      maxToolRounds: 1, onToolCall: () => { tools++; return '已查到：Lex 直播语音倒放空耳二创。'; } });
    assert.equal(tools, 1); assert.equal(h.trace.length, 2); assert.equal(h.officialCalls(), Number(failAfterTool));
    assert.doesNotMatch(result, /offline private reasoning/);
    if (failAfterTool) assert.match(h.officialRequests[0].messages.find(m => m.role === 'tool').content, /Lex/);
    const wire = h.trace[1].wire;
    assert.equal(wire.params.messages.find(m => m.role === 'assistant').content[0].type, 'reasoning');
    assert.match(wire.params.messages.at(-1).content[0].output.value, /Lex/);
  }
});

test('视频学习实际生成截图网格并通过 Go，观察结果可进入学习记录', async t => {
  const { VideoLearningCoordinator } = await import('../src/video-learning.js');
  const h = await setup(t, { provider: source => {
    assert.equal(source, 'video-learning-watch');
    return events('{"events":"网页截图中可见测试文字","joke":"","keep":["测试文字"],"sound_dependent":false,"uncertain":"音频未读取"}');
  } });
  const png = (await new Jimp({ width: 30, height: 30, color: 0xffffffff }).getBuffer('image/png')).toString('base64');
  const observations = [];
  const learner = new VideoLearningCoordinator({ chatClient: h.chat, comments: { enabled: false }, logger: quiet,
    store: { rememberSource() {}, addObservation(value) { observations.push(value); } },
    browserWatch: async () => ({ mode: 'browser-screenshots', startTime: 0, endTime: 2, seconds: 2, bvid: 'fixture',
      sourceUrl: 'https://example.invalid/offline', title: '离线测试', frames: [{ time: 0, image: png }, { time: 1, image: png }] }) });
  const result = await learner.watchVideo({ taskKey: 'fixture', topic: '离线梗', metadata: {} },
    { url: 'https://example.invalid/offline', title: '离线测试' }, 2, { modelCalls: 0, deadline: Date.now() + 300000 });
  assert.ok(result); assert.equal(observations.length, 1);
  assert.equal(h.trace[0].wire.params.messages.flatMap(m => m.content).filter(p => p.type === 'image').length, 1);
  assert.equal(h.officialCalls(), 0);
});

test('QQ 允许的超过 20 MiB 图片请求不会在 Go 适配层被更小上限拦截', async t => {
  const h = await setup(t);
  // Opaque image transport fixture: this test checks byte preservation and
  // request limits, not the provider's image decoder.
  const url = 'data:image/png;base64,' + Buffer.alloc(16 * 1024 * 1024).toString('base64');
  await h.chat.complete([], [{ type: 'text', text: '读取图片' }, { type: 'image_url', image_url: { url, detail: 'original' } }],
    { usageSource: 'image-understanding', timeoutMs: 60000 });
  assert.equal(h.officialCalls(), 0);
  assert.equal(h.trace[0].wire.params.messages[0].content[1].image, url);
});

test('手动贴吧学习入口沿用 Go 路由和用量账本，不另开官方直连', async t => {
  const { mkdirSync, copyFileSync, symlinkSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { spawn } = await import('node:child_process');
  const { TiebaStyleStore } = await import('../src/tieba-style-store.js');
  const h = await setup(t, { provider: () => events('{"cards":[]}') });
  const root = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
  const project = path.join(h.dir, 'cli'); mkdirSync(path.join(project, 'scripts'), { recursive: true });
  for (const folder of ['src', 'services', 'node_modules']) symlinkSync(path.join(root, folder), path.join(project, folder), process.platform === 'win32' ? 'junction' : 'dir');
  copyFileSync(path.join(root, 'package.json'), path.join(project, 'package.json'));
  copyFileSync(path.join(root, 'scripts/learn-tieba-style.mjs'), path.join(project, 'scripts/learn-tieba-style.mjs'));
  mkdirSync(path.join(project, 'scripts/windows'));
  copyFileSync(path.join(root, 'scripts/windows/environment.mjs'), path.join(project, 'scripts/windows/environment.mjs'));
  const styleDb = path.join(project, 'styles.sqlite'), usageDb = path.join(project, 'usage.sqlite');
  const store = new TiebaStyleStore({ databaseFilePath: styleDb });
  store.enqueue('抗压背锅', [{ id: '1', title: '上文', replies: 1 }], 'latest');
  store.savePage(store.open().prepare('SELECT * FROM tieba_threads WHERE id=?').get('1'),
    { forum: '抗压背锅', threadId: '1', page: 1, hasMore: false, comments: [{ id: '11', parentId: '10', context: '上文', text: '普通回复' }] });
  store.close();
  const env = { LLM_API_KEY: 'offline', LLM_BASE_URL: h.adapterUrl + '/official', LLM_MODEL: 'deepseek-flash',
    COMMANDCODE_HTTP_BASE_URL: h.adapterUrl + '/v1', COMMANDCODE_HTTP_TOKEN: h.settings.token,
    QQ_LLM_ROUTE_FILE: h.routeFile, QQ_TIEBA_STYLE_DATABASE_FILE: styleDb, QQ_USAGE_DATABASE_FILE: usageDb, QQ_MONTHLY_COST_TARGET_CNY: '0' };
  // dotenv expands \n/\r in double quotes; use slash paths rather than JSON
  // escapes for Windows paths (e.g. the \route.json suffix).
  writeFileSync(path.join(project, '.env.qq'), Object.entries(env).map(([k, v]) => `${k}=${JSON.stringify(v.replaceAll('\\', '/'))}`).join('\n'));
  const child = spawn(process.execPath, ['scripts/learn-tieba-style.mjs', 'learn'], { cwd: project, env: { ...process.env, ...env } });
  let stdout = '', stderr = ''; child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  const timer = setTimeout(() => child.kill(), 10000);
  try { assert.equal((await once(child, 'exit'))[0], 0, stderr); } finally { clearTimeout(timer); }
  assert.equal(JSON.parse(stdout).ran, true); assert.equal(h.trace.length, 1);
  const db = new DatabaseSync(usageDb, { readOnly: true });
  const rows = db.prepare("SELECT model,source,succeeded FROM qq_usage_events WHERE kind='llm'").all(); db.close();
  assert.deepEqual(rows.map(r => [r.model, r.source, r.succeeded]), [[MODEL, 'tieba-style-extract', 1]]);
});

for (const official of [false, true]) for (const source of ['current', 'quote']) {
  test(`三张不同图片逐张识别并完整进入正文：${official ? '官方 QQ' : 'NapCat'} ${source}`, async t => {
    const pictures = await Promise.all([0xff0000ff, 0x00ff00ff, 0x0000ffff].map(async color =>
      (await new Jimp({ width: 36, height: 36, color }).getBuffer('image/png')).toString('base64')));
    const urls = pictures.map(p => 'data:image/png;base64,' + p);
    const markers = ['红方块证据甲', '绿方块证据乙', '蓝方块证据丙'];
    const h = await setup(t, { provider: (stage, wire) => {
      if (stage === 'image-understanding') {
        const images = wire.params.messages.flatMap(m => m.content).filter(p => p.type === 'image');
        assert.equal(images.length, 1);
        const index = urls.indexOf(images[0].image); assert.ok(index >= 0);
        return events(JSON.stringify({ description: markers[index], subject_kind: 'object', search_queries: [] }));
      }
      if (stage === 'conversation-reply') {
        const input = JSON.stringify(wire.params.messages);
        for (let i = 0; i < 3; i++) {
          assert.ok(input.includes(markers[i]), `正文缺少第 ${i + 1} 张的识别证据`);
          assert.ok(input.includes(`${source === 'quote' ? '引用' : '当前'}消息图片 ${i + 1}`));
        }
        assert.deepEqual(wire.params.messages.flatMap(m => m.content).filter(p => p.type === 'image').map(p => p.image), urls);
        return events(markers.join('；'));
      }
      if (stage === 'conversation-reply-review') return events(markers.join('；'));
      return events(answer(stage));
    } });
    const send = await api(t, h);
    const result = await send({ message_type: 'group', message_id: 'three',
      group_id: official ? 'qqofficial:123:group:fixture' : 'g', user_id: 'speaker', bot_user_id: 'bot',
      mentions: [{ user_id: 'bot' }], text: '如何评价？',
      ...(source === 'quote' ? { quoted_message_id: 'original-three', quoted_user_id: 'another', quoted_image_base64s: pictures }
        : { image_base64s: pictures }) });
    assert.equal(h.trace.filter(r => r.source === 'image-understanding').length, 3);
    const reply = result.messages.map(m => m.text || '').join('');
    for (const marker of markers) assert.ok(reply.includes(marker), JSON.stringify({reply,stages:h.trace.map(r=>r.source),official:h.officialCalls()}));
    assert.equal(h.officialCalls(), 0);
  });
}

for (const owner of ['speaker', 'other']) {
  test(`无引用追问按来源选中整组三张图片：${owner}`, async t => {
    const h = await setup(t, { provider: stage => events(stage === 'reply-turn-plan'
      ? JSON.stringify({ ...plan, history_ids: [], image_ids: [0] }) : answer(stage)) });
    const send = await api(t, h);
    const pictures = await Promise.all([0xff0000ff, 0x00ff00ff, 0x0000ffff].map(async color =>
      (await new Jimp({ width: 36, height: 36, color }).getBuffer('image/png')).toString('base64')));
    const base = { message_type: 'group', group_id: 'g', bot_user_id: 'bot', mentions: [{ user_id: 'bot' }] };
    await send({ ...base, message_id: 'three-previous', user_id: owner, text: '如何评价？', image_base64s: pictures });
    h.trace.length = 0;
    await send({ ...base, message_id: 'followup', user_id: 'speaker', text: '看完再回答呢？' });
    const plans = h.trace.filter(r => r.source === 'reply-turn-plan');
    assert.equal(plans.length, 1);
    assert.ok(!h.trace.some(r => ['reply-image-relevance', 'reply-context-relevance'].includes(r.source)));
    const [selection] = plans;
    assert.equal(selection.wire.params.messages.flatMap(m => m.content).filter(p => p.type === 'image').length, 3);
    const generation = h.trace.find(r => r.source === 'conversation-reply');
    assert.deepEqual(generation.wire.params.messages.flatMap(m => m.content).filter(p => p.type === 'image').map(p => p.image), pictures.map(p => 'data:image/png;base64,' + p));
    assert.equal(h.officialCalls(), 0);
  });
}
