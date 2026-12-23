import test from 'node:test';
import assert from 'node:assert/strict';
import { createProviderVideoSearch } from '../src/provider-video-search.js';
import { continueVideoTask, retrieveVideoReply, watchKey } from '../src/video-retrieval.js';
import { normalizeTurnPlan, ReplyTurnPlanner } from '../src/reply-turn-planner.js';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';

const exact = '【兄贵】童♂年 泽野螳螂';
const video = { title: '【兄贵】童♂年 - 泽野螳螂', url: 'https://www.bilibili.com/video/BV1iJ4m157h9' };
const clip = { url: 'https://www.douyin.com/video/123456789', title: '童♂年' };
const note = { url: 'https://www.xiaohongshu.com/explore/abc?xsec_token=xy%2Bz', title: '童♂年' };
const hit = JSON.stringify({ id: '1', matches_request: true, is_video: true, confidence: 'high' });
const miss = JSON.stringify({ id: '', confidence: 'low' });
const task = { action: 'retrieve', preferredPlatform: 'bilibili', queries: [exact, '童♂年'] };
function setup(extra = {}) {
  const calls = [];
  const opts = {
    request: task, questionEvidence: { userText: 'B站有，抓出来发这里' },
    nativeSearch: { async search(p, q) { calls.push(p + q); return p === 'bilibili' ? [video] : []; } },
    webSearch: { async search(q, options) { assert.deepEqual(options.sources, ['web']); calls.push('web');
      return { results: [{ url: 'https://example.org/watch/1' }] }; } },
    chatClient: { async complete() { return hit; } },
    mediaResolver: { enabled: true, async resolve(c) { calls.push(c.url); return { url: 'https://example.org/actual.mp4' }; } },
    ...extra,
  };
  return { calls, opts, run: () => retrieveVideoReply(opts) };
}

test('指定平台第一条命中直接走抓取，无站外或其他平台调用', async () => {
  const f = setup();
  assert.equal((await f.run()).mode, 'media');
  assert.deepEqual(f.calls, ['bilibili' + exact, video.url]);
});

test('首选平台允许一次换词，然后才查询其他站，三站均无匹配最后才查外站', async () => {
  const f = setup({ nativeSearch: { async search(p, q) { f.calls.push(p + q); return []; } } });
  assert.equal((await f.run()).status, 'link');
  assert.deepEqual(f.calls, ['bilibili' + exact, 'bilibili童♂年', 'douyin' + exact, 'xiaohongshu' + exact,
    'douyin童♂年', 'xiaohongshu童♂年', 'web', 'web']);
  const g = setup({ request: { ...task, strict: true }, chatClient: { async complete() { return miss; } } });
  assert.equal((await g.run()).status, 'not-found');
  assert.deepEqual(g.calls, ['bilibili' + exact, 'bilibili童♂年', 'web', 'web']);
});

test('未指定平台时三站并发，局部不可用不吞成功的小红书签名视频', async () => {
  let start;
  const gate = new Promise(resolve => { start = resolve; });
  const f = setup({ request: { ...task, preferredPlatform: '' }, nativeSearch: { async search(provider) {
    f.calls.push(provider);
    if (provider === 'xiaohongshu') { start(); return [note]; }
    await gate;
    if (provider === 'douyin') throw Error('login_required');
    return [];
  } } });
  assert.equal((await f.run()).sourceUrl, note.url);
  assert.deepEqual(f.calls, ['bilibili', 'douyin', 'xiaohongshu', note.url]);
});

test('失败、禁搜、平台禁用、身份线索和过时任务不会误抓', async () => {
  const f = setup({ request: { ...task, strict: true }, nativeSearch: { async search() { throw Error('challenge'); } } });
  assert.equal((await f.run()).status, 'search-failed');
  for (const [opts, expected] of [
    [{ searchEnabled: false }, 'search-disabled'],
    [{ request: { ...task, strict: true }, allowProvider: () => false }, 'provider-disabled'],
    [{ questionEvidence: { transportParticipants: [{ name: '童♂年' }] } }, 'search-failed'],
    [{ stopped: () => true }, undefined],
  ]) {
    const g = setup(opts);
    assert.equal((await g.run()).status, expected);
    assert.deepEqual(g.calls, []);
  }
  let stale = false;
  const g = setup({ stopped: () => stale, chatClient: { async complete() { stale = true; return hit; } } });
  assert.deepEqual((await g.run()).messages, []);
  assert.equal(g.calls.length, 1);
});

