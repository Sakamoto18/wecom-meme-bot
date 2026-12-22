import { seedHistoricalUsage } from './helpers/historical-usage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LongtuWebSearch } from '../src/web-search.js';
import { OpenAICompatibleChatClient } from '../src/chat-client.js';
import {
  QqUsageLimitError,
  QqUsageTracker,
} from '../src/qq-usage-tracker.js';

function createTracker(options = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'qq-usage-'));
  const tracker = new QqUsageTracker({
    databaseFilePath: path.join(directory, 'usage.sqlite'),
    now: () => Date.UTC(2026, 7, 25, 4),
    adaptiveLimitsEnabled: false,
    ...options,
  });
  return {
    tracker,
    close() {
      tracker.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('records elapsed time separately for successful and failed LLM attempts', async () => {
  let now = Date.UTC(2026, 11, 18, 10);
  const f = createTracker({ now: () => now });
  try {
    const client = f.tracker.wrapChatClient({ model: 'test', isConfigured: true,
      async complete(_h, _input, options) {
        now += 1250;
        options.onUsage({ usage: { total_tokens: 20 } });
        await options.onBeforeUpstreamRequest();
        now += 4500;
        throw Error('timeout');
      } });
    await assert.rejects(client.complete([], 'fixture', { usageSource: 'latency-test' }), /timeout/);
    assert.deepEqual(f.tracker.ensureOpen().prepare(
      'SELECT succeeded, latency_ms FROM qq_usage_events ORDER BY id').all()
      .map(r => ({ ...r })), [{ succeeded: 1, latency_ms: 1250 }, { succeeded: 0, latency_ms: 4500 }]);
  } finally { f.close(); }
});

for (const budget of ['calls', 'tokens']) {
  test(`Go 使用平台窗口，官方${budget}保护独立计数且不阻断 Go`, async () => {
    const f = createTracker(budget === 'calls'
      ? { maxGroupLlmCallsPerHour: 1 } : { maxGroupLlmTokensPerDay: 100 });
    const complete = model => f.tracker.wrapChatClient({ model, isConfigured: true,
      async complete(_history, _input, options) {
        options.onUsage({ usage: { prompt_tokens: 200, completion_tokens: 10 } });
        return 'ok';
      },
    }).complete([], 'fixture', { usageSource: 'conversation-reply' });
    try {
      await f.tracker.runWithContext({ groupId: 'g' }, async () => {
        for (let i = 0; i < 3; i++) assert.equal(await complete('commandcode-http/deepseek-v4.1-flash'), 'ok');
        assert.equal(await complete('deepseek-flash'), 'ok');
        await assert.rejects(complete('deepseek-flash'), QqUsageLimitError);
        assert.equal(await complete('commandcode-http/deepseek-v4.1-flash'), 'ok');
      });
      const report = f.tracker.getReport();
      assert.equal(report.totals.llmCalls, 5);
      assert.equal(report.totals.totalTokens, 1050);
      assert.equal(report.modelChannels.find(c => c.id === 'commandcode-go').calls, 4);
    } finally { f.close(); }
  });
}

test('工具多轮、后续失败和兼容重试均逐次记账，已付费用不被最后一轮覆盖', async () => {
  for (const mode of ['tools', 'later-failure', 'unsupported-tools']) {
    const f = createTracker();
    let requests = 0;
    const observed = [];
    const client = f.tracker.wrapChatClient(new OpenAICompatibleChatClient({
      apiKey: 'test', baseUrl: 'https://example.test', model: 'deepseek-flash',
      fetchImpl: async () => {
        requests++;
        if (mode === 'unsupported-tools' && requests === 1) return Response.json({ error: { message: 'tools unsupported' } }, { status: 400 });
        if (mode === 'later-failure' && requests === 2) return Response.json({ error: { message: 'down' } }, { status: 503 });
        return Response.json({ usage: { prompt_tokens: requests * 100, completion_tokens: requests * 10,
          prompt_cache_hit_tokens: requests * 64 }, choices: [{ message: requests === 1
          ? { tool_calls: [{ id: 't', type: 'function', function: { name: 'search', arguments: '{}' } }] }
          : { content: 'answer' } }] });
      },
    }));
    try {
      const run = () => f.tracker.runWithContext({ groupId: 'g' }, () => client.complete([], 'question', {
        tools: [{ type: 'function', function: { name: 'search' } }], onToolCall: async () => 'evidence',
        onBeforeUpstreamRequest: () => observed.push('before'), onUsage: () => observed.push('usage'),
        usageSource: 'conversation-reply',
      }));
      if (mode === 'later-failure') await assert.rejects(run(), /503/);
      else assert.equal(await run(), 'answer');
      assert.equal(requests, 2);
      const report = f.tracker.getReport();
      assert.equal(report.totals.llmCalls, 2);
      assert.equal(report.totals.totalTokens, mode === 'tools' ? 330 : mode === 'later-failure' ? 110 : 220);
      assert.equal(report.totals.cachedInputTokens, mode === 'tools' ? 192 : mode === 'later-failure' ? 64 : 128);
      assert.equal(observed.filter(x => x === 'before').length, 2);
      const rows = f.tracker.ensureOpen().prepare("SELECT succeeded,total_tokens FROM qq_usage_events WHERE kind='llm' ORDER BY id").all();
      assert.deepEqual(rows.map(r => r.succeeded), mode === 'tools' ? [1, 1] : mode === 'later-failure' ? [1, 0] : [0, 1]);
    } finally { f.close(); }
  }
});

test('多轮工具的下一次 HTTP 请求发出前检查额度', async () => {
  const f = createTracker({ maxGroupLlmCallsPerHour: 1 });
  let requests = 0;
  const client = f.tracker.wrapChatClient(new OpenAICompatibleChatClient({
    apiKey: 'test', baseUrl: 'https://example.test', model: 'deepseek-flash',
    fetchImpl: async () => {
      requests++;
      return Response.json({ usage: { prompt_tokens: 100, completion_tokens: 10 }, choices: [{ message: {
        tool_calls: [{ id: 't', type: 'function', function: { name: 'search', arguments: '{}' } }],
      } }] });
    },
  }));
  try {
    await assert.rejects(f.tracker.runWithContext({ groupId: 'g' }, () => client.complete([], 'question', {
      tools: [{ type: 'function', function: { name: 'search' } }], onToolCall: async () => 'evidence',
    })), QqUsageLimitError);
    assert.equal(requests, 1);
    assert.equal(f.tracker.getReport().totals.totalTokens, 110);
  } finally { f.close(); }
});

test('按群记录真实 LLM Token、缓存命中和折算配额', async () => {
  const fixture = createTracker({ cachedTokenWeightPercent: 10 });
  const client = fixture.tracker.wrapChatClient({
    model: 'test-model',
    isConfigured: true,
    async complete(_history, _content, options) {
      options.onUsage({
        usage: {
          prompt_tokens: 1_000,
          completion_tokens: 100,
          total_tokens: 1_100,
          prompt_cache_hit_tokens: 800,
          prompt_cache_miss_tokens: 200,
        },
      });
      return 'ok';
    },
  });

  try {
    await fixture.tracker.runWithContext({
      groupId: 'group-1',
      userId: 'user-1',
      messageType: 'group',
      largeGroup: true,
    }, () => client.complete([], 'hello', { usageSource: 'conversation-reply' }));
    const report = fixture.tracker.getReport();

    assert.equal(report.groups[0].groupId, 'group-1');
    assert.equal(report.groups[0].largeGroup, true);
    assert.equal(report.groups[0].inputTokens, 1_000);
    assert.equal(report.groups[0].outputTokens, 100);
    assert.equal(report.groups[0].cachedInputTokens, 800);
    assert.equal(report.groups[0].quotaTokens, 380);
    assert.equal(report.sources[0].source, 'conversation-reply');
    assert.equal(report.sources[0].inputTokens, 1_000);
    assert.equal(report.sources[0].cachedInputTokens, 800);
    assert.equal(report.dataAvailableFrom, Date.UTC(2026, 7, 25, 4));
  } finally {
    fixture.close();
  }
});

test('日报总计包含私聊用量，但群排行只展示群聊聚合', async () => {
  const fixture = createTracker();
  const client = fixture.tracker.wrapChatClient({
    model: 'deepseek-v4-flash',
    isConfigured: true,
    async complete(_history, _content, options) {
      options.onUsage({
        usage: {
          prompt_tokens: 200,
          completion_tokens: 20,
          total_tokens: 220,
        },
      });
      return 'ok';
    },
  });

  try {
    await fixture.tracker.runWithContext({
      groupId: 'group-1',
      userId: 'group-user',
      messageType: 'group',
    }, () => client.complete([], '群聊'));
    await fixture.tracker.runWithContext({
      groupId: '',
      userId: 'private-user',
      messageType: 'private',
    }, () => client.complete([], '私聊'));

    const report = fixture.tracker.getReport();
    assert.deepEqual(report.groups.map((group) => group.groupId), ['group-1']);
    assert.equal(report.totals.llmCalls, 2);
    assert.equal(report.totals.totalTokens, 440);
    assert.equal(report.privateUsage.llmCalls, 1);
    assert.equal(report.privateUsage.totalTokens, 220);
    assert.equal(report.privateUsage.estimatedCostCny, 0.00028);
  } finally {
    fixture.close();
  }
});

test('预算排除历史订阅的零单价行，保留今日类别、跨日补记、旧账和完整日报', () => {
  const startAt = Date.parse('2026-12-08T20:00:00+08:00');
  let now = startAt;
  const f = createTracker({ now: () => now });
  try {
    const { tracker } = f;
    const go = { source: 'video-learning-watch', model: 'commandcode-http/deepseek-v4.1-flash' };
    const usage = { prompt_tokens: 100_000 };
    tracker.finishLlmCall(tracker.startLlmCall(go), { usage });
    const pending = tracker.startLlmCall({ source: 'conversation-reply', model: 'deepseek-flash' });
    seedHistoricalUsage(tracker, { model: go.model, costCny: 0.5 });
    const search = tracker.startSearchCall({ source: 'meme-research-search', provider: 'exa' });
    tracker.finishSearchCall(search, { costDollars: 0.01, resultCount: 1 });
    now = Date.parse('2026-12-09T00:00:00+08:00');
    tracker.finishLlmCall(tracker.startLlmCall(go), { usage });
    const before = tracker.getCostControlUsage();
    assert.ok(Math.abs(before.monthCny - 0.5) < 1e-8);
    assert.deepEqual(before.byClass, { video: 0 });
    tracker.finishLlmCall(pending, { usage });
    const after = tracker.getCostControlUsage();
    assert.ok(Math.abs(after.monthCny - 0.6) < 1e-8);
    assert.equal(after.todayCny, 0);
    const report = tracker.getReport({ startAt });
    assert.equal(report.totals.llmCalls, 3);
    assert.equal(report.totals.legacyCalls, 1);
    assert.equal(report.modelChannels.find(c => c.id === 'commandcode-go').calls, 3);
    assert.ok(Math.abs(report.pricing.search.searchEstimatedCostCny - 0.072) < 1e-8);
    assert.ok(Math.abs(report.costBreakdown.totalCostCny - 0.672) < 1e-8);
  } finally { f.close(); }
});

test('已停用模型的历史费用仍进入日报和预算，不影响主模型群配额', () => {
  const fixture = createTracker();
  try {
    seedHistoricalUsage(fixture.tracker, { groupId: 'history-group', inputTokens: 1_000_000,
      cachedInputTokens: 200_000, outputTokens: 50_000, costCny: 6.24, latencyMs: 321 });
    const report = fixture.tracker.getReport();
    const group = report.groups.find(item => item.groupId === 'history-group');
    assert.equal(report.totals.llmCalls, 0);
    assert.equal(report.totals.quotaTokens, 0);
    assert.equal(report.totals.legacyCalls, 1);
    assert.equal(report.totals.legacyInputTokens, 1_000_000);
    assert.equal(report.pricing.legacy.legacyEstimatedCostCny, 6.24);
    assert.equal(report.pricing.legacy.legacyCachedInputCostCny, 0.24);
    assert.equal(report.pricing.legacy.legacyUncachedInputCostCny, 4.8);
    assert.equal(report.pricing.legacy.legacyOutputCostCny, 1.2);
    assert.equal(group.legacyMaxLatencyMs, 321);
    assert.equal(group.combinedEstimatedCostCny, 6.24);
    assert.equal(fixture.tracker.getCostControlUsage().todayCny, 6.24);
    assert.equal(fixture.tracker.recordJevUsage, undefined);
    assert.equal(fixture.tracker.ensureOpen().prepare("SELECT COUNT(*) AS n FROM qq_usage_events WHERE kind='jev'").get().n, 1);
  } finally { fixture.close(); }
});

test('历史费用沿用已入账金额，当前费率变化不重算旧账', () => {
  const fixture = createTracker();
  try {
    seedHistoricalUsage(fixture.tracker, { model: 'deepseek-flash', inputTokens: 1_000_000,
      cachedInputTokens: 200_000, outputTokens: 50_000, costCny: 7.7 });
    const report = fixture.tracker.getReport();
    const old = report.pricing.legacy;
    assert.equal(old.legacyEstimatedCostCny, 7.7);
    assert.ok(Math.abs(old.legacyCachedInputCostCny + old.legacyUncachedInputCostCny + old.legacyOutputCostCny - 7.7) < 1e-8);
    assert.equal(report.pricing.combined.estimatedCostCny, 7.7);
    assert.equal(report.costBreakdown.totalCostCny, 7.7);
  } finally { fixture.close(); }
});

test('历史失败和缺失用量仍可查询并明确标记未计价', () => {
  const fixture = createTracker();
  try {
    seedHistoricalUsage(fixture.tracker, { inputTokens: 0, outputTokens: 0, costCny: 0, succeeded: false });
    const report = fixture.tracker.getReport();
    assert.equal(report.totals.legacyCalls, 1);
    assert.equal(report.totals.legacyFailedCalls, 1);
    assert.equal(report.totals.legacyUnpricedCalls, 1);
    assert.equal(report.totals.llmCalls, 0);
  } finally { fixture.close(); }
});

test('所有群按近期开口人数和消息活跃度动态获得配额', async () => {
  let now = Date.UTC(2026, 7, 25, 4);
  const fixture = createTracker({
    now: () => now,
    adaptiveLimitsEnabled: true,
    activityLookbackDays: 7,
    activityProfileCacheMs: 1,
    activityMessageThresholds: [2, 4, 6, 8],
    activityUserThresholds: [2, 3, 4, 5],
    activityLimitPercentages: [50, 60, 70, 80, 100],
    maxGroupLlmCallsPerHour: 10,
    maxLargeGroupLlmCallsPerHour: 4,
    maxGroupLlmTokensPerDay: 1_000,
    maxGroupSearchCallsPerDay: 20,
    groupLlmLimits: new Map([['fixed-group', 6]]),
  });

  try {
    fixture.tracker.recordRequest({
      groupId: 'adaptive-group', userId: 'user-1', messageType: 'group',
    });
    assert.deepEqual(
      fixture.tracker.getGroupActivityProfile('adaptive-group'),
      {
        tier: 'quiet',
        limitPercent: 50,
        messagesPerDay: 1,
        activeUsersPerDay: 1,
        lookbackDays: 7,
      },
    );
    assert.equal(fixture.tracker.groupLlmCallLimit({
      groupId: 'adaptive-group', largeGroup: false,
    }), 5);
    assert.equal(fixture.tracker.groupLlmTokenLimit({
      groupId: 'adaptive-group', largeGroup: false,
    }), 500);
    assert.equal(fixture.tracker.groupSearchLimit({
      groupId: 'adaptive-group', largeGroup: false,
    }), 10);

    now += 2;
    fixture.tracker.recordRequest({
      groupId: 'adaptive-group', userId: 'user-2', messageType: 'group',
    });
    assert.equal(
      fixture.tracker.getGroupActivityProfile('adaptive-group').tier,
      'light',
    );
    assert.equal(fixture.tracker.groupLlmCallLimit({
      groupId: 'adaptive-group', largeGroup: false,
    }), 6);
    assert.equal(fixture.tracker.groupLlmCallLimit({
      groupId: 'adaptive-group', largeGroup: true,
    }), 3);

    now += 2;
    fixture.tracker.recordRequest({
      groupId: 'fixed-group', userId: 'user-1', messageType: 'group',
    });
    assert.equal(fixture.tracker.groupLlmCallLimit({
      groupId: 'fixed-group', largeGroup: false,
    }), 3);

    const report = fixture.tracker.getReport();
    const adaptive = report.groups.find((group) => (
      group.groupId === 'adaptive-group'
    ));
    assert.equal(report.adaptiveLimitsEnabled, true);
    assert.equal(adaptive.activityTier, 'light');
    assert.equal(adaptive.activityLimitPercent, 60);
    assert.equal(adaptive.llmCallHardLimitPerHour, 10);
    assert.equal(adaptive.llmCallLimitPerHour, 6);
  } finally {
    fixture.close();
  }
});

test('大型群只给二次风格复核保留百分比预算并估算节省', async () => {
  const fixture = createTracker({
    largeGroupSecondaryReviewPercent: 20,
  });
  const client = fixture.tracker.wrapChatClient({
    model: 'deepseek-v4-flash',
    isConfigured: true,
    async complete(_history, _content, options) {
      options.onUsage({
        usage: {
          prompt_tokens: 1_000,
          completion_tokens: 100,
          total_tokens: 1_100,
          prompt_cache_hit_tokens: 800,
        },
      });
      return 'ok';
    },
  });

  try {
    const decisions = [];
    await fixture.tracker.runWithContext({
      groupId: 'large-review-group',
      userId: 'user-1',
      messageType: 'group',
      largeGroup: true,
    }, async () => {
      for (let index = 0; index < 5; index += 1) {
        await client.complete([], 'first draft', {
          usageSource: 'conversation-reply',
        });
        const allowed = fixture.tracker.shouldRunSecondaryReview({
          source: 'conversation-reply-review',
          issues: ['missing-venomous-bite'],
          model: 'deepseek-v4-flash',
        });
        decisions.push(allowed);
        if (allowed) {
          await client.complete([], 'rewrite', {
            usageSource: 'conversation-reply-review',
          });
        }
      }
      assert.equal(fixture.tracker.shouldRunSecondaryReview({
        source: 'conversation-reply-review',
        issues: ['customer-service', 'missing-venomous-bite'],
        model: 'deepseek-v4-flash',
      }), true);
    });

    assert.deepEqual(decisions, [true, false, false, false, false]);
    const report = fixture.tracker.getReport();
    const group = report.groups[0];
    assert.equal(group.primaryReplyCalls, 5);
    assert.equal(group.secondaryReviewCalls, 1);
    assert.equal(group.skippedSecondaryReviews, 4);
    assert.equal(group.estimatedSavedTokens, 4_400);
    assert.equal(group.estimatedSavedCostCny, 0.002464);
    assert.equal(report.totals.primaryReplyCalls, 5);
    assert.equal(report.totals.secondaryReviewCalls, 1);
    assert.equal(report.totals.skippedSecondaryReviews, 4);
    assert.equal(report.totals.estimatedSavedTokens, 4_400);
    assert.equal(report.totals.estimatedSavedCostCny, 0.002464);
    assert.equal(report.largeGroupSecondaryReviewPercent, 20);
  } finally {
    fixture.close();
  }
});

test('DeepSeek V4 Flash 按调用发生时间分别计算高峰与空闲费用', async () => {
  let now = Date.UTC(2026, 7, 25, 2); // 北京时间周二 10:00，高峰。
  const fixture = createTracker({ now: () => now });
  const client = fixture.tracker.wrapChatClient({
    model: 'deepseek-v4-flash',
    isConfigured: true,
    async complete(_history, _content, options) {
      options.onUsage({
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 100_000,
          prompt_cache_hit_tokens: 200_000,
        },
      });
      return 'ok';
    },
  });

  try {
    await fixture.tracker.runWithContext({ groupId: 'peak-group' }, () => (
      client.complete([], 'peak')
    ));
    now = Date.UTC(2026, 7, 25, 5); // 北京时间周二 13:00，空闲。
    await fixture.tracker.runWithContext({ groupId: 'off-peak-group' }, () => (
      client.complete([], 'off peak')
    ));
    const report = fixture.tracker.getReport();
    const peak = report.groups.find((group) => group.groupId === 'peak-group');
    const offPeak = report.groups.find((group) => (
      group.groupId === 'off-peak-group'
    ));

    assert.equal(peak.estimatedCostCny, 2.408);
    assert.equal(peak.peakCostCny, 2.408);
    assert.equal(offPeak.estimatedCostCny, 1.204);
    assert.equal(offPeak.offPeakCostCny, 1.204);
    assert.equal(report.pricing.estimatedCostCny, 3.612);
    assert.equal(report.pricing.cachedInputCostCny, 0.012);
    assert.equal(report.pricing.uncachedInputCostCny, 2.4);
    assert.equal(report.pricing.outputCostCny, 1.2);
    assert.deepEqual(report.pricing.models, ['deepseek-v4-flash']);
    assert.equal(report.pricing.unpricedCalls, 0);
  } finally {
    fixture.close();
  }
});

test('现用模型名 deepseek-flash 按 Flash 价计价而不落入未计价', async () => {
  const now = Date.UTC(2026, 8, 10, 2); // 北京时间周四 10:00，高峰。
  const fixture = createTracker({ now: () => now });
  const client = fixture.tracker.wrapChatClient({
    model: 'deepseek-flash',
    isConfigured: true,
    async complete(_history, _content, options) {
      options.onUsage({
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 100_000,
          prompt_cache_hit_tokens: 200_000,
        },
      });
      return 'ok';
    },
  });

  try {
    await fixture.tracker.runWithContext({ groupId: 'flash-group' }, () => (
      client.complete([], 'hi')
    ));
    const report = fixture.tracker.getReport();

    // 高峰：缓存命中 0.2M×0.04 + 未命中 0.8M×2 + 输出 0.1M×8。
    assert.equal(report.pricing.estimatedCostCny, 2.408);
    assert.equal(report.pricing.unpricedCalls, 0);
    assert.equal(report.pricing.unpricedTokens, 0);
    assert.deepEqual(report.pricing.models, ['deepseek-flash']);
  } finally {
    fixture.close();
  }
});

