import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { VideoLearningStore } from '../src/video-learning-store.js';
import { VideoCurriculum } from '../src/video-curriculum.js';
import { VideoLearningCoordinator } from '../src/video-learning.js';
import { QqUsageTracker } from '../src/qq-usage-tracker.js';

test('主页获取不到登录态时暂停，不能匿名请求列表', async () => {
  const coordinator = Object.create(VideoLearningCoordinator.prototype);
  coordinator.cookieProvider = async () => '';
  coordinator.store = {};
  coordinator.fetchImpl = async () => { throw new Error('不应请求 B 站'); };
  const curriculum = new VideoCurriculum(coordinator, { mid: '123', recipients: ['456'] });
  await assert.rejects(curriculum.page(2), error => error.retryable && /未使用匿名请求/.test(error.message));
});

test('412 冷却后续学，进程重启保留等待时间和队列', async t => {
  const f = fixture(t);const c = f.make();
  c.page = async () => { throw new Error('HTTP 412'); };
  await c.tick();
  assert.equal(f.store.getProgress(c.key).run.status, 'retry-wait');
  assert.equal(f.store.claimDeliveries().length, 0);
  await f.make().tick();assert.equal(f.watched.length, 0);
  f.advance(30 * 60_000);await f.make().tick();
  assert.equal(f.watched.length, 1);
  assert.equal(f.store.getProgress(c.key).run.error, undefined);
});

test('持续风控最多补试两次后报告，临时补学上限不改变每日配置', async t => {
  const f=fixture(t);const c=f.make();let calls=0;
  c.page=async()=>{calls++;throw new Error('HTTP 412');};
  await c.tick();f.advance(30*60_000);await c.tick();f.advance(120*60_000);await c.tick();
  await c.tick();assert.equal(calls,3);
  assert.equal(f.store.getProgress(c.key).run.status,'done');
  assert.match(f.store.claimDeliveries()[0].payload.reportText,/HTTP 412/);
  f.nextDay();const next=f.make();next.dailyVideos=10;
  f.store.saveProgress(c.key,{queue:[],seen:[],nextPage:1,learned:0,failed:0,total:0,
    run:{day:'2026-11-06',status:'running',items:[],seconds:0,videoLimit:1}});
  await next.tick();assert.equal(f.watched.length,1);assert.equal(next.dailyVideos,10);
});

function fixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'curriculum-'));
  let now = Date.parse('2026-11-05T04:00:00+08:00');
  const store = new VideoLearningStore({ databaseFilePath: path.join(directory, 'db.sqlite'), now: () => now });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const watched = [];
  const coordinator = { store, now: () => now, limits: { dailyTasks: 20, dailyMaterialSeconds: 1800, taskMaterialSeconds: 300 },
    async processTask(task) {
      watched.push(task.metadata.preferredBvid);
      store.updateTask(task.taskKey, { status: 'completed', result: { materialSeconds: 30,
        entry: { term: task.topic, meaning: '使用条件与接法', verified: true } } });
    } };
  const make = () => {
    const curriculum = new VideoCurriculum(coordinator, { mid: '123', recipients: ['456'], dailyVideos: 1 });
    curriculum.page = async () => ({ total: 2, videos: [{ bvid: 'BV1aa411c7xx', title: '第一个梗' }, { bvid: 'BV1bb411c7yy', title: '第二个梗' }] });
    return curriculum;
  };
  return { store, watched, coordinator, make, nextDay: () => { now += 86400000; }, advance: ms => { now += ms; } };
}

test('逐个学习，重启同日不重复，次日从队列续学，报告附进度', async t => {
  const f = fixture(t);
  await f.make().tick();
  assert.deepEqual(f.watched, ['BV1aa411c7xx']);
  const [delivery] = f.store.claimDeliveries();
  assert.match(delivery.payload.text, /第一个梗/);
  assert.equal(delivery.payload.reportImage, true);
  assert.equal(delivery.payload.text, '第一个梗\nhttps://www.bilibili.com/video/BV1aa411c7xx');
  assert.equal(delivery.payload.reportItems[0].bvid, 'BV1aa411c7xx');
  assert.match(delivery.payload.reportText, /下次继续：第二个梗/);
  f.store.completeDelivery(delivery.deliveryId, { sent: true });
  await f.make().tick();
  assert.equal(f.watched.length, 1);
  assert.equal(f.store.claimDeliveries().length, 0);
  f.nextDay();
  await f.make().tick();
  assert.deepEqual(f.watched, ['BV1aa411c7xx', 'BV1bb411c7yy']);
  assert.equal(f.store.getProgress('bilibili-space:123').learned, 2);
});

