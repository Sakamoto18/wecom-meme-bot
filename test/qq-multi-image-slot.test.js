import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatProviderError } from '../src/chat-client.js';
import { SwitchableChatClient } from '../src/chat-provider-switch.js';
import { withReplyPriority, currentReplySignal, currentReplyPriority } from '../src/reply-priority.js';
import { withQqReplyBudget, qqReplyTiming } from '../src/qq-reply-budget.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const multi = { usageSource: 'image-understanding', qqMultiImage: true, timeoutMs: 60_000 };
function fixture(run) {
  const calls = [];
  const provider = name => ({ isConfigured: true, async complete(_history, input, options) {
    assert.equal(Object.hasOwn(options, 'qqMultiImage'), false);
    calls.push({ name, input, options, priority: currentReplyPriority() });
    return run(input, name, options);
  } });
  class Client extends SwitchableChatClient {
    mode = 'commandcode-http-trial';
    get route() { return this.mode; }
  }
  const client = new Client({ httpTrial: provider('go'), official: provider('official'), logger: {} });
  const send = (input, options = multi, signal) =>
    withReplyPriority(true, () => client.complete([], input, options), { signal });
  return { calls, client, send };
}

test('多个群的多图任务共享一个 Go 槽位，文字、单图和其他阶段不排在图片后面', async () => {
  const gates = new Map(['g1-a', 'g2-a', 'g1-b', 'g2-b'].map(id => [id, Promise.withResolvers()]));
  const { calls, send } = fixture(input => gates.get(input)?.promise ?? input);
  const batches = [...gates.keys()].map(id => send(id));
  await flush();
  assert.deepEqual(calls.map(c => c.input), ['g1-a']);
  assert.deepEqual(await Promise.all([
    send('text', { usageSource: 'conversation-reply' }),
    send('single', { ...multi, qqMultiImage: false }),
    send('single-legacy', { usageSource: 'image-understanding' }),
    send('plan', { ...multi, usageSource: 'reply-turn-plan' }),
  ]), ['text', 'single', 'single-legacy', 'plan']);
  const order = [];
  for (const [id, gate] of gates) {
    order.push(id);
    assert.deepEqual(calls.filter(c => gates.has(c.input)).map(c => c.input), order);
    gate.resolve(id);
    await flush();
  }
  assert.deepEqual(await Promise.all(batches), [...gates.keys()]);
  assert.ok(calls.every(c => c.name === 'go' && c.priority === 'foreground'));
});

test('取消等待队首、中间和末尾时立即退出，不占用量也不影响其余图片的顺序', async () => {
  const gate = Promise.withResolvers();
  const { calls, send } = fixture(input => input === 'active' ? gate.promise : input);
  const active = send('active');
  const ids = ['head', 'keep1', 'middle', 'keep2', 'tail'];
  const queue = ids.map(id => {
    const controller = new AbortController();
    return { controller, result: send(id, multi, controller.signal) };
  });
  await flush();
  for (const index of [0, 2, 4]) {
    queue[index].controller.abort();
    await assert.rejects(queue[index].result, { name: 'AbortError' });
  }
  assert.deepEqual(calls.map(c => c.input), ['active']);
  gate.resolve('active');
  assert.deepEqual(await Promise.all([active, queue[1].result, queue[3].result]), ['active', 'keep1', 'keep2']);
  assert.deepEqual(calls.map(c => c.input), ['active', 'keep1', 'keep2']);
});

test('正在识别的任务被追问取消或抛出本地异常后，下一张能继续，无付费补答', async () => {
  const { calls, send } = fixture((input, provider) => {
    if (provider === 'go' && input === 'old') {
      return new Promise((_, reject) => currentReplySignal().addEventListener('abort',
        () => reject(new ChatProviderError('cancelled')), { once: true }));
    }
    if (input === 'error') throw Error('local accounting failed');
    return input;
  });
  const controller = new AbortController();
  const old = send('old', multi, controller.signal);
  const failed = send('error');
  const next = send('new');
  await flush();
  assert.deepEqual(calls.map(c => c.input), ['old']);
  controller.abort();
  await Promise.all([assert.rejects(old, { name: 'AbortError' }), assert.rejects(failed, /accounting failed/)]);
  assert.equal(await next, 'new');
  assert.deepEqual(calls.map(c => [c.name, c.input]), [['go', 'old'], ['go', 'error'], ['go', 'new']]);
});

test('本地排队计入整轮延迟，保留单次请求时限，已过绝对截止时间的任务不向上游发出', async t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const gate = Promise.withResolvers();
  const { calls, send } = fixture(input => input === 'first' ? gate.promise : input);
  const first = send('first');
  const expired = send('expired', { ...multi, deadlineAt: now + 1000 });
  const fresh = withQqReplyBudget(async () => {
    await send('fresh');
    return qqReplyTiming().elapsedMs;
  });
  await flush();
  t.mock.timers.tick(12_000);
  await assert.rejects(expired, /超时/);
  gate.resolve('done');
  await first;
  assert.equal(await fresh, 12_000);
  assert.deepEqual(calls.map(c => [c.name, c.input]), [['go', 'first'], ['go', 'fresh']]);
  assert.equal(calls[1].options.timeoutMs, 60_000);
  assert.equal(calls[1].options.deadlineAt, now + 72_000);
});

test('官方路由与账户冷却不限制多图并发，等待时收到限额也不会继续请求 Go', async () => {
  for (const mode of ['official', 'cooldown', 'on-limit']) {
    const go = Promise.withResolvers(), official = Promise.withResolvers();
    const { client, calls, send } = fixture((_input, provider) => provider === 'go' ? go.promise : official.promise);
    if (mode === 'official') client.mode = 'official';
    if (mode === 'cooldown') client.httpCooldownUntil = Date.now() + 60_000;
    const results = [send('first'), send('second'), send('third')];
    await flush();
    if (mode === 'on-limit') {
      assert.deepEqual(calls.map(c => c.name), ['go']);
      go.reject(Object.assign(new ChatProviderError('limit'), { status: 429 }));
      await flush();
    }
    assert.deepEqual(calls.filter(c => c.name === 'official').map(c => c.input), ['first', 'second', 'third']);
    assert.equal(calls.filter(c => c.name === 'go').length, mode === 'on-limit' ? 1 : 0);
    official.resolve('reply');
    assert.deepEqual(await Promise.all(results), ['reply', 'reply', 'reply']);
  }
});

test('不同客户端独立调度，排队中的图片遵循切换后的官方路由', async () => {
  const gate = Promise.withResolvers();
  const { client, calls, send } = fixture(input => input === 'first' ? gate.promise : input);
  const first = send('first');
  const second = send('second');
  await flush();
  const other = fixture(input => input);
  assert.equal(await other.send('independent'), 'independent');
  assert.deepEqual(calls.map(c => c.input), ['first']);
  client.mode = 'official';
  assert.equal(await send('new'), 'new');
  gate.resolve('first');
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  assert.deepEqual(calls.map(c => [c.name, c.input]), [['go', 'first'], ['official', 'new'], ['official', 'second']]);
});