test('大型群和单群覆盖会在每次真实 LLM 调用前执行', async () => {
  const fixture = createTracker({
    maxGroupLlmCallsPerHour: 3,
    maxLargeGroupLlmCallsPerHour: 1,
    groupLlmLimits: new Map([['special-group', 1]]),
  });
  const client = fixture.tracker.wrapChatClient({
    model: 'test-model',
    isConfigured: true,
    async complete() { return 'ok'; },
  });

  try {
    await fixture.tracker.runWithContext({
      groupId: 'large-group', largeGroup: true,
    }, () => client.complete([], 'first'));
    await assert.rejects(
      fixture.tracker.runWithContext({
        groupId: 'large-group', largeGroup: true,
      }, () => client.complete([], 'second')),
      (error) => error instanceof QqUsageLimitError
        && error.metric === 'llm-calls'
        && error.limit === 1,
    );

    await fixture.tracker.runWithContext({ groupId: 'special-group' }, () => (
      client.complete([], 'first')
    ));
    await assert.rejects(
      fixture.tracker.runWithContext({ groupId: 'special-group' }, () => (
        client.complete([], 'second')
      )),
      QqUsageLimitError,
    );
  } finally {
    fixture.close();
  }
});

test('每日 Token 保护使用低权重缓存 Token，超额后才阻止后续调用', async () => {
  const fixture = createTracker({
    maxGroupLlmTokensPerDay: 100,
    cachedTokenWeightPercent: 10,
  });
  const client = fixture.tracker.wrapChatClient({
    model: 'test-model',
    isConfigured: true,
    async complete(_history, _content, options) {
      options.onUsage({
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_cache_hit_tokens: 20,
          prompt_cache_miss_tokens: 80,
        },
      });
      return 'ok';
    },
  });

  try {
    await fixture.tracker.runWithContext({ groupId: 'group-token' }, () => (
      client.complete([], 'first')
    ));
    await assert.rejects(
      fixture.tracker.runWithContext({ groupId: 'group-token' }, () => (
        client.complete([], 'second')
      )),
      (error) => error instanceof QqUsageLimitError
        && error.metric === 'llm-tokens'
        && error.limit === 100,
    );
  } finally {
    fixture.close();
  }
});

