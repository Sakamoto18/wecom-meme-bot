import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { QqUsageTracker } from '../src/qq-usage-tracker.js';

function fixture(overrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cost-control-'));
  let now = Date.parse('2026-12-08T20:00:00+08:00');
  const options = { databaseFilePath: path.join(dir, 'usage.sqlite'), now: () => now,
    costControl: { monthlyTargetCny: 100 }, ...overrides };
  let tracker = new QqUsageTracker(options);
  return { get tracker() { return tracker; }, setTime(value) { now = Date.parse(value); },
    record(source, input, context = {}) { tracker.runWithContext(context, () => {
      const id = tracker.startLlmCall({ source, model: 'deepseek-flash' });
      tracker.finishLlmCall(id, { usage: { prompt_tokens: input, completion_tokens: 0 } });
    }); },
    reopen() { tracker.close(); tracker = new QqUsageTracker(options); },
    close() { tracker.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('关闭 Exa 豁免后预算包含真实搜索，缓存不重复收费，跨重启保留并按北京时间换日', async () => {
  const f = fixture({ exaUnlimited: false });
  try {
    f.record('tieba-style-extract', 300_000);
    await f.tracker.costControl.run('on-demand', async () => {
      const id = f.tracker.startSearchCall({ source:'meme-research-search',provider:'exa',searchType:'auto',requestedResults:5 });
      f.tracker.finishSearchCall(id, { costDollars:0.02, resultCount:5 });
      f.tracker.recordSearchCacheHit({source:'meme-research-search',resultCount:5});
    });
    assert.ok(Math.abs(f.tracker.costControl.status().monthCny - 0.444) < 1e-8);
    assert.equal(f.tracker.costControl.status().backgroundCny, 0.3);
    f.reopen();
    assert.equal(f.tracker.costControl.check('tieba').allowed, true);
    f.record('tieba-style-review', 10_000);
    assert.equal(f.tracker.costControl.check('tieba').reason, 'lane-budget');
    f.setTime('2026-12-09T00:00:01+08:00');
    assert.equal(f.tracker.costControl.status().todayCny, 0);
    assert.equal(f.tracker.costControl.check('tieba').allowed, true);
    assert.ok(f.tracker.costControl.status().monthCny > 0.45);
  } finally { f.close(); }
});

test('Exa charges remain in reports and do not pause optional work or learning', async () => {
  const f = fixture();
  try {
    await f.tracker.costControl.run('on-demand', async () => {
      const id = f.tracker.startSearchCall({ source: 'meme-research-search', provider: 'exa',
        searchType: 'auto', requestedResults: 5 });
      f.tracker.finishSearchCall(id, { costDollars: 20, resultCount: 5 });
    });
    assert.equal(f.tracker.costControl.status().monthCny, 0);
    assert.equal(f.tracker.costControl.check('tieba').allowed, true);
    f.reopen();
    const report = f.tracker.getReport();
    assert.equal(report.exaUnlimited, true);
    assert.equal(report.costBudget.monthCny, 0);
    assert.equal(report.pricing.search.searchEstimatedCostCny, 144);
    assert.equal(report.pricing.combined.estimatedCostCny, 144);
    assert.equal(f.tracker.costControl.check('research').allowed, true);
  } finally { f.close(); }
});

test('高价时段延后自动学习，正常提问即使超过月目标也能完整回答', async () => {
  const f = fixture();
  try {
    f.setTime('2026-12-08T14:00:00+08:00');
    const postponed = f.tracker.costControl.check('video');
    assert.equal(postponed.reason, 'off-peak-scheduled');
    assert.equal(postponed.retryAt, Date.parse('2026-12-08T18:00:00+08:00'));
    f.record('conversation-reply', 51_000_000, {groupId:'group'});
    assert.equal(f.tracker.costControl.check('video').reason, 'monthly-reserve');
    assert.equal(f.tracker.costControl.check('proactive').allowed, false);
    let finished = false;
    await f.tracker.costControl.run('on-demand', async () => { f.record('knowledge-review',1000); finished=true; });
    assert.equal(finished,true);
    f.setTime('2027-01-01T00:00:01+08:00');
    assert.equal(f.tracker.costControl.status().monthCny,0);
    assert.equal(f.tracker.costControl.check('video').allowed,true);
  } finally { f.close(); }
});

test('并发后台任务预留额度，完成或异常后释放，不打断已准入的任务', async () => {
  const f = fixture();
  try {
    f.record('tieba-style-extract',260_000);
    let release;
    const gate = new Promise(resolve => {release=resolve;});
    const first = f.tracker.costControl.run('tieba', () => gate);
    const second = await f.tracker.costControl.run('tieba', () => assert.fail('并发超额任务不得启动'));
    assert.equal(second.ran,false);
    release('done');
    assert.equal((await first).value,'done');
    await assert.rejects(f.tracker.costControl.run('tieba', () => {throw Error('interrupted');}));
    assert.equal(f.tracker.costControl.check('tieba').allowed,true);
  } finally { f.close(); }
});

test('日报月目标包含评测，群聊消费超出日节奏时只暂停可延后任务', () => {
  const f=fixture();
  try {
    f.record('evaluation/knowledge-answer', 100_000);
    f.record('conversation-reply',3_200_000,{groupId:'g'});
    const report=f.tracker.getReport({startAt:Date.parse('2026-12-08T00:00:00+08:00')});
    assert.equal(report.costBudget.monthlyTargetCny,100);
    assert.equal(report.costBudget.optionalPaused,true);
    assert.ok(Math.abs(report.costBudget.monthCny-3.3)<1e-8);
    assert.equal(f.tracker.costControl.check('tieba').reason,'daily-target');
    assert.equal(f.tracker.costControl.check('on-demand').allowed,true);
  } finally {f.close();}
});
