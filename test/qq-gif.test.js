import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { GifWriter } from 'omggif';
import { Jimp } from 'jimp';
import { prepareImageBlocks, QqBotService, MODEL_EFFECTIVE_PIXELS } from '../src/qq-service.js';
import { parseTesseractLines } from '../src/image-ocr.js';
import { ConversationStore } from '../src/conversation-store.js';
import { ReplyTurnPlanner } from '../src/reply-turn-planner.js';

function gif(frames, w = 32, h = 20) {
  const buf = Buffer.alloc(512 * 1024);
  const writer = new GifWriter(buf, w, h, { palette: [0x000000, 0xff0000, 0xffffff, 0x0000ff] });
  for (const { x = 0, y = 0, width = w, height = h, color = 1, delay = 3, ...opts } of frames) {
    writer.addFrame(x, y, width, height, Buffer.alloc(width * height, color), { delay, ...opts });
  }
  return buf.subarray(0, writer.end()).toString('base64');
}
const late = gif(Array.from({ length: 26 }, (_, i) => i < 12 ? {} : { x: 4, y: 6, width: 24, height: 8, color: 2 }));
const urls = input => (Array.isArray(input) ? input : []).filter(b => b.type === 'image_url').map(b => b.image_url.url);
const decode = url => Jimp.read(Buffer.from(url.split(',')[1], 'base64'));
const colors = image => {
  const set = new Set();
  image.scan((x, y) => { set.add(image.getPixelColor(x, y)); });
  return set;
};

test('QQ 动图：后半段才出现的字和底图合成为一个视觉输入，OCR 不直接读取 GIF', async () => {
  const prepared = await prepareImageBlocks({ imageBase64s: [late] });
  assert.equal(prepared.imageCount, 1);
  const [url] = urls(prepared.blocks);
  assert.match(url, /^data:image\/png;/);
  assert.match(prepared.blocks[0].text, /^当前消息图片 1.*GIF.*26/);
  const sheet = await decode(url);
  assert.ok(sheet.width * sheet.height <= MODEL_EFFECTIVE_PIXELS);
  assert.equal(sheet.getPixelColor(6, 8), 0xff0000ff);
  assert.equal(sheet.getPixelColor(sheet.width - 7, sheet.height - 9), 0xffffffff);
  let ocr = 0, vision = 0;
  const service = new QqBotService({ logger: {}, imageOcrRecognizer: async file => {
    ocr++;
    const strip = await Jimp.read(await readFile(file));
    assert.equal(strip.width, 32 + 20);
    assert.equal(strip.height, 6 * (20 + 24));
    assert.equal(strip.getPixelColor(18, 20), 0xffffffff);
    assert.equal(strip.getPixelColor(18, strip.height - 20), 0x000000ff);
    return ['後半の字幕', '後半の字幕'];
  }, chatClient: { isConfigured: true, async complete(_, input, options) {
    vision++;
    assert.equal(options.usageSource, 'image-understanding');
    assert.deepEqual(urls(input), [url]);
    assert.match(input[0].text, /从左到右.*字幕/);
    assert.equal(input[0].text.split('後半の字幕').length, 2);
    return '{"description":"动图","visible_text":["後半の字幕"]}';
  } } });
  const result = await service.analyzeImages(prepared.blocks);
  assert.deepEqual(result.visibleText, ['後半の字幕']);
  assert.deepEqual([ocr, vision], [1, 1]);
});

test('只在非均匀采样点闪过一帧的字幕也能保留，首尾和顺序不变', async () => {
  const flash = gif(Array.from({ length: 31 }, (_, i) => i === 4
    ? { x: 4, y: 6, width: 24, height: 8, color: 2 } : { color: i === 30 ? 3 : 1 }));
  const { blocks } = await prepareImageBlocks({ quotedImageBase64s: [flash] });
  assert.match(blocks[0].text, /^引用消息图片 1.*GIF/);
  const image = await decode(urls(blocks)[0]);
  assert.equal(image.getPixelColor(8, 8), 0xff0000ff);
  assert.equal(image.getPixelColor(image.width - 8, image.height - 8), 0x0000ffff);
  let white = 0;
  image.scan((x, y) => { if (image.getPixelColor(x, y) === 0xffffffff) white++; });
  assert.equal(white, 24 * 8);
});

test('透明增量帧按 disposal 2 和 3 还原背景和前一画面', async () => {
  const input = gif([{}, { x: 0, width: 10, color: 2, disposal: 3 },
    { x: 10, width: 10, color: 3, disposal: 2 }, { color: 0, transparent: 0 }]);
  const { blocks } = await prepareImageBlocks({ quotedForwardImageBase64s: [input] });
  assert.match(blocks[0].text, /^引用合并转发图片 1.*GIF/);
  const im = await decode(urls(blocks)[0]);
  const left = im.width - 32, bottom = im.height - 20;
  assert.equal(im.getPixelColor(left + 4, 6), 0xffffffff);
  assert.equal(im.getPixelColor(4, bottom + 6), 0xff0000ff);
  assert.equal(im.getPixelColor(14, bottom + 6), 0x0000ffff);
  assert.equal(im.getPixelColor(left + 14, bottom + 6), 0x000000ff);
  assert.equal(im.getPixelColor(left + 24, bottom + 6), 0xff0000ff);
});

test('静态 GIF 原样保留，坏动图、异常尺寸不影响同行图片和来源编号', async () => {
  const single = gif([{}]);
  const huge = Buffer.from(late, 'base64');
  huge.writeUInt16LE(8200, 6);
  const bad = Buffer.from(late, 'base64').subarray(0, 20);
  const result = await prepareImageBlocks({ imageBase64s: [bad.toString('base64'), huge.toString('base64'), single, late] }, {});
  assert.equal(result.imageCount, 2);
  assert.equal(urls(result.blocks)[0], 'data:image/gif;base64,' + single);
  assert.equal(result.blocks[0].text, '当前消息图片 3');
  assert.match(result.blocks[2].text, /^当前消息图片 4.*GIF/);
  assert.ok(result.notice);
});