test('后台用量到预留线后静默收紧，明确请求仍可使用保留配额', async () => {
  const fixture = createTracker({
    maxGroupLlmTokensPerDay: 100,
    passiveTokenBudgetPercent: 70,
  });
  const client = fixture.tracker.wrapChatClient({
    model: 'test-model',
    isConfigured: true,
    async complete(_history, _content, options) {
      options.onUsage({
        usage: { prompt_tokens: 70, completion_tokens: 10 },
      });
      return 'ok';
    },
  });

  try {
    await fixture.tracker.runWithContext({
      groupId: 'reserved-group', source: 'direct-message',
    }, () => client.complete([], 'direct'));
    await assert.rejects(
      fixture.tracker.runWithContext({
        groupId: 'reserved-group', source: 'observed-message',
      }, () => client.complete([], 'passive', {
        usageSource: 'active-reply-decision',
      })),
      (error) => error instanceof QqUsageLimitError
        && error.metric === 'llm-passive-tokens',
    );
    assert.equal(
      await fixture.tracker.runWithContext({
        groupId: 'reserved-group', source: 'direct-message',
      }, () => client.complete([], 'direct-again')),
      'ok',
    );
  } finally {
    fixture.close();
  }
});

test('普通群在高峰时段也使用更低的后台 Token 预留线', async () => {
  const fixture = createTracker({
    now: () => Date.UTC(2026, 7, 25, 2), // 北京时间 10:00，工作日峰时
    maxGroupLlmTokensPerDay: 100,
    passiveTokenBudgetPercent: 70,
    peakPassiveTokenBudgetPercent: 25,
  });
  const client = fixture.tracker.wrapChatClient({
    model: 'test-model',
    isConfigured: true,
    async complete(_history, _content, options) {
      options.onUsage({
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      });
      return 'ok';
    },
  });

  try {
    await fixture.tracker.runWithContext({
      groupId: 'ordinary-peak-group', source: 'direct-message', largeGroup: false,
    }, () => client.complete([], 'direct'));
    await assert.rejects(
      fixture.tracker.runWithContext({
        groupId: 'ordinary-peak-group', source: 'observed-message', largeGroup: false,
      }, () => client.complete([], 'passive', {
        usageSource: 'active-reply-decision',
      })),
      (error) => error instanceof QqUsageLimitError
        && error.metric === 'llm-passive-tokens',
    );
  } finally {
    fixture.close();
  }
});

