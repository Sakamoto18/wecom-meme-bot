import test from 'node:test';
import assert from 'node:assert/strict';
import { retrieveVideoReply, videoMessagesFor } from '../src/video-retrieval.js';
import { normalizeTurnPlan } from '../src/reply-turn-planner.js';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';

const urls = ['https://www.bilibili.com/video/BV1example/', 'https://www.douyin.com/video/12345',
  'https://www.xiaohongshu.com/explore/abc123?xsec_token=signed%2Btoken&xsec_source=pc_search'];
const selected = { id: '1', matches_request: true, is_video: true, confidence: 'high' };
function fixture(overrides = {}) {
  const calls = { searches: [], model: [], captures: [], usage: [] };
  const options = {
    request: { action: 'retrieve', queries: ['五台山 橘猫 带路 半小时 民宿 原视频'] },
    questionEvidence: { userText: '去把视频找回来', quotedText: '', images: [{ visibleText: ['橘猫带路半小时到民宿'] }] },
    chatClient: { async complete(history, input, settings) {
      calls.model.push({ input, settings }); return JSON.stringify(selected);
    } },
    webSearch: { async search(query) { calls.searches.push(query); return { results: [{ url: urls[0], title: '橘猫带路' }] }; } },
    mediaResolver: { enabled: true, async resolve(candidate, settings) {
      calls.captures.push({ candidate, settings }); return { url: 'https://media.example/video.mp4',
        officialUrl: 'https://media.example/official.mp4', title: '橘猫带路', author: '作者', coverUrl: 'https://media.example/cover.jpg', cid: '42', quality: 80 };
    } },
    recordUsage: row => calls.usage.push(row), ...overrides,
  };
  return { calls, options, run: () => retrieveVideoReply(options) };
}

test('三个平台搜索命中后直接返回现有视频载荷，保留来源、卡片和官方QQ地址', async () => {
  for (const [index, url] of urls.entries()) {
    const f = fixture({ webSearch: { async search() { return { results: [{ url, title: '橘猫带路' }] }; } },
      resolveOptions: { skipStartDelay: true } });
    const reply = await f.run();
    assert.equal(reply.mode, 'media'); assert.equal(reply.sourceUrl, url);
    assert.equal(f.calls.captures[0].candidate.provider, ['bilibili', 'douyin', 'xiaohongshu'][index]);
    assert.equal(f.calls.captures[0].candidate.url, url);
    assert.equal(f.calls.captures[0].settings.skipStartDelay, true);
    assert.equal(reply.messages[0].sourceUrl, url);
    assert.equal(reply.messages[0].officialUrl, 'https://media.example/official.mp4');
    assert.equal(reply.messages[0].author, '作者'); assert.ok(reply.messages[0].mediaCacheKey);
    assert.equal(f.calls.usage.length, 1);
  }
});

test('不支持的平台只返回真实链接，不调用抓取器；伪装平台域名也不抓取', async () => {
  for (const url of ['https://weibo.com/tv/show/1034:example', 'https://www.douyin.com.attacker.example/video/1']) {
    const f = fixture({ webSearch: { async search() { return { results: [{ url, title: '视频' }] }; } } });
    const result = await f.run(); assert.equal(result.messages[0].text, url); assert.equal(f.calls.captures.length, 0);
  }
});

test('空选择、低置信、非视频、无效ID或伪造URL不能冒充找到', async () => {
  for (const decision of [{ ...selected, id: '' }, { ...selected, id: '999' }, { ...selected, confidence: 'low' },
    { ...selected, is_video: false }, { ...selected, matches_request: false }, { url: urls[0] }, 'not-json']) {
    const f = fixture({ chatClient: { async complete() { return typeof decision === 'string' ? decision : JSON.stringify(decision); } } });
    assert.equal((await f.run()).status, 'not-found'); assert.equal(f.calls.captures.length, 0);
  }
});

test('原始像素和归属证据用于匹配，模型不能修改实际搜索URL', async () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } };
  const f = fixture({ imageBlocks: [image], chatClient: { async complete(_h, input) {
    assert.deepEqual(input[1], image); assert.match(input[0].text, /橘猫带路半小时/);
    return JSON.stringify({ ...selected, url: 'https://invented.example/video' });
  } } });
  assert.equal((await f.run()).sourceUrl, urls[0]);
});