test('超长 GIF 有明确的降级提示，不宣称已看到全片', async () => {
  const input = gif(Array.from({ length: 700 }, () => ({})), 8, 8);
  const { blocks } = await prepareImageBlocks({ imageBase64s: [input] });
  assert.match(blocks[0].text, /未能抽帧/);
  assert.deepEqual(urls(blocks), ['data:image/gif;base64,' + input]);
});

test('追问时历史 GIF 先供模型选择，选中才给正文，且保留时间顺序', async () => {
  const calls = [];
  const chatClient = { isConfigured: true, async complete(_, input, opts) {
    calls.push({ source: opts.usageSource, input });
    if (opts.usageSource === 'reply-turn-plan') return JSON.stringify({ mode: 'banter', confidence: .95,
      video_request: null, history_ids: [], image_ids: this.ids, style_use: false });
    return '后面那行字才是重点。';
  } };
  const service = new QqBotService({ chatClient, conversationStore: new ConversationStore(),
    imageOcrEnabled: false, webSearchEnabled: false, logger: {},
    replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger: {} }) });
  for (const ids of [[], [0]]) {
    calls.length = 0;
    chatClient.ids = ids;
    await service.handleMessage({ message_type: 'group', group_id: 'g', message_id: 'q' + ids.length,
      user_id: 'u', bot_user_id: 'bot', mentions: [{ user_id: 'bot' }], text: '你看见后面写的字了吗',
      recent_group_context: { group_id: 'g', messages: [
        { message_id: 'a', user_id: 'u', sender_name: '甲', text: '[图片]' }],
      images: [{ message_id: 'a', base64: late }] } });
    const plan = calls.find(c => c.source === 'reply-turn-plan').input;
    const reply = calls.find(c => c.source === 'conversation-reply').input;
    assert.match(urls(plan)[0], /^data:image\/png;/);
    assert.match(JSON.stringify(plan), /候选 0.*GIF/);
    assert.deepEqual(urls(reply), ids.length ? urls(plan) : []);
    if (ids.length) assert.match(JSON.stringify(reply), /群聊历史图片 1.*GIF/);
  }
});

test('两帧大图受模型像素预算约束，保留前后两幅画面', async () => {
  const { blocks } = await prepareImageBlocks({ imageBase64s: [gif([{}, { color: 3 }], 1200, 900)] });
  const im = await decode(urls(blocks)[0]);
  assert.ok(im.width * im.height <= MODEL_EFFECTIVE_PIXELS);
  assert.ok(colors(im).has(0x0000ffff));
  assert.equal(im.getPixelColor(25, 25), 0xff0000ff);
});

test('本地 OCR 保留日文原句，不在假名之间插空格', () => {
  const words = ['お', 'つ', 'か', 'れ', 'さ', 'ま', '!'];
  const rows = words.map((word, i) => [5, 1, 1, 1, 1, i, 0, 0, 20, 20, 95, word].join('\t'));
  assert.deepEqual(parseTesseractLines(['header', ...rows].join('\n')), ['おつかれさま!']);
});

test('主动筛选也能看到动作顺序，低置信度保持静默', async () => {
  const calls = [];
  const service = new QqBotService({ logger: {}, imageOcrEnabled: false,
    chatClient: { isConfigured: true, async complete(_, input) {
      calls.push(input);
      return '{"candidate":"no"}';
    } } });
  const result = await service.preparePassiveImage({ groupId: 'g', userId: 'u',
    imageBase64s: [late] }, { allowVisualTriage: true });
  assert.equal(result.reason, 'passive-image-visual-low-information');
  assert.equal(calls.length, 1);
  assert.match(calls[0][0].text, /GIF 动图.*字幕/);
  assert.match(urls(calls[0])[0], /^data:image\/png;/);
});

test('群里直接发 GIF 时，识图、规划和正文复用同一张分镜，字幕写入追问摘要', async () => {
  const calls = [];
  const store = new ConversationStore();
  const chatClient = { isConfigured: true, async complete(_, input, opts) {
    calls.push({ source: opts.usageSource, input });
    if (opts.usageSource === 'image-understanding') {
      return '{"description":"先坐着，随后出现字幕","visible_text":["后面的字幕"]}';
    }
    if (opts.usageSource === 'reply-turn-plan') return JSON.stringify({ mode: 'banter', confidence: .95,
      video_request: null, history_ids: [], image_ids: [], style_use: false });
    return '这行字来得真是时候。';
  } };
  const service = new QqBotService({ chatClient, conversationStore: store, logger: {},
    imageOcrEnabled: false, webSearchEnabled: false, replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger: {} }) });
  await service.handleMessage({ message_type: 'group', group_id: 'g', message_id: 'a',
    user_id: 'u', bot_user_id: 'bot', mentions: [{ user_id: 'bot' }], text: '我发个表情包你自己体会一下',
    image_base64s: [late] });
  const vision = calls.filter(c => c.source === 'image-understanding');
  assert.equal(vision.length, 1);
  const expected = urls(vision[0].input);
  assert.equal(expected.length, 1);
  assert.match(expected[0], /^data:image\/png;/);
  for (const source of ['reply-turn-plan', 'conversation-reply']) {
    assert.deepEqual(urls(calls.find(c => c.source === source).input), expected);
  }
  assert.match(JSON.stringify(store.get('group:g')), /后面的字幕/);
});
