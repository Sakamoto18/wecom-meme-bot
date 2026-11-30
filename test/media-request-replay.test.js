import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaRequestReplay } from '../src/media-request-replay.js';
import { createQqApiServer } from '../src/qq-api.js';

const token = 'a'.repeat(32);
const payload = { message_id: '123', group_id: '913546080', media_share: true, text: 'https://v.douyin.com/test/' };
const result = { mode: 'media', messages: [{ type: 'video', url: 'https://cdn.example/video.mp4' }] };

test('concurrent transport retries join one execution and replay the completed result', async () => {
  const run = createMediaRequestReplay();
  let count = 0, finish;
  const task = () => { count++; return new Promise(resolve => { finish = resolve; }); };
  const first = run(token, payload, task);
  const second = run(token, payload, task);
  await Promise.resolve();
  finish(result);
  assert.deepEqual(await Promise.all([first, second]), [result, result]);
  assert.deepEqual(await run(token, payload, task), result);
  assert.equal(count, 1);
  await assert.rejects(run(token, { ...payload, group_id: 'other' }, task), { statusCode: 409 });
});

test('errors and oversized results remain tombstones instead of executing again', async () => {
  for (const throws of [false, true]) {
    const run = createMediaRequestReplay({ maxBytes: 1 });
    let calls = 0;
    const task = () => { calls++; if (throws) throw new Error('upstream'); return result; };
    if (throws) await assert.rejects(run(token, payload, task), /upstream/u);
    else assert.deepEqual(await run(token, payload, task), result);
    await assert.rejects(run(token, payload, task));
    assert.equal(calls, 1);
  }
});

test('capacity cannot evict pending recovery; expired entries release capacity', async () => {
  let clock = 0, finish;
  const run = createMediaRequestReplay({ maxEntries: 1, maxBytes: 1000, ttlMs: 10, now: () => clock });
  const pending = run(token, payload, () => new Promise(resolve => { finish = resolve; }));
  await Promise.resolve();
  clock = 100;
  await assert.rejects(run('b'.repeat(32), payload, () => result), { statusCode: 503 });
  finish(result);
  await pending;
  clock = 111;
  assert.deepEqual(await run('b'.repeat(32), payload, () => result), result);
});

test('ordinary requests and distinct bridge invocations keep existing deduplication behavior', async () => {
  const run = createMediaRequestReplay();
  let calls = 0;
  const task = () => { calls++; return result; };
  await run(undefined, payload, task);
  await run(token, { ...payload, media_share: false }, task);
  await run(token, payload, task);
  await run('b'.repeat(32), payload, task);
  assert.equal(calls, 4);
});

test('API recovers a dropped HTTP response without returning duplicate/empty or executing twice', async () => {
  let calls = 0, started, complete, firstSocket;
  const entered = new Promise(resolve => { started = resolve; });
  const server = createQqApiServer({ apiToken: 'test', service: { handleMessage: async () => {
    calls++; started();
    return new Promise(resolve => { complete = () => resolve(result); });
  } } });
  server.on('connection', socket => { firstSocket ||= socket; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v1/qq/message`;
  const options = { method: 'POST', headers: { Authorization: 'Bearer test',
    'Content-Type': 'application/json', 'X-Longtu-Media-Request': token }, body: JSON.stringify(payload) };
  try {
    const first = fetch(url, options).catch(error => error);
    await entered;
    firstSocket.destroy();
    assert.ok(await first instanceof Error);
    const retry = fetch(url, options);
    complete();
    const response = await retry;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, ...result });
    assert.equal(calls, 1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