test('抓取失败、图文结果和空结果都保留可点击来源，不宣称发送成功', async () => {
  for (const result of [new Error('timeout'), { contentKind: 'gallery', images: ['cover'] }, {}, null]) {
    const f = fixture({ mediaResolver: { enabled: true, async resolve() { if (result instanceof Error) throw result; return result; } } });
    const reply = await f.run(); assert.equal(reply.mode, 'video-retrieval'); assert.match(reply.messages[0].text, /https:\/\//);
    assert.equal(reply.sourceUrl, urls[0]); assert.ok(!reply.messages.some(m => m.type === 'video'));
  }
});

test('群平台白名单和抓取总开关仍生效，不能借搜索绕过', async () => {
  for (const changes of [{ allowProvider: () => false }, { mediaResolver: { enabled: false } }]) {
    const f = fixture(changes); const reply = await f.run();
    assert.equal(reply.sourceUrl, urls[0]); assert.equal(reply.mode, 'video-retrieval'); assert.equal(f.calls.captures.length, 0);
  }
});

test('禁联网仍能处理当前引用的真实链接，不能搜索或凭旧机器人答案造候选', async () => {
  const f = fixture({ searchEnabled: false, questionEvidence: { userText: '把这条视频发一下', quotedText: urls[0] } });
  assert.equal((await f.run()).mode, 'media'); assert.equal(f.calls.searches.length, 0);
  const old = fixture({ searchEnabled: false, history: [{ role: 'assistant', content: '找到了 ' + urls[0] }] });
  assert.equal((await old.run()).status, 'search-disabled'); assert.equal(old.calls.model.length, 0);
});

test('搜索最多两条且并发，单个失败不吞掉其他结果，禁止拿会话身份查询', async () => {
  const f = fixture({ request: { action: 'retrieve', queries: ['失败查询', '有效线索', '不应搜索'] },
    webSearch: { async search(query) { if (query === '失败查询') throw Error('failed'); assert.equal(query, '有效线索'); return { results: [{ url: urls[0] }] }; } } });
  assert.equal((await f.run()).mode, 'media');
  const blocked = fixture({ request: { action: 'retrieve', queries: ['群昵称123 视频'] }, questionEvidence: {
    userText: '找视频', transportParticipants: [{ name: '群昵称123' }],
  } });
  assert.equal((await blocked.run()).status, 'search-failed'); assert.equal(blocked.calls.searches.length, 0);
});

test('多分P/多视频共享卡片并保留独立缓存标识', () => {
  const result = videoMessagesFor({ provider: 'bilibili' }, { title: '系列', mediaItems: [
    { url: 'https://media.example/1', cid: 1, coverUrl: 'https://cover.example/1' },
    { url: 'https://media.example/2', cid: 2, coverUrl: 'https://cover.example/2' },
  ] });
  assert.equal(result.length, 2); assert.notEqual(result[0].mediaCacheKey, result[1].mediaCacheKey);
  assert.equal(result[0].images.length, 2); assert.deepEqual(result[1].images, []);
});

test('视频意图只接受模型明确动作，默认和否定不触发；归一化可重复', () => {
  for (const video_request of [undefined, null, false, 'retrieve', { action: 'discuss' }]) {
    assert.equal(normalizeTurnPlan({ video_request }).videoRequest, null);
  }
  const plan = normalizeTurnPlan({ video_request: { action: 'retrieve', queries: ['a', 'b', 'c'] } });
  assert.equal(normalizeTurnPlan(plan).videoRequest.action, 'retrieve'); assert.equal(plan.videoRequest.queries.length, 2);
});

test('已明确归属 B 站的请求不会因候选未核实而回退搜索抖音和小红书', async () => {
  const searched = [];
  const f = fixture({
    request: { action: 'retrieve', preferredPlatform: 'bilibili', strict: true,
      queries: ['吴亦凡 孙笑川 高中谈恋爱'] },
    chatClient: { async complete() { return JSON.stringify({ ...selected, matches_request: false }); } },
    nativeSearch: { async search(site) {
      searched.push(site);
      return site === 'bilibili' ? [{ url: urls[0], title: '相似但未核实' }] : [];
    } },
    webSearch: { async search(query, options) {
      assert.equal(query, '吴亦凡 孙笑川 高中谈恋爱');
      assert.deepEqual(options.includeDomains, ['bilibili.com']);
      return { results: [] };
    } },
  });
  const reply = await f.run();
  assert.deepEqual(searched, ['bilibili']);
  assert.equal(reply.status, 'not-found');
  assert.equal(f.calls.captures.length, 0);
});

test('候选核对允许视频内歌词或正文与标题不同，并在 B 站候选未确认时继续查同站公开索引', async () => {
  const searchOrder = [], evidence = [];
  const f = fixture({
    request: { action: 'retrieve', preferredPlatform: 'bilibili', strict: true,
      queries: ['A路人 なぜは司马顔してる'] },
    questionEvidence: { userText: 'A路人的なぜは司马顔してる' },
    nativeSearch: { async search(site) {
      searchOrder.push('native:' + site);
      return [{ url: 'https://www.bilibili.com/video/BV1YJ411u7RT',
        title: '日语版年少有为翻唱', author: '葉月墨' }, { url: urls[0], author: 'A路人', title: '另一首歌' }];
    } },
    webSearch: { async search(query, options) {
      searchOrder.push('index');
      assert.equal(query, 'A路人 なぜは司马顔してる');
      assert.deepEqual(options.includeDomains, ['bilibili.com']);
      return { results: [{ url: urls[1], title: '不在指定平台' }, {
        url: 'https://www.bilibili.com/video/BV124411m7Ry/',
        title: '年少有为魔改日语版', author: 'A路人',
        description: '日语版的年少有为《ラースーゼンデニュウピー》，以“司馬顔”为主题',
      }] };
    } },
    chatClient: { async complete(_, input, settings) {
      const { candidates } = JSON.parse(input);
      evidence.push({ candidates, prompt: settings.systemPrompt });
      const match = candidates.find(c => c.author === 'A路人' && c.description.includes('司馬顔'));
      return JSON.stringify(match ? { ...selected, id: match.id } : { ...selected, matches_request: false });
    } },
  });
  const reply = await f.run();
  assert.equal(evidence.length, 2);
  assert.match(evidence[0].prompt, /候选标题不需要逐字包含用户描述/);
  assert.deepEqual(evidence[1].candidates.map(c => c.provider), ['bilibili']);
  assert.equal(f.calls.captures.length, 1);
  assert.equal(reply.mode, 'media');
  assert.deepEqual(searchOrder, ['native:bilibili', 'index']);
  assert.equal(f.calls.captures[0].candidate.url, 'https://www.bilibili.com/video/BV124411m7Ry/');
});

test('抖音验证失败时说明云端 Edge 人工验证和本轮不会自动续跑', async () => {
  const f = fixture({
    request: { action: 'retrieve', queries: ['视频标题'] },
    nativeSearch: { async search(site) {
      if (site === 'douyin') throw new Error('challenge');
      return [];
    } },
    webSearch: { async search() { return { results: [] }; } },
  });
  const reply = await f.run();
  assert.equal(reply.status, 'search-failed');
  assert.match(reply.messages[0].text, /抖音需要完成验证/);
  assert.match(reply.messages[0].text, /Provider Edge/);
  assert.match(reply.messages[0].text, /重新搜索/);
  assert.match(reply.messages[0].text, /不会自动续跑/);
  assert.match(reply.messages[0].text, /不会绕过验证/);
});

test('真实对话入口从图片规划进入视频交付，不再落进普通文字回答', async () => {
  const f = fixture(); let planned;
  const service = new QqBotService({ ...f.options, conversationStore: new ConversationStore(),
    imageOcrEnabled: false, logger: { log() {}, warn() {}, info() {} },
    replyTurnPlanner: { enabled: true, async plan(input) { planned = input; return normalizeTurnPlan({
      video_request: f.options.request, search: { allowed: true },
    }); } },
  });
  const message = { chattype: 'group', chatid: '1109147947', msgid: 'retrieve-test',
    from: { userid: 'test-user' }, text: { content: '去把视频找回来' } };
  const reply = await service.replyConversation(message, '去把视频找回来', '测试群友', {
    directBotMention: true, imageBlocks: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
    imageAnalysis: { items: [{ visibleText: ['五台山 橘猫带路 半小时 民宿'], description: '视频截图' }] },
  });
  assert.equal(reply.mode, 'media'); assert.equal(f.calls.model.length, 1);
  assert.equal(f.calls.model[0].settings.usageSource, 'video-retrieval-select');
  assert.ok(planned.questionEvidence.images[0].visibleText.includes('五台山 橘猫带路 半小时 民宿'));
});