test('分页失败也给报告，保留游标；投递失败有界重试', async t => {
  const f = fixture(t);
  const curriculum = f.make();
  curriculum.page = async () => { throw new Error('B站风控'); };
  await curriculum.tick();
  assert.equal(f.store.getProgress(curriculum.key).nextPage, 1);
  let [delivery] = f.store.claimDeliveries();
  assert.match(delivery.payload.reportText, /B站风控/);
  f.store.completeDelivery(delivery.deliveryId, { sent: false });
  f.advance(61000);
  await curriculum.tick();
  const [retry] = f.store.claimDeliveries();
  assert.equal(retry.deliveryId, delivery.deliveryId);
  assert.equal(f.store.countTasksSince(0), 0, '报告不占学习任务配额');
});

test('进程在视频完成后中断，恢复时只记进度，不重新观看', async t => {
  const f = fixture(t);
  const { task } = f.store.createOrJoinTask({ topic: '第一个梗', metadata: { preferredBvid: 'BV1aa411c7xx' } });
  f.store.updateTask(task.taskKey, { status: 'completed', result: { materialSeconds: 30, entry: { term: '第一个梗', verified: true } } });
  f.store.saveProgress('bilibili-space:123', { queue: [{ bvid: 'BV1aa411c7xx', title: '第一个梗', taskKey: task.taskKey }], seen: [], nextPage: 1, learned: 0, failed: 0, total: 1,
    run: { day: '2026-11-05', status: 'running', items: [], seconds: 0 } });
  await f.make().tick();
  assert.equal(f.watched.length, 0);
  assert.equal(f.store.getProgress('bilibili-space:123').learned, 1);
});

test('预算不足不消费队列，新视频插入页面不重复学已处理BV', async t => {
  const f = fixture(t);
  f.coordinator.limits.dailyMaterialSeconds = 10;
  await f.make().tick();
  assert.equal(f.watched.length, 0);
  assert.equal(f.store.getProgress('bilibili-space:123').queue.length, 2);
  f.coordinator.limits.dailyMaterialSeconds = 1800;
  f.nextDay(); await f.make().tick();
  f.nextDay(); await f.make().tick();
  f.nextDay(); await f.make().tick();
  assert.equal(f.watched.length, 2);
});

test('昨日学习报告按窗口找记录，不被今天凌晨记录覆盖', t => {
  const f = fixture(t);
  f.store.saveCatchupRun('2026-11-04', { day: '2026-11-04', startedAt: 100 });
  f.store.saveCatchupRun('2026-11-05', { day: '2026-11-05', startedAt: 200 });
  assert.equal(f.store.latestCatchupRun(50, 150).day, '2026-11-04');
  assert.equal(f.store.latestCatchupRun(150, 250).day, '2026-11-05');
});

test('中置信候选单独计数，日报说明可接梗但事实待核实', async t => {
  const f = fixture(t);
  f.coordinator.processTask = async task => f.store.updateTask(task.taskKey, {
    status: 'completed', result: { materialSeconds: 30,
      entry: { term: '候选梗', meaning: '梗义候选', confidence: 'medium', verified: false } },
  });
  await f.make().tick();
  const state = f.store.getProgress('bilibili-space:123');
  assert.equal(state.candidate, 1);
  assert.equal(state.failed, 0);
  assert.equal(state.learned, 0);
  const [delivery] = f.store.claimDeliveries();
  assert.equal(delivery.payload.reportItems[0].status, 'candidate');
  assert.match(delivery.payload.reportText, /候选可接梗/);
  assert.match(delivery.payload.reportText, /事实待核实/);
});

