import test from 'node:test';
import assert from 'node:assert/strict';
import { Jimp } from 'jimp';
import { xClue, readXPost } from '../src/x-post.js';
import { ReplyTurnPlanner } from '../src/reply-turn-planner.js';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';

const raw = { author: '@Public_Feed', posted_at: '2026-12-29 20:53', query: '这条评论配了什么', reply_author: 'ReplyArt' };
const photo = 'https://pbs.twimg.com/media/Test_abc.png?name=orig';
const tiny = await new Jimp({ width: 8, height: 8, color: 0xff1122ff }).getBuffer('image/jpeg');
const pixels = [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + tiny.toString('base64') } }];
const post = (id, user, text, parent, url) => ({ type: 'status', id, author: { screen_name: user }, text,
  created_timestamp: Date.parse('2026-12-29T20:53:29+08:00') / 1000, replying_to: { status: parent },
  media: { photos: url ? [{ url }] : [] } });
const root = post('123', 'public_feed', '原文はここです');
const reply = post('234', 'ReplyArt', '一张图', '123', photo);
const child = post('345', 'Another', '这里在玩配图的梗', '234');
const json = o => Response.json({ code: 200, ...o });

function fixture(changes = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    assert.equal(opts.redirect, 'error');
    calls.push(u);
    if (changes[u.pathname]) return changes[u.pathname](u);
    if (u.hostname === 'wsrv.nl') return new Response(tiny);
    if (u.pathname === '/2/profile/Public_Feed/statuses') return json({ results: [
      post('100', 'Reposted', '别人的转发'), root] });
    if (u.pathname === '/2/conversation/123') return json({ status: root, replies: [
      post('300', 'ReplyArt', '错误的父帖', '888'), reply] });
    if (u.pathname === '/2/conversation/234') return json({ status: reply, replies: [
      post('310', 'Another', '不相关的楼中楼', '999'), child] });
    throw new Error('unavailable');
  };
  return { calls, fetchImpl, read: opts => readXPost({ clue: xClue(raw), evidence: {}, images: pixels, fetchImpl, ...opts }) };
}

test('翻译界面按账号和分钟定位原文，严格核对父帖，取目标评论配图和楼中楼', async () => {
  const f = fixture();
  const r = await f.read();
  assert.equal(r.target, 'https://x.com/ReplyArt/status/234');
  assert.equal(r.replyCount, 1);
  assert.equal(r.childCount, 1);
  assert.match(r.context, /原文はここです/);
  assert.match(r.context, /这里在玩配图的梗/);
  assert.doesNotMatch(r.context, /错误的父帖|不相关的楼中楼|别人的转发/);
  assert.match(r.blocks[0].text, /234/);
  assert.deepEqual(r.blocks[1], pixels[0]);
  assert.equal(f.calls.find(u => u.hostname === 'wsrv.nl').searchParams.get('url'), photo);
});

test('没有分钟时按原图和候选语义选择，空选、越界和错误都不取第一条', async () => {
  for (const index of [null, 99, '0', 0]) {
    const f = fixture();
    const chatClient = { isConfigured: true, complete: async () => JSON.stringify({ index }) };
    const r = await f.read({ chatClient, clue: xClue({ author: raw.author }) });
    assert.equal(r.results.length > 0, index === 0);
    if (index !== 0) assert.equal(f.calls.length, 2);
  }
});

test('账号缺失时用 Exa 找公开帖链接，再按编号打开核对，拒绝伪域名', async () => {
  const f = fixture({ '/2/status/123': () => json({ status: root }) });
  let search;
  const r = await f.read({ clue: xClue({ query: '独特原句' }),
    chatClient: { isConfigured: true, complete: async () => '{"index":0}' },
    webSearch: { async search(q, opts) {
      search = opts;
      return { results: ['x.com.invalid/user/status/111', 'twitter.com/abc/status/123?s=20', 'x.com/abc/status/123',
        'x.com/user', 'x.com@invalid.example/u/status/999'].map(url => ({ url: 'https://' + url })) };
    } } });
  assert.deepEqual(search.includeDomains, ['x.com', 'twitter.com']);
  assert.equal(search.query, '独特原句');
  assert.equal(r.results[0].url, 'https://x.com/public_feed/status/123');
  assert.deepEqual(f.calls.map(u => u.pathname), ['/2/status/123', '/2/conversation/123']);
});

test('原帖与回复分别降级，错号和敏感图片不能当证据', async () => {
  for (const [payload, original] of [[{ status: reply }, false], [null, true],
    [{ status: root, replies: [{ ...reply, possibly_sensitive: true }] }, true]]) {
    const f = fixture({ '/2/conversation/123': () => payload ? json(payload) : new Response('', { status: 503 }) });
    const r = await f.read();
    assert.equal(!!r.results.length, original);
    assert.equal(r.blocks.length, 0);
    if (!payload) assert.match(r.context, /评论未读/);
  }
});

test('仅向固定公开域名读取图片，不发送会话身份和任意 URL', async () => {
  const f = fixture({ '/2/conversation/123': () => json({ status: root, replies: [
    post('234', 'ReplyArt', '回复', '123', 'https://pbs.twimg.com.evil.test/media/test.png')] }) });
  assert.equal((await f.read()).blocks.length, 0);
  assert.ok(f.calls.every(u => u.hostname === 'api.fxtwitter.com'));
  const other = fixture();
  await other.read({ evidence: { transportParticipants: [{ name: 'public_feed' }] } });
  assert.equal(other.calls.length, 0);
  assert.equal(xClue({ author: '../bad' }), null);
});