test('图搜保留多张原图和字幕，再比较封面和一次抽帧，模型不接触可调用的采样句柄', async () => {
  const images = ['first', 'second'].map(url => ({ type: 'image_url', image_url: { url } }));
  const f = setup({ request: { ...task, visual: true }, imageBlocks: images,
    questionEvidence: { images: [{ visibleText: ['音乐字幕'] }] },
    nativeSearch: {
      async search() { return [{ ...video, cover: 'cover', sampleId: 'server-only' }]; },
      async cover() { return 'cover-data'; },
      async sample(p, id) { f.calls.push([p, id]); return ['frame1', 'frame2']; },
    },
    chatClient: { async complete(h, blocks) {
      assert.deepEqual(blocks.slice(1, 3), images);
      assert.match(blocks[0].text, /音乐字幕/);
      assert.doesNotMatch(blocks[0].text, /server-only/);
      assert.equal(blocks[4].image_url.url, 'cover-data');
      return blocks.at(-1).image_url.url === 'frame2' ? hit : '{"sample_id":"1"}';
    } },
  });
  assert.equal((await f.run()).sourceUrl, video.url);
  assert.deepEqual(f.calls, [['bilibili', 'server-only'], video.url]);
});

test('纯文字描述画面时也会对照封面和提名候选的抽帧，无需用户截图', async () => {
  const userText = '只记得一只橘猫领着游客穿过雪地，最后跳到民宿门口';
  const f = setup({ request: { ...task, strict: true, visual: true, queries: ['雪地 橘猫 领路 民宿'] },
    questionEvidence: { userText },
    nativeSearch: {
      async search(site, q, visual) {
        f.calls.push([site, visual]);
        return [{ ...video, title: '今天又出门了', cover: 'cover', sampleId: 'opaque' }];
      },
      async cover() { return 'thumbnail'; },
      async sample(site, id) { f.calls.push([site, id]); return ['cat-at-door']; },
    },
    chatClient: { async complete(h, blocks) {
      const data = JSON.parse(blocks[0].text);
      assert.equal(data.questionEvidence.userText, userText);
      assert.equal(blocks[2].image_url.url, 'thumbnail');
      assert.equal(data.candidates[0].can_sample, blocks.length === 3);
      return blocks.at(-1).image_url.url === 'cat-at-door' ? hit : '{"sample_id":"1"}';
    } },
  });
  assert.equal((await f.run()).sourceUrl, video.url);
  assert.deepEqual(f.calls, [['bilibili', true], ['bilibili', 'opaque'], video.url]);
});

test('同一 BV 的站内作者和索引台词合在一起核对，保留原链接，排除项两侧都生效', async () => {
  const rounds = [];
  const f = setup({ request: { ...task, strict: true, queries: ['冰箱里住着一列火车', '冰箱 火车'] },
    questionEvidence: { userText: '找小明那条说冰箱里住着一列火车的视频' },
    nativeSearch: { async search() { return [{ ...video, title: '厨房日记', author: '小明' }]; } },
    webSearch: { async search() { return { results: [{ url: video.url + '/', title: '厨房日记',
      description: '冰箱里住着一列火车' }] }; } },
    chatClient: { async complete(_, input) {
      const { candidates } = JSON.parse(input);
      rounds.push(candidates);
      return candidates[0].author === '小明' && candidates[0].indexEvidence?.description === '冰箱里住着一列火车' ? hit : miss;
    } },
  });
  assert.equal((await f.run()).sourceUrl, video.url);
  assert.deepEqual(rounds.map(rows => rows.length), [1, 1]);
  assert.deepEqual(f.calls.splice(0), [video.url]);
  f.opts.rejected = [watchKey(video.url)];
  assert.equal((await f.run()).status, 'not-found');
  assert.equal(rounds.length, 2);
  assert.deepEqual(f.calls, []);
});

test('站内结果为空时仍从指定平台查找内容线索，禁用平台不能参与核对', async () => {
  const domains = [];
  const f = setup({ request: { ...task, strict: true, queries: ['我听见雨滴落在青青草地'] },
    nativeSearch: { async search() { return []; } },
    webSearch: { async search(q, options) {
      domains.push(options.includeDomains);
      return { results: [clip, video] };
    } },
  });
  assert.equal((await f.run()).sourceUrl, video.url);
  assert.deepEqual(domains, [['bilibili.com']]);
  assert.deepEqual(f.calls, [video.url]);
});

test('被拒视频换参数仍排除，新任务不沿用旧站点和排除项', async () => {
  const previous = { request: task, lastKey: watchKey(video.url), rejected: [] };
  const next = { action: 'retrieve', queries: [], continuation: true, excludePrevious: true };
  const state = continueVideoTask(next, previous);
  const f = setup({ ...state, nativeSearch: { async search(p) {
    return p === 'bilibili' ? [{ url: video.url + '/?p=1' }] : p === 'douyin' ? [clip] : [];
  } } });
  assert.equal((await f.run()).sourceUrl, clip.url);
  assert.equal(continueVideoTask({ ...next, continuation: false }, previous).rejected.length, 0);
});