test('观看服务繁忙延期不记为失败也不消费每日队列', async t => {
  const f = fixture(t);
  f.coordinator.processTask = async task => f.store.updateTask(task.taskKey, {
    status: 'queued', error: '观看服务忙', metadata: { ...task.metadata, watchRetryAt: f.coordinator.now() + 60000 },
  });
  await f.make().tick();
  const state = f.store.getProgress('bilibili-space:123');
  assert.equal(state.run.items.length, 0);assert.equal(state.queue.length, 2);
  assert.equal(f.store.nextQueuedTask(), null);
  f.advance(60001);assert.ok(f.store.nextQueuedTask());
});

test('梗百科独立学习不被后台/视频/全天/月度金额预算阻断，费用仍逐次入账，贴吧仍受限', async t => {
  const f=fixture(t), directory=mkdtempSync(path.join(tmpdir(),'curriculum-cost-'));
  const tracker=new QqUsageTracker({databaseFilePath:path.join(directory,'usage.sqlite'),now:f.coordinator.now,
    costControl:{monthlyTargetCny:100}});
  t.after(()=>{tracker.close();rmSync(directory,{recursive:true,force:true});});
  tracker.runWithContext({costClass:'tieba'},()=>{
    const id=tracker.startLlmCall({source:'tieba-style-extract',model:'deepseek-flash'});
    tracker.finishLlmCall(id,{usage:{prompt_tokens:91_000_000}});
  });
  assert.equal(tracker.costControl.check('video').allowed,false);
  assert.equal(tracker.costControl.check('tieba').allowed,false);
  f.coordinator.costControl=tracker.costControl;
  f.coordinator.processTask=task=>VideoLearningCoordinator.prototype.processTask.call(f.coordinator,task);
  f.coordinator.processTaskCore=async task=>{
    assert.equal(tracker.currentContext().costClass,'curriculum');
    const id=tracker.startLlmCall({source:'video-learning-merge',model:'deepseek-flash'});
    tracker.finishLlmCall(id,{usage:{prompt_tokens:1000}});
    f.store.updateTask(task.taskKey,{status:'completed',result:{materialSeconds:30,entry:{term:'学会的梗',verified:true}}});
  };
  await f.make().tick();
  assert.equal(f.store.getProgress('bilibili-space:123').run.status,'done');
  assert.equal(f.store.getProgress('bilibili-space:123').learned,1);
  const usage=tracker.getReport();assert.equal(usage.totals.llmCalls,2);
  assert.ok(usage.costBreakdown.items.find(i=>i.id==='video').modelCostCny>0);
  assert.ok(tracker.costControl.status().byClass.curriculum>0);
  assert.equal(tracker.costControl.check('tieba').allowed,false);
  const [delivery]=f.store.claimDeliveries();assert.ok(delivery);assert.match(delivery.payload.reportText,/梗百科独立续学/);
});

test('已排到明天的旧梗百科任务原位解冻，保留 taskKey，恢复后只发一次完整结果', async t=>{
  const f=fixture(t),c=f.make();
  const {task}=f.store.createOrJoinTask({topicKey:'curriculum:123:bv1aa411c7xx',topic:'待学',metadata:{background:true,directLink:true,
    watchRetryAt:f.coordinator.now()+86400000,budgetWait:{reason:'background-budget',retryAt:f.coordinator.now()+86400000}}});
  f.store.saveProgress(c.key,{queue:[{bvid:'BV1aa411c7xx',title:'待学',taskKey:task.taskKey}],seen:[],nextPage:8,learned:0,failed:0,total:99,
    headCheckedAt:f.coordinator.now(),run:{day:'2026-11-05',startedAt:f.coordinator.now()-3600000,status:'running',items:[],seconds:0}});
  c.page=async()=>{throw Error('已检查过主页，不重复联网');};
  const original=f.coordinator.processTask;
  f.coordinator.processTask=async incoming=>{
    assert.equal(incoming.taskKey,task.taskKey);assert.equal(incoming.metadata.budgetWait,null);
    assert.equal(incoming.metadata.watchRetryAt,0);assert.equal(incoming.metadata.curriculum,true);
    await original(incoming);
  };
  await c.tick();await c.tick();
  const state=f.store.getProgress(c.key);assert.equal(state.run.status,'done');assert.equal(state.learned,1);assert.equal(state.failed,0);
  assert.equal(f.watched.length,1);assert.equal(f.store.claimDeliveries().length,1);assert.equal(state.nextPage,8);
});

