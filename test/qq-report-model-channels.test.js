import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QqUsageTracker } from '../src/qq-usage-tracker.js';

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'report-channels-'));
  const now = Date.UTC(2026, 11, 8, 8);
  const tracker = new QqUsageTracker({ databaseFilePath: path.join(dir, 'usage.sqlite'),
    now: () => now, adaptiveLimitsEnabled: false });
  const record = (model, groupId = 'g', source = 'conversation-reply', succeeded = true, usage = {
    prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 800,
  }) => tracker.runWithContext({ groupId, source }, () => {
    const id = tracker.startLlmCall({ model, source });
    tracker.finishLlmCall(id, { succeeded, usage });
    return id;
  });
  return { tracker, record, now, close() { tracker.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const channel = (report, id) => report.modelChannels.find(c => c.id === id);
const sum = (rows, field) => rows.reduce((n, row) => n + row[field], 0);

test('历史模型 ID 拆分官方、Go、CLI；失败回退逐次计数，群聊和后台用途对平且不重复计费', () => {
  const f = fixture();
  try {
    f.record('commandcode-http/deepseek-v4.1-flash', 'g', 'conversation-reply', false, {});
    f.record('deepseek-flash'); // Official fallback to the same request/source.
    f.record('commandcode-http/deepseek-v4.1-flash');
    f.record('commandcode-http/deepseek-v4.1-flash', '', 'tieba-style-extract');
    f.record('deepseek-flash', '', 'tieba-style-extract');
    f.record('commandcode-cli/deepseek-v4.1-flash', '', 'evaluation/test');
    f.record('unknown-model', 'g');
    f.tracker.recordJevUsage({ source: 'jev-style', model: 'qwen3.7-plus',
      usage: { input_tokens: 1000, output_tokens: 100 }, succeeded: true });
    const report = f.tracker.getReport({ allGroups: true });
    const official = channel(report, 'official-api'), go = channel(report, 'commandcode-go');
    assert.deepEqual([official.calls, go.calls, go.succeededCalls, go.failedCalls, go.usageMissingCalls], [2, 3, 2, 1, 1]);
    assert.equal(go.totalTokens, 2200);
    assert.equal(go.cachedInputTokens, 1600);
    assert.equal(go.estimatedCostCny, null);
    assert.equal(go.allowanceCostUsd, null);
    assert.equal(go.billingStatus, 'unavailable');
    assert.equal(channel(report, 'commandcode-cli').estimatedCostCny, null);
    assert.equal(channel(report, 'other-api').billingStatus, 'partial');
    assert.equal(official.estimatedCostCny, report.pricing.estimatedCostCny);
    assert.ok(Math.abs(sum(report.modelChannels, 'estimatedCostCny') - report.pricing.combined.estimatedCostCny) < 1e-8);
    assert.equal(sum(report.modelChannels, 'calls'), report.totals.llmCalls + report.pricing.jev.jevCalls);
    assert.equal(sum(report.modelChannels, 'totalTokens'), report.totals.totalTokens + report.pricing.jev.jevTotalTokens);
    for (const c of report.modelChannels) {
      assert.equal(sum([...report.groups, report.privateUsage].flatMap(r => r.modelChannels).filter(x => x.id === c.id), 'calls'), c.calls);
      assert.equal(sum(report.sources.flatMap(r => r.modelChannels).filter(x => x.id === c.id), 'totalTokens'), c.totalTokens);
      assert.equal(report.costBreakdown.items.reduce((n, r) => n + (r.modelChannelCalls[c.id] || 0), 0), c.calls);
    }
    assert.deepEqual(report.costBreakdown.items.find(r => r.id === 'tieba').modelChannelCalls, { 'official-api': 1, 'commandcode-go': 1 });
    assert.equal(channel(report.groups[0], 'commandcode-go').calls, 2);
    assert.equal(channel(report.privateUsage, 'commandcode-go').calls, 1);
  } finally { f.close(); }
});

test('渠道统计保持时间边界与额度拦截口径；空报表与仅 Go 调用不伪装成官方计价', () => {
  const f = fixture();
  try {
    const empty = f.tracker.getReport();
    assert.deepEqual(empty.modelChannels.map(c => [c.id, c.calls, c.billingStatus]), [
      ['official-api', 0, 'no-calls'], ['commandcode-go', 0, 'no-calls'],
    ]);
    f.record('commandcode-http/deepseek-v4.1-flash');
    const prior = f.record('deepseek-flash');
    f.tracker.ensureOpen().prepare('UPDATE qq_usage_events SET created_at = ? WHERE id = ?').run(f.now - 1, prior);
    const blocked = f.record('deepseek-flash');
    f.tracker.ensureOpen().prepare('UPDATE qq_usage_events SET allowed = 0 WHERE id = ?').run(blocked);
    const report = f.tracker.getReport({ startAt: f.now, endAt: f.now + 1 });
    assert.equal(channel(report, 'official-api').calls, 0);
    assert.equal(channel(report, 'commandcode-go').calls, 1);
    assert.equal(report.pricing.estimatedCostCny, 0);
    assert.equal(channel(report, 'commandcode-go').estimatedCostCny, null);
    assert.equal(sum(f.tracker.getReport({ startAt: f.now - 1, endAt: f.now }).modelChannels, 'calls'), 1);
  } finally { f.close(); }
});

test('官方未知单价与失败未返回 Token 不显示为免费调用', () => {
  const f = fixture();
  try {
    f.record('deepseek-flash', 'g', 'conversation-reply', false, {});
    assert.equal(channel(f.tracker.getReport(), 'official-api').estimatedCostCny, null);
    f.record('deepseek-future-model');
    f.record('deepseek-flash');
    const official = channel(f.tracker.getReport(), 'official-api');
    assert.equal(official.billingStatus, 'partial');
    assert.equal(official.unpricedCalls, 1);
    assert.equal(official.usageMissingCalls, 1);
    assert.ok(official.estimatedCostCny > 0);
  } finally { f.close(); }
});