test('站内客户端合并并发、隔离视觉缓存，拒绝不受信封面和过大响应', async () => {
  let calls = 0;
  const client = createProviderVideoSearch({ DOUYIN_PROVIDER_URL: 'http://localhost:9001/resolve' }, async (url, options) => {
    calls++;
    assert.equal(options.redirect, 'error');
    if (url.hostname !== 'localhost') return new Response(new Uint8Array(500001), { headers: { 'content-type': 'image/jpeg' } });
    assert.equal(url.pathname, '/video/search');
    return Response.json({ status: 'success', results: [video] });
  });
  const search = () => client.search('bilibili', exact);
  await Promise.all([search(), search()]);
  await search();
  assert.equal(calls, 1);
  await client.search('bilibili', exact, true);
  for (const url of ['https://hdslb.com.evil.invalid/1', 'http://127.0.0.1/1', 'https://example.com@i0.hdslb.com/1']) {
    assert.equal(await client.cover('bilibili', url), '');
  }
  assert.equal(calls, 2);
  assert.equal(await client.cover('bilibili', 'https://i0.hdslb.com/1'), '');
  assert.equal(calls, 3);
});

test('合并历史选择无效时保留有效动作，显式 null 不走第二次模型', async () => {
  let n = 0;
  const planner = new ReplyTurnPlanner({ chatClient: { isConfigured: true, async complete() {
    n++;
    return JSON.stringify({ video_request: n === 1 ? task : null, history_ids: n === 1 ? [999] : [] });
  } } });
  const params = { content: '举例', histories: [], directRequest: true, previousVideoTask: task };
  assert.equal((await planner.plan(params)).videoRequest.preferredPlatform, 'bilibili');
  assert.equal((await planner.plan(params)).videoRequest, null);
  assert.equal(n, 2);
});

test('真实对话入口按群和发送者隔离任务，15分钟后不带回', async () => {
  let now = Date.now();
  const seen = [];
  const f = setup();
  const service = new QqBotService({ ...f.opts, providerVideoSearch: f.opts.nativeSearch,
    logger: { log() {}, warn() {} }, now: () => now, conversationStore: new ConversationStore(),
    replyTurnPlanner: { enabled: true, async plan(input) {
      seen.push(input.previousVideoTask?.preferredPlatform);
      return normalizeTurnPlan({ video_request: task });
    } } });
  async function ask(group, user) {
    const message = { chattype: 'group', chatid: group, msgid: String(seen.length + 1), from: { userid: user } };
    const reply = await service.replyConversation(message, exact, '提问者', { directBotMention: true });
    assert.equal(reply.mode, 'media');
  }
  await ask('g', 'u'); await ask('g', 'u'); await ask('g', 'v'); await ask('h', 'u');
  now += 900001;
  await ask('g', 'u');
  assert.deepEqual(seen, [undefined, 'bilibili', undefined, undefined, undefined]);
});

test('指定站点被验证拦截时先限定同站公开索引，外站返回无效', async () => {
  const strict = { ...task, strict: true };
  const f = setup({ request: strict, nativeSearch: { async search() { throw Error('challenge'); } },
    webSearch: { async search(q, options) {
      assert.deepEqual(options.includeDomains, ['bilibili.com']);
      return { results: [clip, video] };
    } } });
  assert.equal((await f.run()).sourceUrl, video.url);
  assert.deepEqual(f.calls, [video.url]);
  const g = setup({ request: strict, nativeSearch: { async search() { throw Error('challenge'); } } });
  assert.match((await g.run()).messages[0].text, /B站需要完成验证/);
});

test('明确找抖音时先查 Exa 的抖音域名索引，命中后不打开站内搜索页', async () => {
  const f = setup({
    request: { action: 'retrieve', preferredPlatform: 'douyin', strict: true, queries: [exact, '童♂年'] },
    questionEvidence: { userText: '抖音搜童♂年，找视频发出来' },
    nativeSearch: { async search() { f.calls.push('browser'); return []; } },
    webSearch: { async search(query, options) {
      assert.deepEqual(options.includeDomains, ['douyin.com', 'iesdouyin.com']);
      assert.deepEqual(options.sources, ['web']);
      f.calls.push('index:' + query);
      return { results: [video, { url: 'https://www.douyin.com/user/abc' }, clip] };
    } },
  });
  assert.equal((await f.run()).mode, 'media');
  assert.deepEqual(f.calls, ['index:' + exact, 'index:童♂年', clip.url]);
});

test('抖音公开索引未命中后仍回到站内搜索，验证码时不重复查询已试过的索引', async () => {
  const f = setup({
    request: { action: 'retrieve', preferredPlatform: 'douyin', strict: true, queries: [exact, '童♂年'] },
    questionEvidence: { userText: '抖音搜童♂年，找视频发出来' },
    nativeSearch: { async search(site) { f.calls.push('native:' + site); throw Error('challenge'); } },
    webSearch: { async search(query, options) {
      assert.deepEqual(options.includeDomains, ['douyin.com', 'iesdouyin.com']);
      f.calls.push('index:' + query);
      return { results: [] };
    } },
  });
  const reply = await f.run();
  assert.equal(reply.status, 'search-failed');
  assert.match(reply.messages[0].text, /作品分享链接/);
  assert.deepEqual(f.calls, ['index:' + exact, 'index:童♂年', 'native:douyin']);
});