test('Exa 复合检索按真实上游请求计数，缓存命中不重复算 API 调用', async () => {
  const fixture = createTracker();
  const queries = [];
  const search = fixture.tracker.wrapWebSearch(new LongtuWebSearch({
    provider: 'exa',
    exaApiKey: 'test-key',
    fallbackEndpoint: null,
    fetchImpl: async (_url, options) => {
      const query = JSON.parse(options.body).query;
      queries.push(query);
      const subject = query === '玄武之声' ? '玄武之声' : '竹知了';
      return new Response(JSON.stringify({
        results: [{
          title: `${subject}资料`,
          url: `https://example.com/${subject}`,
          text: `${subject}的公开网页正文。`,
        }],
      }), { status: 200 });
    },
  }));

  try {
    const task = () => search.search('竹知了和玄武之声到底是什么梗', {
      mode: 'general',
      usageSource: 'web-search-general',
    });
    await fixture.tracker.runWithContext({ groupId: 'search-group' }, task);
    await fixture.tracker.runWithContext({ groupId: 'search-group' }, task);
    const report = fixture.tracker.getReport();

    assert.deepEqual(queries, ['竹知了和玄武之声到底是什么梗', '玄武之声']);
    assert.equal(report.groups[0].searchCalls, 2);
    assert.equal(report.groups[0].searchCacheHits, 1);
  } finally {
    fixture.close();
  }
});

