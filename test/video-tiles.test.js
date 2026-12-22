import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { Jimp } from 'jimp';
import { renderVideoTiles } from '../src/video-tiles.js';
import { replyPriorityState, withReplyPriority } from '../src/reply-priority.js';

async function screenshot(width, height, color, mime = 'image/jpeg') {
  const picture = new Jimp({ width, height, color });
  picture.setPixelColor(0xffffffff, 0, 0);
  return (await picture.getBuffer(mime, { quality: 75 })).toString('base64');
}

// Reference the former in-process pipeline including the final alpha blend.
async function original(frames) {
  const grid = new Jimp({ width: 1440, height: Math.ceil(frames.length / 3) * 270, color: 0x000000ff });
  for (const [i, frame] of frames.entries()) {
    const picture = await Jimp.read(Buffer.from(frame.image, 'base64'));
    picture.contain({ w: 480, h: 270 });
    grid.composite(picture, i % 3 * 480, Math.floor(i / 3) * 270);
  }
  return grid.getBuffer('image/jpeg', { quality: 80 });
}

test('video tiles preserve JPEG bytes, odd frame dimensions, alpha, timestamps and a partial last grid', async () => {
  const landscape = await screenshot(640, 360, 0x551100ff);
  const portrait = await screenshot(131, 283, 0x4499ccff);
  const square = await screenshot(147, 149, 0x995533ff);
  const alpha = await screenshot(53, 31, 0xffcc007f, 'image/png');
  const frames = [landscape, portrait, square, portrait, square, landscape, square, landscape, portrait,
    alpha, square, portrait, landscape].map((image, i) => ({ time: i * 1.25, image }));
  const result = await renderVideoTiles(frames, 9, String);
  assert.deepEqual(result.map(({ start, end, times }) => [start, end, times]), [
    [0, 10, '0、1.25、2.5、3.75、5、6.25、7.5、8.75、10'],
    [11.25, 15, '11.25、12.5、13.75、15'],
  ]);
  for (const [i, tile] of result.entries()) {
    assert(Buffer.isBuffer(tile.image));
    assert(tile.image.equals(await original(frames.slice(i * 9, i * 9 + 9))));
  }
});

test('bounded pressure pacing rechecks a foreground reply before rendering the next grid', async () => {
  const image = await screenshot(60, 43, 0x2255aaff);
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const release = Promise.withResolvers();
  const gaps = [];
  let secondRead = false;
  const work = renderVideoTiles([{ time: 0, image }, { time: 1,
    get image() { secondRead = true; return image; } }], 1, String, {
    busy: () => true,
    pause: ms => { gaps.push(ms); paused.resolve(); return resume.promise; },
  });
  await Promise.race([paused.promise, work]);
  const reply = withReplyPriority(true, () => release.promise);
  try {
    resume.resolve();
    await setImmediate();
    assert.equal(replyPriorityState().waitingBackground, 1);
    assert.equal(secondRead, false);
  } finally {
    release.resolve();
    await reply;
  }
  assert.equal((await work).length, 2);
  assert.deepEqual(gaps, [250]);
  assert.equal(secondRead, true);
});

test('concurrent clips use one worker, release it on completion and isolate corrupt frames', async t => {
  const image = await screenshot(42, 51, 0x1122ffff);
  const workers = [];
  const record = thread => workers.push(thread);
  process.on('worker', record);
  t.after(() => process.off('worker', record));
  const [bad, good] = await Promise.allSettled([
    renderVideoTiles([{ time: 0, image: 'YWJj' }], 1, String),
    renderVideoTiles([{ time: 1, image }], 1, String),
  ]);
  assert.equal(bad.status, 'rejected');
  assert.equal(good.status, 'fulfilled');
  assert.equal(good.value[0].start, 1);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].threadId, -1);
  await assert.rejects(renderVideoTiles([{ time: 0, image: 'YWJj' }], 1, String));
  assert.equal(workers[1].threadId, -1);
  await assert.rejects(renderVideoTiles([], 0, String), RangeError);
});

test('a worker exit rejects the pending grid and a later clip starts normally', async t => {
  const image = await screenshot(42, 51, 0x1122ffff);
  const stop = worker => { void worker.terminate(); };
  process.once('worker', stop);
  t.after(() => process.off('worker', stop));
  await assert.rejects(renderVideoTiles([{ time: 0, image }], 1, String), /视频拼图线程退出/);
  assert.equal((await renderVideoTiles([{ time: 0, image }], 1, String)).length, 1);
});