test('抖音禁用或禁搜时不查公开索引，已有媒体命中也不重复查询', async () => {
  const request = { ...task, preferredPlatform: 'douyin', strict: true };
  for (const opts of [{ allowProvider: () => false }, { searchEnabled: false }]) {
    const f = setup({ request, ...opts });
    assert.equal((await f.run()).status, opts.allowProvider ? 'provider-disabled' : 'search-disabled');
    assert.deepEqual(f.calls, []);
  }
  const f = setup({ request, matchCache: new Map(),
    nativeSearch: { async search() { f.calls.push('native'); return [clip]; } },
    mediaResolver: { enabled: true, cacheTtlMs: 60000, async resolve(_, opts) {
      f.calls.push(opts.cacheOnly ? 'cached' : 'capture');
      return { url: 'https://example.org/clip.mp4' };
    } },
  });
  assert.equal((await f.run()).mode, 'media');
  assert.deepEqual(f.calls.splice(0), ['web', 'web', 'native', 'capture']);
  assert.equal((await f.run()).mode, 'media');
  assert.deepEqual(f.calls, ['cached']);
});

test('抖音精选移动作品页与站内结果按作品 ID 去重，新增证据可以复核，用户排除仍生效', async () => {
  const mobile = { ...clip, url: 'https://jingxuan.douyin.com/m/video/123456789' };
  assert.equal(watchKey(mobile.url), watchKey(clip.url));
  const f = setup({ request: { ...task, preferredPlatform: 'douyin', strict: true },
    webSearch: { async search() { return { results: [mobile, clip] }; } },
    chatClient: { async complete(_, input) {
      const rows = JSON.parse(input).candidates;
      f.calls.push([rows.length, rows[0].origin, rows[0].author]);
      return rows[0].author ? hit : miss;
    } },
    nativeSearch: { async search() { return [{ ...clip, author: '作者' }]; } },
  });
  assert.equal((await f.run()).mode, 'media');
  assert.deepEqual(f.calls.splice(0), [[1, 'web', ''], [1, 'douyin', '作者'], clip.url]);
  f.opts.rejected = [watchKey(clip.url)];
  assert.equal((await f.run()).status, 'not-found');
  assert.deepEqual(f.calls, []);
});

test('抖音索引异常仍用站内结果，已核实的索引作品抓取失败则保留链接', async () => {
  const request = { ...task, preferredPlatform: 'douyin', strict: true };
  const f = setup({ request,
    webSearch: { async search() { throw Error('timeout'); } },
    nativeSearch: { async search() { f.calls.push('native'); return [clip]; } },
  });
  assert.equal((await f.run()).mode, 'media');
  assert.deepEqual(f.calls.splice(0), ['native', clip.url]);
  f.opts.webSearch.search = async () => ({ results: [clip] });
  f.opts.mediaResolver.resolve = async () => { throw Error('timeout'); };
  const reply = await f.run();
  assert.equal(reply.sourceUrl, clip.url);
  assert.equal(reply.status, 'capture-failed');
  assert.deepEqual(f.calls, []);
});

test('抖音截图找片可核对索引候选，抽帧失败仍保留站内封面核对机会', async () => {
  const f = setup({ request: { ...task, preferredPlatform: 'douyin', strict: true, visual: true },
    imageBlocks: [{ type: 'image_url', image_url: { url: 'input' } }],
    webSearch: { async search() { return { results: [clip] }; } },
    mediaResolver: { enabled: true, async resolve() { return { url: 'https://example.org/result.mp4', mediaId: 'clip' }; },
      async getMediaFile() { f.calls.push('sample'); return null; } },
    nativeSearch: { async search() { return [{ ...clip, cover: 'cover' }]; },
      async cover() { f.calls.push('cover'); return 'data:image/jpeg;base64,AA=='; } },
    chatClient: { async complete(_, blocks) {
      const row = JSON.parse(blocks[0].text).candidates[0];
      if (row.can_sample) return JSON.stringify({ sample_id: row.id });
      return blocks.length === 4 ? hit : miss;
    } },
  });
  assert.equal((await f.run()).mode, 'media');
  assert.deepEqual(f.calls, ['sample', 'cover']);
});

test('首轮规划损坏时仅恢复有效动作，不放宽禁搜且不取未选择历史图', async () => {
  const seen = [];
  const planner = new ReplyTurnPlanner({ chatClient: { isConfigured: true, async complete(_, body, options) {
    seen.push(options.usageSource);
    if (seen.length === 1) return '{"video_request":';
    assert.equal(typeof body, 'string');
    return JSON.stringify({ video_request: task, search: { allowed: false } });
  } } });
  const result = await planner.plan({ directRequest: true, content: '找这个视频，不要联网' });
  assert.equal(result.videoRequest.preferredPlatform, 'bilibili');
  assert.equal(result.search.allowed, false);
  assert.deepEqual(seen, ['reply-turn-plan', 'video-retrieval-intent']);
});