test('Exa is metered independently of group, image and other provider limits', async () => {
  const f = createTracker({ maxGroupSearchCallsPerDay: 1, maxLargeGroupSearchCallsPerDay: 1,
    groupSearchLimits: new Map([['g', 1]]), maxImageSearchCallsPerWindow: 1 });
  try {
    let attempts = 0;
    const search = f.tracker.wrapWebSearch(new LongtuWebSearch({
      provider: 'exa', exaApiKeys: ['one', 'two'], fallbackEndpoint: null, logger: { warn() {} },
      fetchImpl: async () => ++attempts === 1 ? new Response('', { status: 402 })
        : Response.json({ results: [], costDollars: 0.01 }),
    }));
    await f.tracker.runWithContext({ groupId: 'g', messageType: 'group', largeGroup: true }, async () => {
      const image = query => search.search(query, { mode: 'current', usageSource: 'web-search-image' });
      await image('first');
      const other = () => f.tracker.startSearchCall({ provider: 'xiaohongshu' });
      f.tracker.finishSearchCall(other(), { resultCount: 1 });
      assert.throws(other, QqUsageLimitError);
      await image('second');
      await image('second');
      assert.equal(f.tracker.reserveImageSearchCall(), true);
      assert.equal(f.tracker.reserveImageSearchCall(), false);
    });
    assert.equal(attempts, 3);
    const report = f.tracker.getReport();
    assert.equal(report.totals.searchCalls, 4);
    assert.equal(report.totals.searchCacheHits, 1);
    assert.equal(report.totals.blockedSearchCalls, 1);
    assert.equal(report.pricing.search.searchEstimatedCostUsd, 0.02);
  } finally { f.close(); }
});