test('独立梗百科预算不清除观看服务繁忙冷却，同日不重复扫描，次日仍查新增', async t=>{
  const f=fixture(t),c=f.make();let scans=0,attempts=0;const page=c.page;
  c.page=async pn=>{scans++;return page(pn);};
  f.coordinator.processTask=task=>VideoLearningCoordinator.prototype.processTask.call(f.coordinator,task);
  f.coordinator.processTaskCore=async task=>{attempts++;f.store.updateTask(task.taskKey,{status:'queued',metadata:{...task.metadata,watchRetryAt:f.coordinator.now()+60000}});};
  await c.tick();await c.tick();await c.tick();
  assert.equal(attempts,1);assert.equal(scans,1);assert.equal(f.store.getProgress(c.key).run.items.length,0);
  f.advance(60001);await c.tick();assert.equal(attempts,2);assert.equal(scans,1);
  f.nextDay();await c.tick();assert.equal(scans,2);
});


const video = n => ({ bvid: `BV${String(n).padStart(10, '0')}`, title: `梗${n}` });

test('连续两次启动播放失败后跨进程冷却，每次仅探测一条，恢复后继续原队列并只发一份报告', async t => {
  const f = fixture(t);
  const playlist = [1, 2, 3, 4, 5].map(video);
  const attempts = [];
  let scans = 0;
  const start = () => {
    const coordinator = new VideoLearningCoordinator({
      store: f.store, now: f.coordinator.now, logger: {},
      curriculum: { mid: '123', recipients: ['456'], dailyVideos: 5 },
      browserWatch: async url => {
        attempts.push(url.split('/').at(-1));
        throw Object.assign(new Error('启动播放超时'), { code: 'WATCH_STARTUP_FAILED' });
      },
    });
    coordinator.curriculum.page = async () => { scans++; return { total: 5, videos: playlist }; };
    return coordinator.curriculum;
  };
  const c = start();
  let automatic = 0;
  c.coordinator.catchupDue = () => 'today';
  c.coordinator.runCatchup = async () => { automatic++; };
  await c.coordinator.tick();
  assert.equal(automatic, 0);
  assert.equal(start().startupCoolingDown(), true);
  let progress = f.store.getProgress(c.key);
  assert.equal(progress.run.status, 'retry-wait');
  assert.equal(progress.run.retryAt, f.coordinator.now() + 300_000);
  assert.equal(progress.run.items.length, 2);
  assert.deepEqual(progress.queue, playlist.slice(2));
  assert.equal(f.store.countTasksSince(0), 2);
  assert.equal(f.store.claimDeliveries().length, 0);
  f.advance(299_999);
  await start().tick();
  assert.equal(attempts.length, 2);
  f.advance(1);
  await start().tick();
  assert.deepEqual(attempts, playlist.slice(0, 3).map(v => v.bvid));
  progress = f.store.getProgress(c.key);
  assert.equal(progress.run.retryAt, f.coordinator.now() + 300_000);
  assert.equal(progress.run.retries, undefined);
  assert.equal(f.store.claimDeliveries().length, 0);
  f.advance(300_000);
  const restarted = start();
  restarted.coordinator.processTask = f.coordinator.processTask;
  await restarted.tick();
  await restarted.tick();
  progress = f.store.getProgress(c.key);
  assert.equal(scans, 1);
  assert.deepEqual(f.watched, playlist.slice(3).map(v => v.bvid));
  assert.equal(progress.run.status, 'done');
  assert.equal(progress.run.startupFailures, 0);
  assert.equal(progress.failed, 3);
  assert.equal(progress.learned, 2);
  assert.equal(f.store.claimDeliveries().length, 1);
});