test('站内缓存到期后刷新；抖音人工通过验证后可立即重试', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let calls = 0, manualCheck = true;
  const client = createProviderVideoSearch({ DOUYIN_PROVIDER_URL: 'http://localhost:9001' }, async url => {
    if (String(url).endsWith('/login-status')) {
      return Response.json({ browser_ready: true, state: manualCheck ? 'challenge' : 'unknown', manual_check: manualCheck });
    }
    calls++;
    return Response.json(calls === 2 ? { status: 'failed', code: 'challenge' } : { status: 'success', results: [] });
  });
  await client.search('douyin', '1');
  await client.search('douyin', '1');
  assert.equal(calls, 1);
  t.mock.timers.tick(30001);
  await assert.rejects(client.search('douyin', '1'), /challenge/);
  await assert.rejects(client.search('douyin', '2'), /challenge/);
  assert.equal(calls, 2);
  manualCheck = false;
  await client.search('douyin', '2');
  assert.equal(calls, 3);
});

test('抖音验证状态不可用、需登录或仍在验证时维持冷却，过期后才允许普通请求', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let calls = 0, state;
  const client = createProviderVideoSearch({ DOUYIN_PROVIDER_URL: 'http://localhost:9001' }, async url => {
    if (url.pathname === '/login-status') {
      if (!state) throw Error('offline');
      return Response.json({ browser_ready: true, manual_check: false, ...state });
    }
    calls++;
    return Response.json(calls === 1 ? { status: 'failed', code: 'challenge' } : { status: 'success', results: [] });
  });
  await assert.rejects(client.search('douyin', '1'), /challenge/);
  for (state of [null, {}, { state: 'login_required' }, { state: 'challenge' },
    { state: 'unknown', browser_ready: false }, { state: 'unknown', manual_check: true }]) {
    await assert.rejects(client.search('douyin', '2'), /challenge/);
  }
  assert.equal(calls, 1);
  t.mock.timers.tick(90001);
  await client.search('douyin', '2');
  assert.equal(calls, 2);
});

test('按画面找片只准备模型指名的一条，抽帧后复用同一份抓取结果', async () => {
  const calls = [];
  const f = setup({ request: { ...task, visual: true }, imageBlocks: [{ type: 'image_url', image_url: { url: 'input' } }],
    nativeSearch: {
      async search() { return [{ ...video, sampleId: 'ticket' }]; },
      async sample() { calls.push('browser'); return ['frame']; },
    },
    mediaResolver: { enabled: true, async resolve() { calls.push('resolve'); return { url: 'https://example.org/a.mp4', mediaId: 'file' }; },
      async getMediaFile(id, options) {
        assert.equal(id, 'file');
        if (!options) return { remote: true, prefetchPromise: Promise.resolve() };
        assert.ok(options.requireComplete);
        calls.push('prefetched');
        return { remote: true };
      } },
    chatClient: { async complete(h, blocks) { return blocks.length === 2 ? '{"sample_id":"1"}' : hit; } },
  });
  assert.equal((await f.run()).mode, 'media');
  assert.deepEqual(calls, ['resolve', 'prefetched', 'browser']);
});

test('搜索列表、非观看页、图文不进入选择，核对失败不发送', async () => {
  const f = setup({ nativeSearch: { async search() { return [
    { url: 'https://search.bilibili.com/video?keyword=1' },
    { url: 'https://www.bilibili.com/' },
    { ...video, contentKind: 'gallery' },
  ]; } }, request: { ...task, strict: true } });
  assert.equal((await f.run()).status, 'not-found');
  assert.deepEqual(f.calls, ['web', 'web']);
  const bad = setup({ request: { ...task, strict: true }, chatClient: { async complete() { return 'invalid'; } } });
  assert.equal((await bad.run()).status, 'verification-failed');
  assert.deepEqual(bad.calls, ['bilibili' + exact, 'bilibili童♂年', 'web', 'web']);
});

test('无平台片名先查三站，先到的精准命中无需等慢站，后到失败不触发站外', async () => {
  let finish;
  const slow = new Promise(resolve => { finish = resolve; });
  const f = setup({ questionEvidence: { userText: '你去帮我找下 童♂年 这个视频 发群里' },
    request: { action: 'retrieve', title: '童♂年', queries: ['童♂年 视频', '童♂年 完整版'] },
    nativeSearch: { async search(site, query) {
      f.calls.push([site, query]);
      if (site === 'bilibili') return [video];
      await slow;
      throw Error('timeout');
    } } });
  try {
    const sentinel = new Promise(resolve => setImmediate(() => resolve({ status: 'late' })));
    const result = await Promise.race([f.run(), sentinel]);
    assert.equal(result.sourceUrl, video.url);
    assert.deepEqual(f.calls, [['bilibili', '童♂年'], ['douyin', '童♂年'], ['xiaohongshu', '童♂年'], video.url]);
  } finally { finish(); }
});

