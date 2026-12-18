import test from 'node:test';
import assert from 'node:assert/strict';
import { QqBotService } from '../src/qq-service.js';
import { ConversationStore } from '../src/conversation-store.js';

const links = ['https://v.douyin.com/one/', 'https://v.douyin.com/two/'];
const share = { message_type: 'group', group_id: 'card', user_id: 'sender', media_share: true, text: links.join(' ') };

function fixture(resolve) {
  const records = [];
  const service = new QqBotService({
    conversationStore: new ConversationStore(), logger: {},
    mediaResolver: { enabled: true, resolve },
    mediaUsageTracker: { record: row => records.push(row) },
  });
  return { service, records };
}

test('多链接共用一次冷启动等待，先完成的第二条仍按原顺序返回', { timeout: 3000 }, async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const starts = [];
  const { service, records } = fixture(async (item, options) => {
    starts.push(options.startDelayGroup);
    if (item.url === links[0]) await first.promise;
    else second.resolve();
    return { url: item.url + 'result.mp4' };
  });
  const result = service.handleMessage(share);
  try {
    await second.promise;
    assert.equal(starts.length, 2);
    assert.ok(starts[0]);
    assert.equal(starts[0], starts[1]);
  } finally {
    first.resolve();
  }
  assert.deepEqual((await result).messages.map(x => x.url), links.map(url => url + 'result.mp4'));
  assert.equal(records.length, 2);
});

test('多链接只有一条可用时复用成功结果，视频或图集都不重复解析或重复计费', async () => {
  for (const good of [0, 1]) {
    for (const gallery of [true, false]) {
      const calls = [];
      const { service, records } = fixture(async item => {
        calls.push(item.url);
        if (item.url !== links[good]) throw new Error('无效链接');
        return gallery ? { contentKind: 'gallery', images: ['https://example.org/img.png'] }
          : { url: 'https://example.org/good.mp4' };
      });
      const result = await service.handleMessage(share);
      assert.deepEqual(calls, links);
      assert.equal(result.mode, gallery ? 'media-gallery' : 'media');
      assert.equal(result.messages.length, 1);
      assert.equal(result.messages[0].url ?? result.messages[0].images[0],
        gallery ? 'https://example.org/img.png' : 'https://example.org/good.mp4');
      assert.equal(records.length, 1);
    }
  }
});

test('所有链接都失败时保留第一条错误提示，不重试第一条', async () => {
  const calls = [];
  const { service } = fixture(async item => {
    calls.push(item.url);
    throw Object.assign(new Error('个人主页'), { code: 'DOUYIN_PROFILE_SHARE' });
  });
  const result = await service.handleMessage(share);
  assert.deepEqual(calls, links);
  assert.equal(result.mode, 'media-unavailable');
  assert.match(result.messages[0].text, /抖音用户主页/);
});