test('联网搜索达到单群日上限后只跳过上游请求', async () => {
  const fixture = createTracker({ exaUnlimited: false, maxGroupSearchCallsPerDay: 1 });
  let upstreamCalls = 0;
  const search = fixture.tracker.wrapWebSearch(new LongtuWebSearch({
    provider: 'exa',
    exaApiKey: 'test-key',
    fallbackEndpoint: null,
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    },
  }));

  try {
    await fixture.tracker.runWithContext({ groupId: 'search-limited' }, () => (
      search.search('第一个问题', { mode: 'general' })
    ));
    await assert.rejects(
      fixture.tracker.runWithContext({ groupId: 'search-limited' }, () => (
        search.search('第二个问题', { mode: 'general' })
      )),
      (error) => error instanceof QqUsageLimitError
        && error.metric === 'search-calls',
    );
    const report = fixture.tracker.getReport();
    assert.equal(upstreamCalls, 1);
    assert.equal(report.groups[0].searchCalls, 1);
    assert.equal(report.groups[0].blockedSearchCalls, 1);
  } finally {
    fixture.close();
  }
});

test('搜索 API 日额度只计算真实上游请求，缓存命中不消耗额度', async () => {
  const fixture = createTracker({ exaUnlimited: false, maxGroupSearchCallsPerDay: 1 });
  let upstreamCalls = 0;
  const search = fixture.tracker.wrapWebSearch(new LongtuWebSearch({
    provider: 'exa',
    exaApiKey: 'test-key',
    fallbackEndpoint: null,
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    },
  }));

  try {
    const cachedQuery = () => search.search('同一个问题', { mode: 'general' });
    await fixture.tracker.runWithContext({ groupId: 'search-cache-limit' }, cachedQuery);
    await fixture.tracker.runWithContext({ groupId: 'search-cache-limit' }, cachedQuery);
    await assert.rejects(
      fixture.tracker.runWithContext({ groupId: 'search-cache-limit' }, () => (
        search.search('另一个问题', { mode: 'general' })
      )),
      (error) => error instanceof QqUsageLimitError
        && error.metric === 'search-calls',
    );
    const report = fixture.tracker.getReport();
    assert.equal(upstreamCalls, 1);
    assert.equal(report.groups[0].searchCalls, 1);
    assert.equal(report.groups[0].searchCacheHits, 1);
    assert.equal(report.groups[0].blockedSearchCalls, 1);
  } finally {
    fixture.close();
  }
});

test('图片联网搜索额外按群做分钟级限流，普通文字搜索不受影响', async () => {
  let now = Date.UTC(2026, 7, 25, 4);
  const fixture = createTracker({
    now: () => now,
    exaUnlimited: false, maxImageSearchCallsPerWindow: 1,
  });
  let upstreamCalls = 0;
  const search = fixture.tracker.wrapWebSearch(new LongtuWebSearch({
    provider: 'exa',
    exaApiKey: 'test-key',
    fallbackEndpoint: null,
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    },
  }));

  try {
    await fixture.tracker.runWithContext({ groupId: 'image-rate-group' }, () => (
      search.search('第一张具体图片线索', { mode: 'general', usageSource: 'web-search-image' })
    ));
    await assert.rejects(
      fixture.tracker.runWithContext({ groupId: 'image-rate-group' }, () => (
        search.search('第二张具体图片线索', { mode: 'general', usageSource: 'web-search-image' })
      )),
      (error) => error instanceof QqUsageLimitError
        && error.metric === 'search-rate'
        && error.limit === 1,
    );
    await fixture.tracker.runWithContext({ groupId: 'image-rate-group' }, () => (
      search.search('普通文字问题', { mode: 'general', usageSource: 'web-search-general' })
    ));
    now += 60_001;
    await fixture.tracker.runWithContext({ groupId: 'image-rate-group' }, () => (
      search.search('第三张具体图片线索', { mode: 'general', usageSource: 'web-search-image' })
    ));
    const report = fixture.tracker.getReport();
    assert.equal(upstreamCalls, 3);
    assert.equal(report.groups[0].blockedSearchCalls, 1);
  } finally {
    fixture.close();
  }
});