test('先到的候选不对时必须核验后到的另外两站，原作请求一次对照三站', async () => {
  for (const original of [false, true]) {
    const choices = [];
    const f = setup({ request: { ...task, preferredPlatform: '', original },
      nativeSearch: { async search(site) { return [({ bilibili: video, douyin: clip, xiaohongshu: note })[site]]; } },
      chatClient: { async complete(h, body) {
        const { candidates } = JSON.parse(body);
        choices.push(candidates.map(c => c.provider));
        const wanted = candidates.find(c => c.url === note.url);
        return wanted ? JSON.stringify({ ...JSON.parse(hit), id: wanted.id }) : miss;
      } } });
    assert.equal((await f.run()).sourceUrl, note.url);
    assert.deepEqual(choices, original ? [['bilibili', 'douyin', 'xiaohongshu']] : [['bilibili'], ['douyin', 'xiaohongshu']]);
    assert.deepEqual(f.calls, [note.url]);
  }
});

test('B 站站内接口保留片名符号与站内顺序，过滤非视频，接口异常才打开同站网页', async () => {
  const env = { BILIBILI_PROVIDER_URL: 'http://localhost:9001' };
  const routes = [];
  const client = createProviderVideoSearch(env, async (url, opts) => {
    routes.push(url.pathname);
    if (url.hostname === 'localhost') {
      assert.equal(opts.headers.cookie, undefined);
      return Response.json({ status: 'success', results: [video] });
    }
    assert.equal(url.hostname, 'api.bilibili.com');
    assert.equal(opts.redirect, 'error');
    if (url.pathname.endsWith('/nav')) return Response.json({ data: { wbi_img: {
      img_url: 'https://i0.hdslb.com/0123456789abcdef0123456789abcdef.png',
      sub_url: 'https://i0.hdslb.com/abcdef0123456789abcdef0123456789.png',
    } } });
    assert.equal(url.searchParams.get('search_type'), 'video');
    if (url.searchParams.get('keyword') === '备用') return Response.json({ code: 0, data: {} });
    assert.equal(url.searchParams.get('keyword'), '童♂年');
    return Response.json({ code: 0, data: { result: [
      { type: 'article', bvid: 'BV1iJ4m157h9', title: '图文' },
      { type: 'video', bvid: 'bad', title: '无效' },
      { type: 'video', bvid: 'BV1iJ4m157h9', title: '【兄贵】<em>童♂年</em> - 泽野螳螂', author: '上传者' },
    ] } });
  }, { bilibiliSession: async () => '' });
  const rows = await client.search('bilibili', '童♂年');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, video.url);
  assert.equal(rows[0].title, video.title);
  assert.equal(rows[0].source, 'site-api');
  assert.equal(routes.length, 2);
  assert.deepEqual(await client.search('bilibili', '备用'), [video]);
  assert.equal(routes.at(-1), '/video/search');
});

test('双核环境三站任务只占一个网页加载槽，失败及时释放给下一站', async () => {
  const env = { DOUYIN_PROVIDER_URL: 'http://localhost:9001', XHS_PROVIDER_URL: 'http://localhost:9001' };
  let count = 0, peak = 0;
  const client = createProviderVideoSearch(env, async (url, opts) => {
    peak = Math.max(peak, ++count);
    await new Promise(resolve => setImmediate(resolve));
    count--;
    if (JSON.parse(opts.body).provider === 'douyin') throw Error('timeout');
    return Response.json({ status: 'success', results: [] });
  }, { browserSlots: 1 });
  const outcomes = await Promise.allSettled(['douyin', 'xiaohongshu', 'bilibili'].map(p => client.search(p, '童♂年')));
  assert.equal(peak, 1);
  assert.deepEqual(outcomes.map(r => r.status), ['rejected', 'fulfilled', 'fulfilled']);
});

