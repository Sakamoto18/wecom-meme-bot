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

test('reply polling survives original HTTP deadline and retains the active-job guard', { timeout: 3000 }, async () => {
  let complete, calls = 0;
  const answer = { mode: 'model', messages: [{ type: 'text', text: '完整核查结果' }], references: ['https://example.org/source'] };
  const server = createQqApiServer({ apiToken: 'test', replyPollWaitMs: 10,
    service: { handleMessage: async () => { calls++; return new Promise(resolve => { complete = () => resolve(answer); }); } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer test', 'Content-Type': 'application/json', 'X-Longtu-Reply-Request': token };
  const body = { ...payload, media_share: false, text: '查一下引用里的消息' };
  try {
    const post = await fetch(base + '/v1/qq/message', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(post.status, 202);
    assert.deepEqual(await post.json(), { ok: true, mode: 'reply-pending', request_id: token, messages: [] });
    const path = base + '/v1/qq/reply-result?request_id=' + token;
    assert.equal((await fetch(path)).status, 401);
    assert.equal((await fetch(path, { headers })).status, 202);
    assert.equal((await fetch(base + '/v1/qq/operations', { headers }).then(r => r.json())).activeMessages, 1);
    const mismatch = await fetch(base + '/v1/qq/message', { method: 'POST', headers,
      body: JSON.stringify({ ...body, group_id: 'other' }) });
    assert.equal(mismatch.status, 409);
    complete();
    assert.deepEqual(await fetch(path, { headers }).then(r => r.json()), { ok: true, ...answer });
    assert.deepEqual(await fetch(base + '/v1/qq/message', { method: 'POST', headers,
      body: JSON.stringify(body) }).then(r => r.json()), { ok: true, ...answer });
    assert.equal(calls, 1);
    assert.equal((await fetch(base + '/v1/qq/operations', { headers }).then(r => r.json())).activeMessages, 0);
    assert.equal((await fetch(path.replace(token, 'b'.repeat(32)), { headers })).status, 404);
  } finally {
    complete?.(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});

test('late failure and expiry are explicit; polling never re-executes a lost request', async () => {
  let reject, clock = 0, calls = 0;
  const run = createMediaRequestReplay({ mediaOnly: false, waitMs: 1, ttlMs: 10, now: () => clock });
  assert.equal((await run(token, { ...payload, media_share: false }, () => {
    calls++; return new Promise((_resolve, fail) => { reject = fail; });
  })).mode, 'reply-pending');
  reject(new Error('late failure'));
  await assert.rejects(run.poll(token), /late failure/);
  await assert.rejects(run.poll(token), /late failure/);
  clock = 11;
  await assert.rejects(run.poll(token), { statusCode: 404 });
  assert.equal(calls, 1);
});