test('无关失败不会触发启动冷却，处理到每日上限后立即完成', async t => {
  const f = fixture(t);
  const c = f.make();
  c.dailyVideos = 5;
  c.page = async () => ({ total: 6, videos: [1, 2, 3, 4, 5, 6].map(video) });
  let count = 0;
  f.coordinator.processTask = async task => {
    count++;
    f.store.updateTask(task.taskKey, { status: 'failed', error: '启动播放超时',
      result: [1, 4, 5].includes(count) ? { watchErrorCode: 'WATCH_STARTUP_FAILED' } : {} });
  };
  await c.tick();
  const state = f.store.getProgress(c.key);
  assert.equal(state.run.status, 'done');
  assert.equal(state.run.items.length, 5);
  assert.deepEqual(state.queue, [video(6)]);
});

test('后台负载升高时在两个视频之间让行，恢复后继续，保留已占用的每日额度', async t => {
  const f = fixture(t);
  const c = f.make();
  c.dailyVideos = 2;
  f.coordinator.backgroundBusy = () => f.watched.length > 0;
  await c.tick();
  assert.equal(f.store.countTasksSince(0), 1);
  assert.equal(f.store.getProgress(c.key).queue.length, 1);
  assert.equal(f.store.getProgress(c.key).run.status, 'running');
  f.coordinator.backgroundBusy = () => false;
  await c.tick();
  assert.equal(f.watched.length, 2);
  assert.equal(f.store.getProgress(c.key).run.seconds, 60);
});

function legacyProgress(f, { queue = [video(2), video(3)], seen = [video(1)], nextPage = 9 } = {}) {
  f.store.saveProgress('bilibili-space:123', {
    queue, seen: seen.map(v => v.bvid), nextPage, learned: seen.length, failed: 0, total: 300,
  });
}

test('每天先学新增，再原位续学；新增翻页不覆盖历史游标', async t => {
  const f = fixture(t);
  legacyProgress(f);
  const c = f.make();c.dailyVideos = 3;
  let requests = 0;
  c.page = async pn => {
    requests++;assert.equal(pn, 1);
    return { total: 302, videos: [video(101), video(102), video(1), video(2)] };
  };
  await c.tick();
  assert.deepEqual(f.watched, [video(101).bvid, video(102).bvid, video(2).bvid]);
  let state = f.store.getProgress(c.key);
  assert.equal(state.nextPage, 9);
  assert.deepEqual(state.queue.map(v => v.bvid), [video(3).bvid]);
  assert.equal(state.run.newVideos, 2);
  await c.tick();assert.equal(requests, 1, '当天完成后不会重复扫描或学习');
  f.nextDay();const restarted = f.make();restarted.page = c.page;
  await restarted.tick();
  assert.equal(f.watched.at(-1), video(3).bvid);
  state = f.store.getProgress(c.key);
  assert.equal(new Set(state.seen).size, state.seen.length);
});

test('超过三页新增分批扫描，重启接续检查后才学习，历史队列不丢失', async t => {
  const f = fixture(t);legacyProgress(f);
  const additions = Array.from({ length: 100 }, (_, n) => video(n + 100));
  const pages = [...additions, video(1)];const calls = [];
  const page = async pn => { calls.push(pn);return { total: 400, videos: pages.slice((pn - 1) * 30, pn * 30) }; };
  const c = f.make();c.page = page;
  await c.tick();assert.equal(f.watched.length, 0);
  let state = f.store.getProgress(c.key);
  assert.equal(state.headScan.nextPage, 4);assert.equal(state.headScan.videos.length, 90);
  assert.deepEqual(state.queue.map(v => v.bvid), [video(2).bvid, video(3).bvid]);
  const restarted = f.make();restarted.page = page;
  await restarted.tick();
  assert.deepEqual(calls, [1, 2, 3, 4]);
  assert.deepEqual(f.watched, [video(100).bvid]);
  state = f.store.getProgress(c.key);
  assert.equal(state.headScan, undefined);assert.equal(state.nextPage, 9);
  assert.deepEqual(state.queue.map(v => v.bvid), [...additions.slice(1), video(2), video(3)].map(v => v.bvid));
});