test('239375116 只在直接找片时放行三站，普通分享和别的群不继承权限', async () => {
  const sites = { bilibili: video, douyin: clip, xiaohongshu: note };
  let request;
  let plans = 0;
  const f = setup();
  const service = new QqBotService({ ...f.opts, conversationStore: new ConversationStore(),
    logger: { log() {}, info() {}, warn() {} }, mediaExcludedGroups: ['239375116', 'blocked'],
    mediaGroupAllowedProviders: new Map([['limited', new Set(['douyin'])]]),
    videoRetrievalExtraGroups: ['239375116'],
    providerVideoSearch: { async search(site) { f.calls.push(site); return [sites[site]]; } },
    replyTurnPlanner: { enabled: true, async plan() { plans++; return normalizeTurnPlan({ video_request: request }); } },
  });
  const group = { group_id: '239375116', user_id: 'u', message_type: 'group', bot_user_id: 'bot' };
  const addressed = { ...group, mentions: [{ user_id: 'bot' }], text: '帮我找到童♂年并发出来' };
  for (const item of Object.values(sites)) {
    const reply = await service.handleMessage({ ...group, media_share: true, text: item.url });
    assert.equal(reply.mode, 'media-excluded');
    assert.deepEqual(reply.messages, []);
  }
  assert.equal(plans, 0);
  assert.deepEqual(f.calls, []);
  request = { ...task, preferredPlatform: '', title: '童♂年' };
  assert.equal((await service.handleMessage(addressed)).mode, 'media');
  assert.deepEqual(f.calls.splice(0), ['bilibili', 'douyin', 'xiaohongshu', video.url]);
  for (const [site, item] of Object.entries(sites)) {
    request = { ...task, preferredPlatform: site, strict: true };
    assert.equal((await service.handleMessage({ ...addressed, text: '去指定站找 ' + site })).mode, 'media');
    assert.deepEqual(f.calls.splice(0), site === 'douyin'
      ? ['web', 'web', site, item.url] : [site, item.url]);
  }
  request = { ...task, strict: true };
  const linked = await service.handleMessage({ ...addressed, text: '把这条视频发来 ' + video.url, media_share: true });
  assert.equal(linked.mode, 'media');
  assert.deepEqual(f.calls.splice(0), [video.url]);
  for (const group_id of ['blocked', 'limited']) {
    const result = await service.handleMessage({ ...addressed, group_id });
    assert.equal(result.status, 'provider-disabled');
  }
  assert.deepEqual(f.calls, []);
});

test('相同视频跨群复用有效媒体，核对新请求，来源失效后重新搜索，不缓存引用链接', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const calls = [];
  const usage = [];
  const media = { url: 'http://localhost:8787/media/v', cid: '12', outputBytes: 1234 };
  let ready = false;
  const f = setup({ request: { ...task, title: '童♂年' }, matchCache: new Map(),
    recordUsage: event => usage.push(event),
    chatClient: { async complete(h, body) { calls.push(JSON.parse(body).questionEvidence.userText); return hit; } },
    mediaResolver: { enabled: true, cacheTtlMs: 60_000, async resolve(c, { cacheOnly }) {
      if (cacheOnly) return ready ? media : null;
      ready = true;
      calls.push('capture');
      return media;
    } },
  });
  const first = await f.run();
  assert.equal(first.mode, 'media');
  f.opts.questionEvidence = { userText: '另一个群也想看童♂年' };
  f.opts.request = { ...f.opts.request, preferredPlatform: '', queries: ['童♂年 视频'] };
  const second = await f.run();
  assert.deepEqual(first.messages, second.messages);
  assert.deepEqual(f.calls, ['bilibili' + exact]);
  assert.deepEqual(calls, ['B站有，抓出来发这里', 'capture', '另一个群也想看童♂年']);
  assert.equal(usage.at(-1).operation, 'cache');
  assert.equal(usage.at(-1).outputBytes, 0);
  ready = false;
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(calls.at(-1), 'capture');
  t.mock.timers.tick(1_800_001);
  await f.run();
  assert.equal(f.calls.length, 4);
  f.opts.matchCache.clear();
  f.opts.questionEvidence = { userText: '发这个', quotedText: video.url };
  await f.run();
  assert.equal(f.opts.matchCache.size, 0);
});

test('缓存尊重平台、作者、换片、图搜、原作和禁搜，模型拒绝则继续站内搜索', async () => {
  let probes = 0;
  const f = setup({ request: { ...task, title: '童♂年', strict: true }, matchCache: new Map(),
    mediaResolver: { enabled: true, cacheTtlMs: 600_000, async resolve(c, { cacheOnly }) {
      if (cacheOnly) probes++;
      return { url: 'https://example.org/actual.mp4' };
    } },
  });
  const base = { ...f.opts };
  await f.run();
  for (const change of [
    { allowProvider: () => false }, { searchEnabled: false }, { rejected: [watchKey(video.url)] },
    { request: { ...base.request, preferredPlatform: 'douyin' } }, { request: { ...base.request, author: '另一个作者' } },
    { request: { ...base.request, original: true } }, { request: { ...base.request, visual: true } },
    { imageBlocks: [{ type: 'image_url', image_url: { url: 'image' } }] },
  ]) await retrieveVideoReply({ ...base, ...change });
  assert.equal(probes, 0);
  f.calls.length = 0;
  let rounds = 0;
  const result = await retrieveVideoReply({ ...base, chatClient: { async complete() { return ++rounds === 1 ? miss : hit; } } });
  assert.equal(result.mode, 'media');
  assert.equal(probes, 0);
  assert.equal(rounds, 2);
  assert.deepEqual(f.calls, ['bilibili' + exact]);
});

