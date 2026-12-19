import assert from 'node:assert/strict';
import test from 'node:test';
import { CpuPressure, backgroundBusy } from '../src/background-load.js';
import { withReplyPriority } from '../src/reply-priority.js';
import { VideoLearningCoordinator } from '../src/video-learning.js';
import { VideoLearningStore } from '../src/video-learning-store.js';
import { TiebaStyleLearner } from '../src/tieba-style-learning.js';
import { QqGroupMemory } from '../src/group-memory.js';

test('Windows CPU guard uses deltas, sustained pressure and sustained recovery', () => {
  const guard = new CpuPressure();
  let idle = 0, user = 0;
  function sample(percent) {
    idle += 100 - percent;
    user += percent;
    guard.sample([0, 1].map(() => ({ times: { idle, user, sys: 0, nice: 0, irq: user } })));
    return guard.hot;
  }
  assert.deepEqual([0, 86, 90, 84, 85, 90, 85].map(sample),
    [false, false, false, false, false, false, true]);
  assert.deepEqual([84, 64, 64, 65, 64, 60, 50].map(sample),
    [true, true, true, true, true, true, false]);
  [99, 99, 99].forEach(sample);
  guard.sample([]);
  assert.equal(guard.hot, false);
  [90, 90, 90, 90].forEach(sample);
  guard.sample([{ times: { idle: 0, user: 0, sys: 0, nice: 0 } }]);
  assert.equal(guard.hot, false);
});

test('queued requests with waiters pass older background work, then the saved queue resumes', async t => {
  let now = 1000, busy = true;
  const store = new VideoLearningStore({ databaseFilePath: ':memory:', now: () => now++ });
  t.after(() => store.close());
  const runner = new VideoLearningCoordinator({ store, now: () => now, backgroundBusy: () => busy });
  for (const [topic, metadata] of [['catchup', { catchup: '2026-12-19' }], ['passive', { background: true }],
    ['joined', { background: true, waiters: [{ messageId: '123' }] }], ['user', { directLink: true }]]) {
    store.createOrJoinTask({ topic, metadata });
  }
  const calls = [];
  runner.processTask = async task => {
    calls.push(task.topic);
    store.updateTask(task.taskKey, { status: 'completed' });
  };
  runner.curriculum.tick = async () => calls.push('scheduled');
  runner.catchupDue = () => false;
  await runner.tick();
  assert.deepEqual(calls, ['joined', 'user']);
  assert.equal(store.nextQueuedTask().topic, 'catchup');
  busy = false;
  await runner.tick();
  assert.deepEqual(calls, ['joined', 'user', 'catchup', 'passive', 'scheduled']);
});

test('budget denial does not reprice every tick or delay the author curriculum', async t => {
  let now = 1000, attempts = 0, scheduled = 0;
  const store = new VideoLearningStore({ databaseFilePath: ':memory:', now: () => now });
  t.after(() => store.close());
  const runner = new VideoLearningCoordinator({ store, now: () => now, costControl: {
    async run() { attempts++; return { ran: false, retryAt: now + (attempts === 1 ? 60_000 : 86_400_000) }; },
  } });
  runner.curriculum.tick = async () => { scheduled++; };
  runner.catchupDue = () => 'day';
  await runner.tick();
  now += 15_000;
  await runner.tick();
  assert.equal(attempts, 1);
  now += 45_000;
  await runner.tick();
  assert.equal(attempts, 2);
  now += 300_000;
  await runner.tick();
  assert.equal(attempts, 3);
  assert.equal(scheduled, 4);
});

test('foreground lease defers optional style work and stopping interrupts the pressure wait', async () => {
  const group = new QqGroupMemory({ styleGroups: ['1'] });
  let refreshes = 0;
  group.refreshStyles = async () => { refreshes++; };
  const learner = new TiebaStyleLearner({ store: { state: () => ({}) },
    fetchImpl: async () => { throw Error('unexpected network'); } });
  await withReplyPriority(true, async () => {
    assert.equal(backgroundBusy(), true);
    group.startStyleRefresh();
    assert.ok(group.styleRefreshTimer);
    assert.equal(refreshes, 0);
    const ready = learner.ready();
    await learner.stop();
    assert.equal(await ready, false);
  });
  group.close();
  assert.equal(backgroundBusy(), false);
  assert.equal(group.styleRefreshTimer, null);
});