test('Exa list pricing, reported cost, caches, free fallbacks and unknown charges reconcile by group', async () => {
  const f = createTracker({ searchUsdToCny: 7.2 });
  try {
    const record = (groupId, info, result = {}) => f.tracker.runWithContext({ groupId }, () => {
      const id = f.tracker.startSearchCall(info);
      f.tracker.finishSearchCall(id, { succeeded: true, resultCount: 1, ...result });
    });
    record('a', { provider: 'exa', searchType: 'auto', requestedResults: 4 });
    record('a', { provider: 'exa', searchType: 'auto', requestedResults: 20 });
    record('b', { provider: 'exa', searchType: 'neural', requestedResults: 4 }, { costDollars: { total: 0.002 } });
    record('', { provider: 'exa', searchType: 'auto', requestedResults: 4 }, { costDollars: 0.001 });
    record('b', { provider: 'web' });
    record('b', { provider: 'exa', searchType: 'auto', requestedResults: 4 }, { succeeded: false });
    record('b', {}); // Old events cannot be assigned an Exa price.
    record('b', { provider: 'exa', searchType: 'neural', requestedResults: 4 });
    f.tracker.runWithContext({ groupId: 'a' }, () => f.tracker.recordSearchCacheHit({ resultCount: 4 }));
    const report = f.tracker.getReport({ allGroups: true });
    assert.equal(report.pricing.search.searchEstimatedCostUsd, 0.027);
    assert.equal(report.pricing.search.searchEstimatedCostCny, 0.1944);
    assert.equal(report.pricing.search.searchEstimatedCalls, 2);
    assert.equal(report.pricing.search.searchUnpricedCalls, 2);
    assert.equal(report.pricing.search.searchUnknownCalls, 1);
    assert.equal(report.pricing.search.searchFreeCalls, 1);
    assert.equal(report.pricing.combined.estimatedCostCny, 0.1944);
    assert.equal(report.groups[0].groupId, 'a');
    assert.equal(report.groups[0].combinedEstimatedCostCny, 0.1728);
    assert.equal(report.privateUsage.searchEstimatedCostCny, 0.0072);
    assert.equal(report.totals.searchCacheHits, 1);
    f.tracker.searchUsdToCny = 8;
    assert.equal(f.tracker.getReport().pricing.search.searchEstimatedCostCny, 0.1944);
    assert.deepEqual(report.pricing.search.searchExchangeRates, [7.2]);
  } finally { f.close(); }
});

test('real Exa wrapper preserves reported charges even when local filtering discards results', async () => {
  const f = createTracker();
  try {
    const client = new LongtuWebSearch({ provider: 'exa', exaApiKey: 'test', maxResults: 4,
      fetchImpl: async () => Response.json({ costDollars: { total: 0.012 }, results: [
        { title: 'Example', url: 'https://unrelated.example/a', text: 'body' },
      ] }) });
    // Exercise the exact upstream hooks installed by the tracker without search query fallback heuristics.
    const proxy = { enabled: true, provider: 'exa',
      search: (_content, options) => client.fetchResults('https://api.exa.ai/search', 'example', { ...options, includeDomains: ['wanted.example'] }) };
    await f.tracker.runWithContext({ groupId: 'a' }, () => f.tracker.wrapWebSearch(proxy).search('example'));
    const report = f.tracker.getReport();
    assert.equal(report.pricing.search.searchEstimatedCostUsd, 0.012);
    assert.equal(report.pricing.search.searchEstimatedCalls, 0);
    assert.equal(report.totals.searchCalls, 1);
  } finally { f.close(); }
});

test('Exa key failover records each attempt and actual successful cost; cache adds no upstream usage', async () => {
  const f = createTracker({ maxGroupSearchCallsPerDay: 2 });
  const calls = [];
  const search = f.tracker.wrapWebSearch(new LongtuWebSearch({
    exaApiKeys: ['exhausted', 'backup'], fallbackEndpoint: null, logger: { warn() {} },
    fetchImpl: async (_url, options) => {
      const key = options.headers['x-api-key'];
      calls.push(key);
      return key === 'exhausted' ? new Response('', { status: 402 })
        : Response.json({ results: [], costDollars: { total: 0.007 } });
    },
  }));
  try {
    const task = () => search.search('example', { mode: 'current' });
    await f.tracker.runWithContext({ groupId: 'failover' }, task);
    await f.tracker.runWithContext({ groupId: 'failover' }, task);
    const report = f.tracker.getReport();
    assert.deepEqual(calls, ['exhausted', 'backup']);
    assert.equal(report.totals.searchCalls, 2);
    assert.equal(report.totals.searchCacheHits, 1);
    assert.equal(report.pricing.search.searchEstimatedCostUsd, 0.007);
    assert.equal(report.pricing.search.searchUnknownCalls, 1);
  } finally { f.close(); }
});

test('when opted into shared limits, Exa failover respects the group budget and rate limit', async () => {
  for (const [limits, source, metric] of [
    [{ maxGroupSearchCallsPerDay: 1 }, 'web-search-general', 'search-calls'],
    [{ maxImageSearchCallsPerWindow: 1 }, 'web-search-image', 'search-rate'],
  ]) {
    const f = createTracker({ ...limits, exaUnlimited: false });
    let calls = 0;
    const client = new LongtuWebSearch({
      exaApiKeys: ['exhausted', 'backup'],
      fallbackEndpoint: 'https://www.bing.com/search', logger: { warn() {} },
      fetchImpl: async () => { calls += 1; return new Response('', { status: 402 }); },
    });
    const search = f.tracker.wrapWebSearch(client);
    try {
      await assert.rejects(f.tracker.runWithContext({ groupId: 'failover', messageType: 'group' }, () => (
        search.search('example', { mode: 'current', usageSource: source })
      )), error => error instanceof QqUsageLimitError && error.metric === metric);
      assert.equal(calls, 1);
      const report = f.tracker.getReport();
      assert.equal(report.totals.searchCalls, 1);
      assert.equal(report.totals.blockedSearchCalls, 1);
      assert.equal(client.exaKeyPool.getStatus().keys[1].state, 'available');
    } finally { f.close(); }
  }
});

test('image reports can request all groups while ordinary report queries retain their limit', () => {
  const f = createTracker();
  try {
    for (let i = 0; i < 105; i++) f.tracker.runWithContext({ groupId: `g-${i}` }, () => {
      f.tracker.recordSearchCacheHit({ resultCount: 1 });
    });
    assert.equal(f.tracker.getReport({ limit: 100 }).groups.length, 100);
    assert.equal(f.tracker.getReport({ allGroups: true }).groups.length, 105);
  } finally { f.close(); }
});