test('目标回复翻页查找，同一账号有多条时不擅自选图', async () => {
  for (const ambiguous of [true, false]) {
    const f = fixture({ '/2/conversation/123': u => u.searchParams.has('cursor')
      ? json({ status: root, replies: ambiguous ? [reply, { ...reply, id: '789' }] : [reply] })
      : json({ status: root, replies: [], cursor: { bottom: 'next' } }) });
    const r = await f.read();
    assert.equal(Boolean(r.target), !ambiguous);
    assert.equal(Boolean(r.blocks.length), !ambiguous);
  }
});

test('合并规划只允许查已选的历史截图，候选 0 有效，拒选或选错来源都不查', async () => {
  for (const ids of [[0], [1], []]) {
    const p = new ReplyTurnPlanner({ chatClient: { isConfigured: true, complete: async () =>
      JSON.stringify({ history_ids: [], image_ids: ids, x_post: { ...raw, image_id: 0 }, search: { fact_needed: false } }) } });
    const plan = await p.plan({ content: '上面那条呢', histories: [[]], recentImageContext: {
      messages: ['a', 'b'].map(messageId => ({ messageId, userId: 'u' })),
      images: ['a', 'b'].map(messageId => ({ messageId, base64: tiny.toString('base64') })) } });
    assert.equal(Boolean(plan?.xPost), ids[0] === 0);
  }
});

async function serviceTurn({ allowed = true, enabled = true, history = false, omitX = false } = {}) {
  const f = fixture();
  const calls = [];
  const chatClient = { isConfigured: true, async complete(_, input, options) {
    calls.push({ source: options.usageSource, input, options, at: f.calls.length });
    if (options.usageSource === 'image-understanding') return JSON.stringify({ description: '外文帖子', x_post: omitX ? null : raw });
    if (options.usageSource === 'reply-turn-plan') return JSON.stringify({ video_request: null, mode: 'banter',
      search: { allowed, fact_needed: false, culture_needed: false }, style_use: false, history_ids: [],
      image_ids: history ? [0] : [], x_post: history ? { ...raw, image_id: 0 } : null });
    if (options.usageSource === 'conversation-reply-review') return '{"ok":true}';
    return '他是在拿楼下配的那张图接梗。';
  } };
  const service = new QqBotService({ chatClient, conversationStore: new ConversationStore(), logger: { log() {}, warn() {} },
    webSearchEnabled: enabled, webSearch: { async search() { return { results: [], resultCount: 0, context: '' }; } },
    xPostFetch: f.fetchImpl, imageOcrEnabled: false, replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger: {} }) });
  if (history) service.rememberPayloadContextImages('group:55555', { imageBase64s: [tiny.toString('base64')] },
    { msgid: 'previous', from: { userid: '77777' } });
  await service.handleMessage({ message_type: 'group', group_id: '55555', user_id: '77777', bot_user_id: '99999',
    mentions: [{ user_id: '99999' }], text: '这是什么梗呀', message_id: 'now',
    ...(!history ? { image_base64: tiny.toString('base64') } : {}) });
  return { f, reply: calls.find(c => c.source === 'conversation-reply'), calls };
}

test('发图和先图后问都在第一轮发言前读原帖，不要求用户说查或规划要求事实搜索', async () => {
  for (const history of [true, false]) {
    const { reply, calls } = await serviceTurn({ history });
    assert.ok(reply?.at >= 4, JSON.stringify(calls.map(c => [c.source, c.at])));
    assert.match(reply.options.additionalSystemPrompt, /这里在玩配图的梗/);
    assert.equal(reply.input.filter(b => b.type === 'image_url').length, 2);
  }
});

test('未识别 X、用户禁止联网、群搜索关闭均不发请求', async () => {
  for (const opts of [{ allowed: false }, { enabled: false }, { omitX: true }]) {
    const { f, reply } = await serviceTurn(opts);
    assert.ok(reply);
    assert.equal(f.calls.length, 0);
  }
});

test('公开资料可用时用账号 ID 读时间线，平台搜图失败不丢已找到的原帖', async () => {
  const f = fixture({
    '/2/profile/Public_Feed': () => json({ user: { screen_name: 'Public_Feed', id: '321' } }),
    '/2/profile/id:321/statuses': () => json({ results: [root] }),
  });
  let started = false;
  const r = await f.read({ webSearch: { async search() { started = true; throw Error('search unavailable'); } } });
  assert.equal(started, true);
  assert.equal(r.target, 'https://x.com/ReplyArt/status/234');
  assert.ok(f.calls.some(u => u.pathname === '/2/profile/id:321/statuses'));
});

test('主帖接口返回的账号和时间必须都能对上，不能只按时间选中转发', async () => {
  const f = fixture({ '/2/profile/Public_Feed/statuses': () => json({ results: [post('456', 'Someone', '无关转发')] }) });
  const result = await f.read();
  assert.equal(result.results.length, 0);
  assert.equal(f.calls.some(url => url.pathname.startsWith('/2/conversation/')), false);
});
