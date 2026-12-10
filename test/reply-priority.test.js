import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { withReplyPriority, currentReplyPriority, waitForReplyPriority, replyPriorityState } from '../src/reply-priority.js';
import { OpenAICompatibleChatClient } from '../src/chat-client.js';
import { VideoLearningCoordinator } from '../src/video-learning.js';
import { createQqApiServer } from '../src/qq-api.js';
import { repliesIdle, waitForReplyIdle } from '../scripts/wait-for-reply-idle.mjs';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const flush = () => new Promise(r => setImmediate(r));

test('background waits through model-call gaps; foreground and lock-holding observation can finish', async () => {
  const finish = deferred(); let detached;
  const reply = withReplyPriority(true, async () => {
    assert.equal(currentReplyPriority(), 'foreground');
    detached = () => currentReplyPriority();
    await waitForReplyPriority();
    await finish.promise;
  });
  let backgroundStarted = false;
  const background = waitForReplyPriority().then(() => { backgroundStarted = true; });
  await flush(); assert.equal(backgroundStarted, false);
  assert.equal(replyPriorityState().activeReplies, 1);
  await withReplyPriority(false, () => waitForReplyPriority());
  finish.resolve(); await reply; await background;
  assert.equal(backgroundStarted, true); assert.equal(detached(), 'background');
  assert.deepEqual(replyPriorityState(), { activeReplies: 0, waitingBackground: 0 });
  await assert.rejects(withReplyPriority(true, async () => { throw Error('failure'); }));
  assert.equal(replyPriorityState().activeReplies, 0);
});

test('expired inherited lease cannot give detached learning foreground priority', async () => {
  const resume = deferred(); let job;
  await withReplyPriority(true, async () => { job = (async () => { await resume.promise; return currentReplyPriority(); })(); });
  resume.resolve(); assert.equal(await job, 'background');
});

test('background wait does not consume request timeout; Go gets priority on each tool round', async () => {
  const finish = deferred(); let calls = 0;
  const client = new OpenAICompatibleChatClient({ apiKey: 'fake', model: 'commandcode-http/fake', baseUrl: 'http://fake',
    fetchImpl: async (_url, request) => {
      calls++; assert.equal(request.signal.aborted, false);
      assert.equal(request.headers['X-Longtu-Priority'], 'background');
      return Response.json({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] });
    } });
  const reply = withReplyPriority(true, () => finish.promise);
  const background = client.complete([], 'learn', { timeoutMs: 5 });
  await new Promise(r => setTimeout(r, 15)); assert.equal(calls, 0);
  finish.resolve(); await reply; assert.equal(await background, 'done');
  client.fetchImpl = async (_url, request) => {
    assert.equal(request.headers['X-Longtu-Priority'], 'foreground');
    return Response.json({ choices: [{ message: { content: 'reply' }, finish_reason: 'stop' }] });
  };
  assert.equal(await withReplyPriority(true, () => client.complete([], 'reply')), 'reply');
});

test('real HTTP handler exposes authenticated in-flight work and foreground lease', async t => {
  const started = deferred(), finish = deferred();
  const server = createQqApiServer({ apiToken: 'fake-token', service: { async handleMessage() {
    assert.equal(currentReplyPriority(), 'foreground'); started.resolve(); await finish.promise;
    return { mode: 'chat', messages: [{ type: 'text', text: 'done' }] };
  } } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer fake-token' };
  assert.equal((await fetch(base + '/v1/qq/operations')).status, 401);
  const response = fetch(base + '/v1/qq/message', { method: 'POST', headers, body: JSON.stringify({ text: 'hello' }) });
  await started.promise;
  const status = await (await fetch(base + '/v1/qq/operations', { headers })).json();
  assert.equal(status.activeMessages, 1); assert.equal(status.activeReplies, 1);
  finish.resolve(); assert.equal((await response).status, 200);
  const idle = await (await fetch(base + '/v1/qq/operations', { headers })).json();
  assert.equal(idle.activeMessages, 0); assert.equal(idle.activeReplies, 0);
});

test('restart refuses active delivery, backend gaps, queued Go work and missing status', async () => {
  const backend = { ok: true, activeMessages: 0, activeReplies: 0 };
  const bridge = { ok: true, activeMessages: 0, idleSeconds: 50 };
  const adapter = { active: 0, waiting: 0 };
  assert.ok(repliesIdle(backend, bridge, adapter, 20));
  assert.ok(!repliesIdle({ ...backend, activeReplies: 1 }, bridge, adapter, 20));
  assert.ok(!repliesIdle(backend, { ...bridge, activeMessages: 1 }, adapter, 20));
  assert.ok(!repliesIdle(backend, bridge, { ...adapter, waiting: 1 }, 20));
  assert.ok(!repliesIdle(backend, {}, adapter, 20));
  let clock = 0;
  const common = { now: () => clock, sleep: async ms => { clock += ms; }, log: () => {}, timeoutMs: 3000, quietMs: 1000 };
  await assert.rejects(waitForReplyIdle({ ...common, readStatus: async () => [backend, { ...bridge, activeMessages: 1 }, adapter] }), /restart cancelled/);
  clock = 0;
  await waitForReplyIdle({ ...common, readStatus: async () => [backend, bridge, adapter] });
  assert.equal(clock, 1000);
  await assert.rejects(waitForReplyIdle({ ...common, readStatus: async () => { throw Error('unreachable'); } }), /unreachable/);
});


test('learning launched inside a reply detaches its inherited priority and waits', async () => {
  const finish = deferred(); let learning, ran = false;
  const coordinator = Object.assign(Object.create(VideoLearningCoordinator.prototype), {
    running: false, curriculum: { enabled: false, tick: async () => { ran = true; assert.equal(currentReplyPriority(), 'background'); } },
    curriculumRetry: { tick: async () => {} }, store: { nextQueuedTask: () => null }, catchupDue: () => false, logger: {},
  });
  const reply = withReplyPriority(true, async () => { learning = coordinator.tick(); await finish.promise; });
  await flush(); assert.equal(ran, false);
  finish.resolve(); await reply; await learning; assert.equal(ran, true); assert.equal(coordinator.running, false);
});