test('按 key 顺序估算剩余：先扣每月免费额度，再扣跨月累计的赠送额度，402 视为用完', () => {
  let now = Date.UTC(2026, 10, 3, 4);
  const f = createTracker({
    now: () => now,
    exaKeyLabels: ['冷魔', '优新', 'xp哥'],
    exaKeyMonthlyUsd: [10, 10, 10],
    exaKeyBonusUsd: [7.1, 10, 10],
    exaKeyBonusSince: '2026-11',
    retentionMs: 400 * 24 * 3600e3,
  });
  try {
    const record = (keyNumber, result = {}) => {
      const id = f.tracker.startSearchCall({ provider: 'exa', searchType: 'auto', requestedResults: 6, keyNumber });
      f.tracker.finishSearchCall(id, { succeeded: true, resultCount: 1, ...result });
    };
    const status = (preferredKey) => ({
      configured: 3,
      preferredKey,
      keys: [1, 2, 3].map((number) => ({ number, state: 'available' })),
    });
    now = Date.UTC(2026, 9, 31, 12);
    record(1, { costDollars: { total: 5 } }); // before the bonus baseline month
    now = Date.UTC(2026, 10, 2, 4);
    record(1, { costDollars: { total: 1.23 } });
    record(2, { costDollars: { total: 0.5 } });
    record(2, { succeeded: false, errorStatus: 402 });
    record(0, { costDollars: { total: 0.1 } });
    now = Date.UTC(2026, 10, 3, 4);
    let exa = f.tracker.getReport({ allGroups: true, exaKeyStatus: status(3) }).exaKeys;
    assert.equal(exa.periodStartAt, Date.UTC(2026, 10, 1));
    assert.equal(exa.resetAt, Date.UTC(2026, 11, 1));
    assert.deepEqual(exa.keys.map((key) => [key.label, key.monthlyRemainingUsd, key.bonusRemainingUsd, key.remainingUsd, key.state, key.current]), [
      ['冷魔', 8.77, 7.1, 15.87, 'available', false],
      ['优新', 0, 0, 0, 'exhausted', false],
      ['xp哥', 10, 10, 20, 'available', true],
    ]);
    assert.equal(exa.unattributedCalls, 1);

    // Spending past the monthly credit draws down the bonus, and the bonus
    // used in November is still gone in December after a free-credit reset.
    now = Date.UTC(2026, 10, 20, 4);
    record(1, { costDollars: { total: 10 } });
    exa = f.tracker.getReport({ allGroups: true, exaKeyStatus: status(1) }).exaKeys;
    assert.deepEqual([exa.keys[0].monthlyRemainingUsd, exa.keys[0].bonusRemainingUsd], [0, 5.87]);
    now = Date.UTC(2026, 11, 2, 4);
    exa = f.tracker.getReport({ allGroups: true, exaKeyStatus: status(1) }).exaKeys;
    assert.deepEqual([exa.keys[0].monthlyRemainingUsd, exa.keys[0].bonusRemainingUsd, exa.keys[0].bonusUsd], [10, 5.87, 5.87]);
  } finally {
    f.close();
  }
});

test('Exa 搜索把实际使用的 key 序号和失败状态写进用量记录', async () => {
  const f = createTracker({ now: () => Date.UTC(2026, 10, 3, 4), exaKeyLabels: ['冷魔', '优新'] });
  try {
    let calls = 0;
    const search = f.tracker.wrapWebSearch(new LongtuWebSearch({
      provider: 'exa',
      exaApiKeys: ['first-key', 'second-key'],
      fallbackEndpoint: null,
      fetchImpl: async (_url, request) => {
        calls += 1;
        if (request.headers['x-api-key'] === 'first-key') {
          return new Response('{}', { status: 402 });
        }
        return new Response(JSON.stringify({
          results: [{ title: '标题', url: 'https://example.com/a', text: '正文内容' }],
          costDollars: { total: 0.007 },
        }), { status: 200 });
      },
    }));
    await f.tracker.runWithContext({ groupId: 'g' }, () => search.search('今天的新闻', { mode: 'general', usageSource: 'web-search' }));
    const exa = f.tracker.getReport({ allGroups: true }).exaKeys;
    assert.equal(calls, 2);
    assert.deepEqual(exa.keys.map((key) => [key.label, key.calls, key.spentUsd, key.state]), [
      ['冷魔', 1, 0, 'exhausted'],
      ['优新', 1, 0.007, 'available'],
    ]);
  } finally {
    f.close();
  }
});

test('全部用途费用与总额对平，后台、群聊、历史调用、搜索、未知价格与验收不遗漏', async () => {
  const f = createTracker();
  try {
    const client = f.tracker.wrapChatClient({ model: 'deepseek-flash', isConfigured: true,
      async complete(_h, _i, o) { o.onUsage({ usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 800 } }); return 'ok'; } });
    for (const usageSource of ['tieba-style-extract', 'meme-research-draft', 'video-learning-watch', 'conversation-reply', 'evaluation/test']) {
      await client.complete([], 'x', { usageSource });
    }
    await f.tracker.runWithContext({ groupId: 'g' }, () => client.complete([], 'x', { usageSource: 'conversation-reply' }));
    seedHistoricalUsage(f.tracker);
    for (const info of [{ source: 'meme-research-search', provider: 'exa' }, { source: 'unknown-search' }]) {
      const id = f.tracker.startSearchCall({ ...info, usageSource: info.source, searchType: 'auto', requestedResults: 4 });
      f.tracker.finishSearchCall(id, { succeeded: true, resultCount: 1 });
    }
    const report = f.tracker.getReport({ allGroups: true });
    const items = report.costBreakdown.items;
    assert.ok(items.find(i => i.id === 'tieba').modelCostCny > 0);
    assert.ok(items.find(i => i.id === 'evaluation').modelCostCny > 0);
    assert.ok(items.some(i => i.unpricedCalls > 0));
    assert.equal(items.reduce((n,i) => n + i.llmCalls, 0), 7);
    assert.ok(Math.abs(items.reduce((n,i) => n + i.totalCostCny, 0) - report.pricing.combined.estimatedCostCny) < 1e-8);
    assert.equal(report.costBreakdown.totalCostCny, report.pricing.combined.estimatedCostCny);
  } finally { f.close(); }
});