test('最后一个订阅者离开才取消搜索，中途退出不会污染下轮候选缓存', async () => {
  let attempts = 0;
  const gates = [];
  const client = createProviderVideoSearch({ DOUYIN_PROVIDER_URL: 'http://localhost:9001' }, (_, { signal }) => {
    attempts++;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      gates.push({ signal, resolve });
    });
  }, { browserSlots: 1 });
  const a = new AbortController(), b = new AbortController();
  const one = client.search('douyin', exact, false, { signal: a.signal });
  const two = client.search('douyin', exact, false, { signal: b.signal });
  a.abort();
  await assert.rejects(one, { name: 'AbortError' });
  assert.equal(gates[0].signal.aborted, false);
  gates[0].resolve(Response.json({ status: 'success', results: [clip] }));
  assert.deepEqual(await two, [clip]);
  const three = client.search('douyin', 'other', false, { signal: b.signal });
  b.abort();
  await assert.rejects(three, { name: 'AbortError' });
  assert.equal(gates[1].signal.aborted, true);
  const later = client.search('douyin', 'other');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 3);
  gates[2].resolve(Response.json({ status: 'success', results: [] }));
  assert.deepEqual(await later, []);
});

test('三站启动，拿到可发媒体后关掉运行中的搜索并撤回排队页', async () => {
  const started = [], aborted = [], traces = [];
  const env = { BILIBILI_PROVIDER_URL: 'http://localhost', DOUYIN_PROVIDER_URL: 'http://localhost', XHS_PROVIDER_URL: 'http://localhost' };
  const nativeSearch = createProviderVideoSearch(env, async (_, { body, signal }) => {
    const { provider } = JSON.parse(body);
    started.push(provider);
    if (provider === 'bilibili') return Response.json({ status: 'success', results: [video] });
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      aborted.push(provider);
      reject(signal.reason);
    }, { once: true }));
  }, { bilibiliSession: null, browserSlots: 1 });
  const f = setup({ request: { ...task, preferredPlatform: '' }, nativeSearch, trace: t => traces.push(t),
    mediaResolver: { enabled: true, async resolve() {
      assert.deepEqual(aborted, []);
      return { url: 'https://example.org/video.mp4' };
    } } });
  assert.equal((await f.run()).mode, 'media');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['bilibili', 'douyin']);
  assert.deepEqual(aborted, ['douyin']);
  assert.equal(traces.filter(t => t.stage === 'cancelled').length, 2);
  assert.equal(traces.some(t => t.stage === 'unavailable'), false);
});

test('首站核对通过但解析失败，继续核对其余站，全部失败保留首条链接', async () => {
  for (const succeed of [true, false]) {
    const attempts = [];
    const f = setup({ request: { ...task, preferredPlatform: '' },
      nativeSearch: { async search(site) { return site === 'bilibili' ? [video] : site === 'douyin' ? [clip] : []; } },
      mediaResolver: { enabled: true, async resolve({ url }) {
        attempts.push(url);
        if (!succeed || url === video.url) throw Error('gone');
        return { url: 'https://example.org/clip.mp4' };
      } } });
    const result = await f.run();
    assert.deepEqual(attempts, [video.url, clip.url]);
    assert.equal(result.sourceUrl, succeed ? clip.url : video.url);
    assert.equal(result.status, succeed ? 'resolved' : 'capture-failed');
  }
});

test('过期签名重搜同站，模型明确刷新绕过来源和候选缓存', async () => {
  let signed = note.url;
  const refresh = [];
  const f = setup({ request: { ...task, preferredPlatform: 'xiaohongshu', strict: true }, matchCache: new Map(),
    nativeSearch: { async search(_, q, visual, options) {
      refresh.push(options.forceRefresh);
      return [{ ...note, url: signed }];
    } },
    mediaResolver: { enabled: true, cacheTtlMs: 600_000, async resolve({ url }, { cacheOnly }) {
      if (cacheOnly) return null;
      if (url !== signed) throw Error('expired');
      return { url: 'https://example.org/video.mp4' };
    } } });
  assert.equal((await f.run()).sourceUrl, signed);
  signed = signed.replace('xy', 'new');
  assert.equal((await f.run()).sourceUrl, signed);
  f.opts.request.refresh = true;
  assert.equal((await f.run()).sourceUrl, signed);
  assert.deepEqual(refresh, [false, true, true]);
  assert.equal(normalizeTurnPlan({ video_request: { ...task, refresh: true } }).videoRequest.refresh, true);
});

test('管理员停止后及时退出仍在等待的站内请求', async () => {
  let stop = false;
  const f = setup({ stopped: () => stop, nativeSearch: { async search(p, q, v, { signal }) {
    stop = true;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  } } });
  const timer = setTimeout(() => {}, 1200);
  try { assert.equal((await f.run()).mode, 'admin-stop-preempted'); }
  finally { clearTimeout(timer); }
});