test('新增检查失败保留扫描断点和旧任务，冷却后不漏学也不重复入队', async t => {
  const f = fixture(t);legacyProgress(f);
  const additions = Array.from({ length: 30 }, (_, n) => video(n + 100));
  const c = f.make();
  c.page = async pn => { if (pn === 1) return { total: 330, videos: additions };throw new Error('HTTP 412'); };
  await c.tick();
  let state = f.store.getProgress(c.key);
  assert.equal(state.run.status, 'retry-wait');assert.equal(state.headScan.nextPage, 2);
  assert.equal(f.watched.length, 0);
  f.advance(30 * 60_000);
  const restarted = f.make();restarted.page = async pn => {
    assert.equal(pn, 2);
    return { total: 330, videos: [video(129), video(1)] };
  };
  await restarted.tick();
  state = f.store.getProgress(c.key);
  assert.equal(state.queue.length, 31);
  assert.deepEqual(f.watched, [video(100).bvid]);
  assert.equal(state.run.newVideos, 30);
});

test('新增也遵守每日预算，用完后优先队列跨天保留', async t => {
  const f = fixture(t);legacyProgress(f);f.coordinator.limits.dailyMaterialSeconds = 10;
  const c = f.make();c.page = async () => ({ total: 301, videos: [video(100), video(1)] });
  await c.tick();
  assert.equal(f.watched.length, 0);
  assert.deepEqual(f.store.getProgress(c.key).queue.map(v => v.bvid), [video(100), video(2), video(3)].map(v => v.bvid));
  f.nextDay();f.coordinator.limits.dailyMaterialSeconds = 1800;
  const restarted = f.make();restarted.page = c.page;await restarted.tick();
  assert.deepEqual(f.watched, [video(100).bvid]);
});

test('调度器恢复旧课程任务时也先检查新增，用户点播仍优先', async t => {
  const f = fixture(t);
  const { task: old } = f.store.createOrJoinTask({ topicKey: `curriculum:123:${video(2).bvid}`, topic: '旧进度',
    metadata: { background: true, preferredBvid: video(2).bvid } });
  f.store.createOrJoinTask({ topic: '用户点播', metadata: { preferredBvid: video(999).bvid } });
  legacyProgress(f, { queue: [{ ...video(2), taskKey: old.taskKey }, video(3)] });
  const c = f.make();c.dailyVideos = 2;
  c.page = async () => ({ total: 301, videos: [video(100), video(1)] });
  Object.assign(f.coordinator, { curriculum: c, curriculumRetry: { tick: async () => {} }, catchupDue: () => false,
    tickBackground: VideoLearningCoordinator.prototype.tickBackground });
  await VideoLearningCoordinator.prototype.tick.call(f.coordinator);
  assert.deepEqual(f.watched, [video(999).bvid, video(100).bvid, video(2).bvid]);
  assert.equal(f.store.getTask(old.taskKey).status, 'completed');
  assert.equal(f.store.getProgress(c.key).nextPage, 9);
});

test('主页清空不丢旧进度；异常空页不允许抢先消费历史队列', async t => {
  const f = fixture(t);legacyProgress(f);
  const c = f.make();c.page = async () => ({ total: 300, videos: [] });
  await c.tick();
  assert.equal(f.watched.length, 0);
  assert.equal(f.store.getProgress(c.key).run.status, 'retry-wait');
  f.advance(30 * 60_000);c.page = async () => ({ total: 0, videos: [] });
  await c.tick();
  assert.deepEqual(f.watched, [video(2).bvid]);
  assert.equal(f.store.getProgress(c.key).nextPage, 9);
});

test('每日视频之间让出执行权给日常问梗，保留尚未播放的每日队列', async t => {
  const f = fixture(t); const c = f.make();c.dailyVideos = 2;
  const process = f.coordinator.processTask;
  f.coordinator.processTask = async task => {
    await process(task);
    f.store.createOrJoinTask({ topic: '日常新梗', question: '这个梗是什么', metadata: { research: true } });
  };
  await c.tick();
  assert.equal(f.watched.length, 1);
  const progress = f.store.getProgress(c.key);
  assert.equal(progress.run.status, 'running');assert.equal(progress.queue[0].bvid, 'BV1bb411c7yy');
  assert.equal(f.store.nextQueuedTask().topic, '日常新梗');
});
