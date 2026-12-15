import { QqCostControl, costClassFor } from './qq-cost-control.js';
import { searchCharge, calculateSearchCosts, emptySearchCosts, EXA_PRICE_SOURCE, EXA_PRICE_VERSION } from './search-pricing.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SHANGHAI_OFFSET_MS = 8 * HOUR_MS;
const DEFAULT_RETENTION_MS = 35 * 24 * HOUR_MS;
const DEFAULT_ACTIVITY_LOOKBACK_DAYS = 7;
const DEFAULT_ACTIVITY_PROFILE_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_ACTIVITY_MESSAGE_THRESHOLDS = [20, 60, 150, 400];
const DEFAULT_ACTIVITY_USER_THRESHOLDS = [3, 8, 20, 40];
const DEFAULT_ACTIVITY_LIMIT_PERCENTAGES = [60, 75, 85, 95, 100];
const ACTIVITY_TIER_NAMES = ['quiet', 'light', 'normal', 'active', 'hot'];
const DEFAULT_LARGE_GROUP_SECONDARY_REVIEW_PERCENT = 20;
const DEFAULT_PEAK_PASSIVE_TOKEN_BUDGET_PERCENT = 40;
const DEFAULT_IMAGE_SEARCH_RATE_WINDOW_MS = 60 * 1000;
const DEFAULT_IMAGE_SEARCH_CALLS_PER_WINDOW = 4;
const SECONDARY_REVIEW_SOURCES = new Map([
  ['conversation-reply-review', 'conversation-reply'],
  ['active-reply-review', 'active-reply'],
]);
const LOCALLY_REPAIRABLE_REVIEW_ISSUES = new Set([
  'missing-venomous-bite',
  'missing-role-voice',
]);
const PRICE_UNIT_TOKENS = 1_000_000;
const DEEPSEEK_PRICING_SOURCE = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/';
const DEEPSEEK_PRICING_CHECKED_AT = '2026-09-10';
const JEV_PRICING_SOURCE = 'https://docs.bailian.console.aliyun.com/zh/model-studio/qwen3-7-plus';
const JEV_PRICING_CHECKED_AT = '2026-10-21';
const JEV_DEEPSEEK_PRICING_SOURCE = DEEPSEEK_PRICING_SOURCE;
const JEV_DEEPSEEK_PRICING_CHECKED_AT = DEEPSEEK_PRICING_CHECKED_AT;
const JEV_PRICING_REGION = '华北2（北京）';
const JEV_PRICING_MODEL = 'qwen3.7-plus';
const JEV_LONG_CONTEXT_THRESHOLD_TOKENS = 256_000;
const DEFAULT_JEV_PRICING_CNY = Object.freeze({
  short: Object.freeze({ input: 2, cachedInput: 0.4, output: 8 }),
  long: Object.freeze({ input: 6, cachedInput: 1.2, output: 24 }),
});
const DEFAULT_JEV_DEEPSEEK_PRICING_CNY = Object.freeze({
  short: Object.freeze({ input: 1, cachedInput: 0.02, output: 4 }),
  long: Object.freeze({ input: 1, cachedInput: 0.02, output: 4 }),
});
// Flash 价格按 DeepSeek-V4.1-Flash。旧模型名 deepseek-v4-flash、
// deepseek-v4-flash-vision-exp 已下线，请求由 V4.1-Flash 承接并按 Flash 价计费，
// 因此三个 flash 键共用同一份价格。
const DEEPSEEK_FLASH_PRICES = {
  offPeak: { cachedInput: 0.02, uncachedInput: 1, output: 4 },
  peak: { cachedInput: 0.04, uncachedInput: 2, output: 8 },
};
const DEEPSEEK_PRICES_CNY = new Map([
  ['deepseek-flash', DEEPSEEK_FLASH_PRICES],
  ['deepseek-v4-flash', DEEPSEEK_FLASH_PRICES],
  ['deepseek-v4-flash-vision-exp', DEEPSEEK_FLASH_PRICES],
  ['deepseek-v4-pro', {
    offPeak: { cachedInput: 0.15, uncachedInput: 4.5, output: 13.5 },
    peak: { cachedInput: 0.30, uncachedInput: 9.0, output: 27.0 },
  }],
]);

export class QqUsageLimitError extends Error {
  constructor(groupId, limit, metric = 'llm-calls') {
    const description = metric === 'llm-tokens'
      ? `今日大模型 Token 已达到上限 ${limit}`
      : (metric === 'llm-passive-tokens'
        ? `今日后台/主动插话 Token 已达到预留线 ${limit}`
        : (metric === 'search-calls'
          ? `今日联网搜索已达到上限 ${limit}`
          : (metric === 'search-rate'
            ? `最近一分钟图片联网搜索已达到限流 ${limit}`
            : `本小时大模型调用已达到上限 ${limit}`)));
    super(`群 ${groupId} ${description}`);
    this.name = 'QqUsageLimitError';
    this.groupId = groupId;
    this.limit = limit;
    this.metric = metric;
  }
}

function positiveInteger(value, fallback = 0) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function usageNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
}

function percentage(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100
    ? parsed
    : fallback;
}

function positivePrice(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizeJevPricing(options = {}) {
  const model = String(options.model ?? JEV_PRICING_MODEL).trim() || JEV_PRICING_MODEL;
  const isDeepSeek = /^deepseek(?:-|$)/i.test(model);
  const defaults = isDeepSeek
    ? DEFAULT_JEV_DEEPSEEK_PRICING_CNY
    : DEFAULT_JEV_PRICING_CNY;
  const short = options.short ?? {};
  const long = options.long ?? {};
  return {
    provider: String(options.provider ?? (isDeepSeek ? 'deepseek' : 'aliyun-bailian')).trim()
      || (isDeepSeek ? 'deepseek' : 'aliyun-bailian'),
    priceSourceUrl: String(options.priceSourceUrl
      ?? (isDeepSeek ? JEV_DEEPSEEK_PRICING_SOURCE : JEV_PRICING_SOURCE)).trim()
      || (isDeepSeek ? JEV_DEEPSEEK_PRICING_SOURCE : JEV_PRICING_SOURCE),
    checkedAt: String(options.checkedAt
      ?? (isDeepSeek ? JEV_DEEPSEEK_PRICING_CHECKED_AT : JEV_PRICING_CHECKED_AT)).trim()
      || (isDeepSeek ? JEV_DEEPSEEK_PRICING_CHECKED_AT : JEV_PRICING_CHECKED_AT),
    region: String(options.region ?? JEV_PRICING_REGION).trim() || JEV_PRICING_REGION,
    model,
    thresholdTokens: positiveInteger(
      options.thresholdTokens,
      JEV_LONG_CONTEXT_THRESHOLD_TOKENS,
    ) || JEV_LONG_CONTEXT_THRESHOLD_TOKENS,
    short: {
      input: positivePrice(short.input, defaults.short.input),
      cachedInput: positivePrice(
        short.cachedInput,
        defaults.short.cachedInput,
      ),
      output: positivePrice(short.output, defaults.short.output),
    },
    long: {
      input: positivePrice(long.input, defaults.long.input),
      cachedInput: positivePrice(
        long.cachedInput,
        defaults.long.cachedInput,
      ),
      output: positivePrice(long.output, defaults.long.output),
    },
  };
}

function ascendingIntegerList(value, fallback, expectedLength) {
  const source = Array.isArray(value) ? value : [];
  if (source.length !== expectedLength) return [...fallback];
  const normalized = source.map((entry) => positiveInteger(entry, -1));
  if (normalized.some((entry) => entry < 0)) return [...fallback];
  if (normalized.some((entry, index) => index > 0 && entry <= normalized[index - 1])) {
    return [...fallback];
  }
  return normalized;
}

function percentageList(value, fallback, expectedLength) {
  const normalized = ascendingIntegerList(value, fallback, expectedLength);
  if (normalized.some((entry) => entry < 1 || entry > 100)) return [...fallback];
  return normalized;
}

function normalizeContext(context = {}) {
  const groupId = String(context.groupId ?? '').trim();
  return {
    groupId,
    userId: String(context.userId ?? '').trim(),
    messageType: context.messageType === 'private' ? 'private' : 'group',
    largeGroup: context.largeGroup === true,
    source: String(context.source ?? '').trim() || 'unknown',
    costClass: String(context.costClass || ''),
  };
}

function startOfShanghaiDay(timestamp) {
  return Math.floor((timestamp + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS
    - SHANGHAI_OFFSET_MS;
}

// 峰谷时段既用于事后算钱，也用于运行时压低高峰的静默观测频率，
// 所以只保留这一份定义并导出给服务层复用。
export function isDeepSeekPeakTime(timestamp) {
  const shanghai = new Date(timestamp + SHANGHAI_OFFSET_MS);
  const weekday = shanghai.getUTCDay();
  if (weekday < 1 || weekday > 5) return false;
  const minutes = shanghai.getUTCHours() * 60 + shanghai.getUTCMinutes();
  return (minutes >= 9 * 60 && minutes < 12 * 60)
    || (minutes >= 14 * 60 && minutes < 18 * 60);
}

function emptyCostSummary() {
  return {
    estimatedCostCny: 0,
    cachedInputCostCny: 0,
    uncachedInputCostCny: 0,
    outputCostCny: 0,
    peakCostCny: 0,
    offPeakCostCny: 0,
    pricedCalls: 0,
    unpricedCalls: 0,
    unpricedTokens: 0,
    models: new Set(),
  };
}

function addCost(target, field, value) {
  target[field] += Number(value || 0);
}

function serializeCostSummary(summary) {
  const money = (value) => Math.round(Number(value || 0) * 1_000_000_000) / 1_000_000_000;
  return {
    estimatedCostCny: money(summary.estimatedCostCny),
    cachedInputCostCny: money(summary.cachedInputCostCny),
    uncachedInputCostCny: money(summary.uncachedInputCostCny),
    outputCostCny: money(summary.outputCostCny),
    peakCostCny: money(summary.peakCostCny),
    offPeakCostCny: money(summary.offPeakCostCny),
    pricedCalls: summary.pricedCalls,
    unpricedCalls: summary.unpricedCalls,
    unpricedTokens: summary.unpricedTokens,
    models: [...summary.models].sort(),
  };
}

function calculateDeepSeekCosts(rows) {
  const total = emptyCostSummary();
  const byGroup = new Map();
  const bySource = new Map();
  for (const row of rows) {
    const groupId = String(row.groupId ?? '').trim();
    const group = byGroup.get(groupId) ?? emptyCostSummary();
    byGroup.set(groupId, group);
    const source = bySource.get(row.source) ?? emptyCostSummary();
    bySource.set(row.source, source);
    const model = String(row.model ?? '').trim();
    const inputTokens = usageNumber(row.inputTokens);
    const cachedInputTokens = Math.min(
      inputTokens,
      usageNumber(row.cachedInputTokens),
    );
    const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
    const outputTokens = usageNumber(row.outputTokens);
    const totalTokens = inputTokens + outputTokens;
    const modelPrices = DEEPSEEK_PRICES_CNY.get(model);
    if (!modelPrices) {
      for (const target of [total, group, source]) {
        target.unpricedCalls += 1;
        target.unpricedTokens += totalTokens;
        if (model) target.models.add(model);
      }
      continue;
    }
    const peak = isDeepSeekPeakTime(Number(row.createdAt));
    const prices = peak ? modelPrices.peak : modelPrices.offPeak;
    const cachedInputCostCny = cachedInputTokens / PRICE_UNIT_TOKENS
      * prices.cachedInput;
    const uncachedInputCostCny = uncachedInputTokens / PRICE_UNIT_TOKENS
      * prices.uncachedInput;
    const outputCostCny = outputTokens / PRICE_UNIT_TOKENS * prices.output;
    const estimatedCostCny = cachedInputCostCny
      + uncachedInputCostCny
      + outputCostCny;
    for (const target of [total, group, source]) {
      target.models.add(model);
      target.pricedCalls += 1;
      addCost(target, 'estimatedCostCny', estimatedCostCny);
      addCost(target, 'cachedInputCostCny', cachedInputCostCny);
      addCost(target, 'uncachedInputCostCny', uncachedInputCostCny);
      addCost(target, 'outputCostCny', outputCostCny);
      addCost(target, peak ? 'peakCostCny' : 'offPeakCostCny', estimatedCostCny);
    }
  }
  return {
    total: serializeCostSummary(total),
    bySource: new Map([...bySource].map(([id, summary]) => [id, serializeCostSummary(summary)])),
    byGroup: new Map([...byGroup].map(([groupId, summary]) => (
      [groupId, serializeCostSummary(summary)]
    ))),
  };
}

function modelChannel(model) {
  // Persisted model IDs distinguish transports, including historical rows.
  // Never classify the Go DeepSeek alias as official DeepSeek pricing.
  if (model.startsWith('commandcode-http/')) return ['commandcode-go', 'Command Code Go'];
  if (model.startsWith('commandcode-cli/')) return ['commandcode-cli', 'Command Code CLI'];
  if (/^deepseek(?:-|\/|$)/i.test(model)) return ['official-api', '官方 API'];
  return ['other-api', '其他 / 未识别渠道'];
}

function calculateModelChannels(llmRows, jevRows, jevPricing) {
  const total = new Map(), byGroup = new Map(), bySource = new Map();
  const llmCosts = calculateDeepSeekCosts(llmRows.map((row, i) => ({ ...row, groupId: String(i) }))).byGroup;
  const jevCosts = calculateJevCosts(jevRows.map((row, i) => ({ ...row, groupId: String(i) })), jevPricing).byGroup;
  const rows = [
    ...llmRows.map((row, i) => ({ ...row, cost: llmCosts.get(String(i)) })),
    ...jevRows.map((row, i) => ({ ...row, cost: {
      estimatedCostCny: jevCosts.get(String(i)).jevEstimatedCostCny,
      unpricedCalls: jevCosts.get(String(i)).jevUnpricedCalls,
    } })),
  ];
  for (const row of rows) {
    const model = String(row.model || '').trim(), [id, label] = modelChannel(model);
    const group = byGroup.get(row.groupId) || new Map(); byGroup.set(row.groupId, group);
    const source = bySource.get(row.source) || new Map(); bySource.set(row.source, source);
    for (const target of [total, group, source]) {
      const item = target.get(id) || { id, label, calls: 0, succeededCalls: 0, failedCalls: 0,
        inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0,
        estimatedCostCny: 0, unpricedCalls: 0, usageMissingCalls: 0, models: new Set() };
      item.calls++;
      item[Number(row.succeeded) === 1 ? 'succeededCalls' : 'failedCalls']++;
      const input = usageNumber(row.inputTokens), output = usageNumber(row.outputTokens);
      item.inputTokens += input; item.outputTokens += output;
      item.cachedInputTokens += Math.min(input, usageNumber(row.cachedInputTokens));
      item.totalTokens += usageNumber(row.totalTokens) || input + output;
      item.usageMissingCalls += Number(input + output === 0);
      item.estimatedCostCny += row.cost.estimatedCostCny;
      item.unpricedCalls += row.cost.unpricedCalls;
      item.models.add(model); target.set(id, item);
    }
  }
  const serialize = map => {
    const known = new Map([['official-api', '官方 API'], ['commandcode-go', 'Command Code Go']]);
    for (const item of map.values()) known.set(item.id, item.label);
    return [...known].map(([id, label]) => {
      const item = map.get(id) || { calls: 0, succeededCalls: 0, failedCalls: 0, inputTokens: 0,
        cachedInputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostCny: 0,
        unpricedCalls: 0, usageMissingCalls: 0, models: new Set() };
      const subscription = id.startsWith('commandcode-');
      return { ...item, id, label, models: [...item.models].sort(),
        estimatedCostCny: subscription || (item.calls > 0 && (item.calls === item.unpricedCalls || item.calls === item.usageMissingCalls)) ? null
          : Math.round(item.estimatedCostCny * 1e9) / 1e9,
        allowanceCostUsd: null,
        billingStatus: !item.calls ? 'no-calls' : subscription || item.unpricedCalls === item.calls || item.usageMissingCalls === item.calls ? 'unavailable'
          : item.unpricedCalls || item.usageMissingCalls ? 'partial' : 'estimated',
      };
    });
  };
  return { total: serialize(total),
    byGroup: new Map([...byGroup].map(([id, items]) => [id, serialize(items)])),
    bySource: new Map([...bySource].map(([id, items]) => [id, serialize(items)])) };
}

function emptyJevCostSummary() {
  return {
    jevCalls: 0,
    jevSucceededCalls: 0,
    jevFailedCalls: 0,
    jevInputTokens: 0,
    jevCachedInputTokens: 0,
    jevUncachedInputTokens: 0,
    jevOutputTokens: 0,
    jevTotalTokens: 0,
    jevCachedInputCostCny: 0,
    jevUncachedInputCostCny: 0,
    jevOutputCostCny: 0,
    jevEstimatedCostUsd: 0,
    jevEstimatedCostCny: 0,
    jevPricedCalls: 0,
    jevUnpricedCalls: 0,
    jevUnpricedTokens: 0,
    jevLatencyMs: 0,
    jevMaxLatencyMs: 0,
    jevShortContextCalls: 0,
    jevLongContextCalls: 0,
    jevModels: new Set(),
  };
}

function serializeJevCostSummary(summary) {
  const money = (value) => Math.round(Number(value || 0) * 1_000_000_000) / 1_000_000_000;
  return {
    jevCalls: summary.jevCalls,
    jevSucceededCalls: summary.jevSucceededCalls,
    jevFailedCalls: summary.jevFailedCalls,
    jevInputTokens: summary.jevInputTokens,
    jevCachedInputTokens: summary.jevCachedInputTokens,
    jevUncachedInputTokens: summary.jevUncachedInputTokens,
    jevOutputTokens: summary.jevOutputTokens,
    jevTotalTokens: summary.jevTotalTokens,
    jevCachedInputCostCny: money(summary.jevCachedInputCostCny),
    jevUncachedInputCostCny: money(summary.jevUncachedInputCostCny),
    jevOutputCostCny: money(summary.jevOutputCostCny),
    jevEstimatedCostUsd: money(summary.jevEstimatedCostUsd),
    jevEstimatedCostCny: money(summary.jevEstimatedCostCny),
    jevPricedCalls: summary.jevPricedCalls,
    jevUnpricedCalls: summary.jevUnpricedCalls,
    jevUnpricedTokens: summary.jevUnpricedTokens,
    jevLatencyMs: summary.jevLatencyMs,
    jevMaxLatencyMs: summary.jevMaxLatencyMs,
    jevShortContextCalls: summary.jevShortContextCalls,
    jevLongContextCalls: summary.jevLongContextCalls,
    jevModels: [...summary.jevModels].sort(),
  };
}

function jevUsageCachedInputTokens(usage = {}) {
  return usageNumber(
    usage.cached_input_tokens
      ?? usage.cachedInputTokens
      ?? usage.prompt_cache_hit_tokens
      ?? usage.prompt_tokens_details?.cached_tokens
      ?? usage.input_tokens_details?.cached_tokens
      ?? usage.cached_tokens,
  );
}

function calculateJevRowCost(row, pricing) {
  const inputTokens = usageNumber(row.inputTokens);
  const cachedInputTokens = Math.min(
    inputTokens,
    usageNumber(row.cachedInputTokens),
  );
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const outputTokens = usageNumber(row.outputTokens);
  const totalTokens = usageNumber(row.totalTokens) || inputTokens + outputTokens;
  const longContext = inputTokens > pricing.thresholdTokens;
  const prices = longContext ? pricing.long : pricing.short;
  const cachedInputCostCny = cachedInputTokens / PRICE_UNIT_TOKENS * prices.cachedInput;
  const uncachedInputCostCny = uncachedInputTokens / PRICE_UNIT_TOKENS * prices.input;
  const outputCostCny = outputTokens / PRICE_UNIT_TOKENS * prices.output;
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    totalTokens,
    cachedInputCostCny,
    uncachedInputCostCny,
    outputCostCny,
    estimatedCostCny: cachedInputCostCny + uncachedInputCostCny + outputCostCny,
    longContext,
    priced: inputTokens + outputTokens > 0,
  };
}

function calculateJevCosts(rows, pricing = normalizeJevPricing()) {
  const total = emptyJevCostSummary();
  const byGroup = new Map();
  const bySource = new Map();
  for (const row of rows) {
    const targets = [total];
    const groupId = String(row.groupId ?? '').trim();
    const source = String(row.source ?? '').trim();
    const group = byGroup.get(groupId) ?? emptyJevCostSummary();
    byGroup.set(groupId, group);
    targets.push(group);
    if (source) {
      const sourceSummary = bySource.get(source) ?? emptyJevCostSummary();
      bySource.set(source, sourceSummary);
      targets.push(sourceSummary);
    }
    const rowCost = calculateJevRowCost(row, pricing);
    const succeeded = Number(row.succeeded) === 1;
    const latencyMs = usageNumber(row.latencyMs);
    for (const target of targets) {
      target.jevCalls += 1;
      target.jevSucceededCalls += succeeded ? 1 : 0;
      target.jevFailedCalls += succeeded ? 0 : 1;
      target.jevInputTokens += rowCost.inputTokens;
      target.jevCachedInputTokens += rowCost.cachedInputTokens;
      target.jevUncachedInputTokens += rowCost.uncachedInputTokens;
      target.jevOutputTokens += rowCost.outputTokens;
      target.jevTotalTokens += rowCost.totalTokens;
      target.jevCachedInputCostCny += rowCost.cachedInputCostCny;
      target.jevUncachedInputCostCny += rowCost.uncachedInputCostCny;
      target.jevOutputCostCny += rowCost.outputCostCny;
      target.jevEstimatedCostUsd += 0;
      target.jevEstimatedCostCny += rowCost.estimatedCostCny;
      target.jevLatencyMs += latencyMs;
      target.jevMaxLatencyMs = Math.max(target.jevMaxLatencyMs, latencyMs);
      if (rowCost.priced) {
        target.jevPricedCalls += 1;
      } else {
        target.jevUnpricedCalls += 1;
        target.jevUnpricedTokens += rowCost.totalTokens;
      }
      if (rowCost.longContext) target.jevLongContextCalls += 1;
      else target.jevShortContextCalls += 1;
      const model = String(row.model ?? '').trim();
      if (model) target.jevModels.add(model);
    }
  }
  return {
    total: serializeJevCostSummary(total),
    byGroup: new Map([...byGroup].map(([id, summary]) => [id, serializeJevCostSummary(summary)])),
    bySource: new Map([...bySource].map(([id, summary]) => [id, serializeJevCostSummary(summary)])),
  };
}

export class UsageTrackedChatClient {
  constructor(client, tracker) {
    this.client = client;
    this.tracker = tracker;
  }

  get isConfigured() {
    return this.client.isConfigured;
  }

  get model() {
    return this.client.model;
  }

  async complete(history, userContent, options = {}) {
    let succeeded = false;
    const reserve = () => this.tracker.startLlmCall({
      source: options.usageSource,
      model: options.model ?? this.client.model,
    });
    let reservation = reserve();
    let attempts = 0;
    try {
      const originalOnUsage = options.onUsage;
      const originalBeforeRequest = options.onBeforeUpstreamRequest;
      const result = await this.client.complete(history, userContent, {
        ...options,
        onBeforeUpstreamRequest: async (info) => {
          // A previous attempt with no usage (e.g. HTTP 400) is still an
          // attempt. Successful rounds have already cleared their reservation.
          if (attempts++ > 0 && reservation) {
            this.tracker.finishLlmCall(reservation, { succeeded: false });
            reservation = null;
          }
          if (!reservation) reservation = reserve();
          await originalBeforeRequest?.(info);
        },
        onUsage: (info) => {
          // Adapters without the before-request hook can still report multiple
          // rounds. Never overwrite a previous round's billed tokens.
          if (!reservation) reservation = reserve();
          this.tracker.finishLlmCall(reservation, {
            usage: info?.usage ?? info ?? null, succeeded: true,
          });
          reservation = null;
          if (typeof originalOnUsage === 'function') originalOnUsage(info);
        },
      });
      succeeded = true;
      return result;
    } finally {
      this.tracker.finishLlmCall(reservation, {
        succeeded,
      });
    }
  }
}

export class UsageTrackedWebSearch {
  constructor(search, tracker) {
    this.searchClient = search;
    this.tracker = tracker;
  }

  get enabled() {
    return this.searchClient.enabled;
  }

  get provider() {
    return this.searchClient.provider;
  }

  async search(content, options = {}) {
    let result;
    let upstreamRequests = 0;
    const reservations = [];
    const originalOnBeforeUpstreamRequest = options.onBeforeUpstreamRequest;
    const originalOnUpstreamRequest = options.onUpstreamRequest;
    result = await this.searchClient.search(content, {
      ...options,
      onBeforeUpstreamRequest: (info = {}) => {
        if (options.usageSource === 'web-search-image'
          && !this.tracker.reserveImageSearchCall()) {
          const context = this.tracker.currentContext();
          this.tracker.recordBlockedSearchRate({ source: options.usageSource });
          throw new QqUsageLimitError(
            context.groupId,
            this.tracker.maxImageSearchCallsPerWindow,
            'search-rate',
          );
        }
        const reservationId = this.tracker.startSearchCall({
          source: options.usageSource,
          ...info,
        });
        reservations.push({ requestId: info.requestId, reservationId });
        if (typeof originalOnBeforeUpstreamRequest === 'function') {
          originalOnBeforeUpstreamRequest(info);
        }
      },
      onUpstreamRequest: (info = {}) => {
        upstreamRequests += 1;
        const index = reservations.findIndex(item => item.requestId === info.requestId);
        const reservation = index >= 0 ? reservations.splice(index, 1)[0] : null;
        this.tracker.finishSearchCall(reservation?.reservationId, {
          ...info,
        });
        if (typeof originalOnUpstreamRequest === 'function') {
          originalOnUpstreamRequest(info);
        }
      },
    });
    if (upstreamRequests === 0 && result?.fromCache) {
      this.tracker.recordSearchCacheHit({
        source: options.usageSource,
        resultCount: result?.resultCount,
      });
    }
    return result;
  }
}

export class QqUsageTracker {
  constructor(options = {}) {
    this.databaseFilePath = String(options.databaseFilePath ?? '').trim();
    this.maxGroupLlmCallsPerHour = positiveInteger(
      options.maxGroupLlmCallsPerHour,
      0,
    );
    this.maxLargeGroupLlmCallsPerHour = positiveInteger(
      options.maxLargeGroupLlmCallsPerHour,
      this.maxGroupLlmCallsPerHour,
    );
    this.maxGroupLlmTokensPerDay = positiveInteger(
      options.maxGroupLlmTokensPerDay,
      0,
    );
    this.maxLargeGroupLlmTokensPerDay = positiveInteger(
      options.maxLargeGroupLlmTokensPerDay,
      this.maxGroupLlmTokensPerDay,
    );
    this.groupLlmLimits = options.groupLlmLimits instanceof Map
      ? new Map(options.groupLlmLimits)
      : new Map();
    this.groupLlmTokenLimits = options.groupLlmTokenLimits instanceof Map
      ? new Map(options.groupLlmTokenLimits)
      : new Map();
    this.cachedTokenWeightPercent = percentage(
      options.cachedTokenWeightPercent,
      10,
    );
    this.passiveTokenBudgetPercent = percentage(
      options.passiveTokenBudgetPercent,
      70,
    );
    this.largeGroupSecondaryReviewPercent = percentage(
      options.largeGroupSecondaryReviewPercent,
      DEFAULT_LARGE_GROUP_SECONDARY_REVIEW_PERCENT,
    );
    // 高峰时段单价是空闲时段的两倍，所有群的后台/静默调用都使用更低的
    // 预留线，把可延后的观测支出挤到空闲时段。
    this.peakPassiveTokenBudgetPercent = percentage(
      options.peakPassiveTokenBudgetPercent,
      DEFAULT_PEAK_PASSIVE_TOKEN_BUDGET_PERCENT,
    );
    this.adaptiveLimitsEnabled = options.adaptiveLimitsEnabled !== false;
    this.activityLookbackDays = positiveInteger(
      options.activityLookbackDays,
      DEFAULT_ACTIVITY_LOOKBACK_DAYS,
    ) || DEFAULT_ACTIVITY_LOOKBACK_DAYS;
    this.activityMessageThresholds = ascendingIntegerList(
      options.activityMessageThresholds,
      DEFAULT_ACTIVITY_MESSAGE_THRESHOLDS,
      ACTIVITY_TIER_NAMES.length - 1,
    );
    this.activityUserThresholds = ascendingIntegerList(
      options.activityUserThresholds,
      DEFAULT_ACTIVITY_USER_THRESHOLDS,
      ACTIVITY_TIER_NAMES.length - 1,
    );
    this.activityLimitPercentages = percentageList(
      options.activityLimitPercentages,
      DEFAULT_ACTIVITY_LIMIT_PERCENTAGES,
      ACTIVITY_TIER_NAMES.length,
    );
    this.activityProfileCacheMs = positiveInteger(
      options.activityProfileCacheMs,
      DEFAULT_ACTIVITY_PROFILE_CACHE_MS,
    );
    this.maxGroupSearchCallsPerDay = positiveInteger(
      options.maxGroupSearchCallsPerDay,
      0,
    );
    this.maxLargeGroupSearchCallsPerDay = positiveInteger(
      options.maxLargeGroupSearchCallsPerDay,
      this.maxGroupSearchCallsPerDay,
    );
    this.maxImageSearchCallsPerWindow = positiveInteger(
      options.maxImageSearchCallsPerWindow,
      DEFAULT_IMAGE_SEARCH_CALLS_PER_WINDOW,
    );
    this.imageSearchRateWindowMs = positiveInteger(
      options.imageSearchRateWindowMs,
      DEFAULT_IMAGE_SEARCH_RATE_WINDOW_MS,
    ) || DEFAULT_IMAGE_SEARCH_RATE_WINDOW_MS;
    this.imageSearchRate = new Map();
    this.groupSearchLimits = options.groupSearchLimits instanceof Map
      ? new Map(options.groupSearchLimits)
      : new Map();
    this.jevPricing = normalizeJevPricing(options.jevPricing);
    this.searchUsdToCny = positivePrice(options.searchUsdToCny, 7.2) || 7.2;
    // Exa key names, free monthly credit and one-time bonus, in key-pool order.
    // The bonus is the balance at the start of exaKeyBonusSince (YYYY-MM).
    this.exaKeyLabels = Array.isArray(options.exaKeyLabels) ? options.exaKeyLabels : [];
    this.exaKeyMonthlyUsd = Array.isArray(options.exaKeyMonthlyUsd) ? options.exaKeyMonthlyUsd : [];
    this.exaKeyBonusUsd = Array.isArray(options.exaKeyBonusUsd) ? options.exaKeyBonusUsd : [];
    this.exaKeyBonusSince = /^\d{4}-\d{2}$/.test(String(options.exaKeyBonusSince ?? ''))
      ? String(options.exaKeyBonusSince) : '';
    this.retentionMs = positiveInteger(options.retentionMs, DEFAULT_RETENTION_MS)
      || DEFAULT_RETENTION_MS;
    this.now = options.now ?? Date.now;
    this.database = null;
    this.contextStorage = new AsyncLocalStorage();
    this.activityProfileCache = new Map();
    this.costControl = new QqCostControl(this, options.costControl);
  }

  ensureOpen() {
    if (this.database) return this.database;
    if (!this.databaseFilePath) {
      throw new Error('QQ 用量数据库路径不能为空');
    }
    mkdirSync(path.dirname(this.databaseFilePath), { recursive: true });
    this.database = new DatabaseSync(this.databaseFilePath);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS qq_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        group_id TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL DEFAULT '',
        message_type TEXT NOT NULL DEFAULT 'group',
        kind TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        allowed INTEGER NOT NULL DEFAULT 1,
        succeeded INTEGER NOT NULL DEFAULT 1,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        search_results INTEGER NOT NULL DEFAULT 0,
        search_cache INTEGER NOT NULL DEFAULT 0,
        large_group INTEGER NOT NULL DEFAULT 0,
        limit_reason TEXT NOT NULL DEFAULT '',
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        quota_tokens INTEGER NOT NULL DEFAULT 0,
        provider TEXT NOT NULL DEFAULT '',
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        estimated_cost_cny REAL NOT NULL DEFAULT 0,
        input_price_usd_per_million REAL NOT NULL DEFAULT 0,
        usd_to_cny REAL NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        error_status INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS qq_usage_events_group_created
        ON qq_usage_events(group_id, created_at);
      CREATE INDEX IF NOT EXISTS qq_usage_events_kind_created
        ON qq_usage_events(kind, created_at);
    `);
    const columns = new Set(this.database.prepare(
      'PRAGMA table_info(qq_usage_events)',
    ).all().map((column) => column.name));
    if (!columns.has('large_group')) {
      this.database.exec(
        'ALTER TABLE qq_usage_events ADD COLUMN large_group INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!columns.has('limit_reason')) {
      this.database.exec(
        "ALTER TABLE qq_usage_events ADD COLUMN limit_reason TEXT NOT NULL DEFAULT ''",
      );
    }
    if (!columns.has('cached_input_tokens')) {
      this.database.exec(
        'ALTER TABLE qq_usage_events ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!columns.has('quota_tokens')) {
      this.database.exec(
        'ALTER TABLE qq_usage_events ADD COLUMN quota_tokens INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!columns.has('provider')) {
      this.database.exec(
        "ALTER TABLE qq_usage_events ADD COLUMN provider TEXT NOT NULL DEFAULT ''",
      );
    }
    if (!columns.has('estimated_cost_usd')) {
      this.database.exec(
        'ALTER TABLE qq_usage_events ADD COLUMN estimated_cost_usd REAL NOT NULL DEFAULT 0',
      );
    }
    if (!columns.has('estimated_cost_cny')) {
      this.database.exec(
        'ALTER TABLE qq_usage_events ADD COLUMN estimated_cost_cny REAL NOT NULL DEFAULT 0',
      );
    }
    if (!columns.has('input_price_usd_per_million')) {
      this.database.exec(
        'ALTER TABLE qq_usage_events ADD COLUMN input_price_usd_per_million REAL NOT NULL DEFAULT 0',
      );
    }
    if (!columns.has('usd_to_cny')) {
      this.database.exec(
        'ALTER TABLE qq_usage_events ADD COLUMN usd_to_cny REAL NOT NULL DEFAULT 0',
      );
    }
    if (!columns.has('latency_ms')) {
      this.database.exec(
        'ALTER TABLE qq_usage_events ADD COLUMN latency_ms INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!columns.has('error_status')) {
      this.database.exec(
        'ALTER TABLE qq_usage_events ADD COLUMN error_status INTEGER NOT NULL DEFAULT 0',
      );
    }
    for (const [name, definition] of Object.entries({
      cost_class: "TEXT NOT NULL DEFAULT ''",
      search_type: "TEXT NOT NULL DEFAULT ''",
      search_requested_results: 'INTEGER NOT NULL DEFAULT 0',
      search_billing_status: "TEXT NOT NULL DEFAULT ''",
      search_price_version: "TEXT NOT NULL DEFAULT ''",
      search_key_number: 'INTEGER NOT NULL DEFAULT 0',
    })) {
      if (!columns.has(name)) this.database.exec(`ALTER TABLE qq_usage_events ADD COLUMN ${name} ${definition}`);
    }
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS qq_exa_key_months (
        key_number INTEGER NOT NULL,
        month TEXT NOT NULL,
        spent_usd REAL NOT NULL DEFAULT 0,
        calls INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (key_number, month)
      )
    `);
    return this.database;
  }

  currentContext() {
    return this.contextStorage.getStore() ?? normalizeContext();
  }

  tagCostClass(id, source) {
    this.costRevision = (this.costRevision || 0) + 1;
    this.ensureOpen().prepare('UPDATE qq_usage_events SET cost_class = ? WHERE id = ?')
      .run(costClassFor(String(source || ''), this.currentContext()), id);
  }

  getCostControlUsage(at = this.now()) {
    const database = this.ensureOpen();
    const changes = this.costRevision || 0;
    const version = database.prepare('PRAGMA data_version').get().data_version;
    const cacheKey = `${Math.floor(at / 5000)}:${changes}:${version}`;
    const cacheable = Math.abs(this.now() - at) < 1000;
    if (cacheable && this.costUsageSnapshot?.key === cacheKey) return this.costUsageSnapshot.value;
    const d = new Date(at + SHANGHAI_OFFSET_MS);
    const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - SHANGHAI_OFFSET_MS;
    const dayStart = startOfShanghaiDay(at);
    const rows = this.ensureOpen().prepare(`SELECT kind, source, cost_class AS costClass,
      group_id AS originalGroup, created_at AS createdAt, model, input_tokens AS inputTokens,
      output_tokens AS outputTokens, cached_input_tokens AS cachedInputTokens, total_tokens AS totalTokens,
      estimated_cost_cny AS estimatedCostCny, estimated_cost_usd AS estimatedCostUsd,
      usd_to_cny AS usdToCny, search_billing_status AS searchBillingStatus, succeeded
      FROM qq_usage_events WHERE allowed=1 AND kind IN ('llm','search','jev') AND search_cache=0
      AND created_at>=? AND created_at<=?`).all(monthStart, at).map(row => ({ ...row,
        groupId: row.createdAt < dayStart ? 'previous-days'
          : row.costClass || costClassFor(row.source, { groupId: row.originalGroup }) }));
    const llm = calculateDeepSeekCosts(rows.filter(r => r.kind === 'llm'));
    const search = calculateSearchCosts(rows.filter(r => r.kind === 'search'));
    const jev = calculateJevCosts(rows.filter(r => r.kind === 'jev'), this.jevPricing);
    const byClass = {};
    for (const [result, field] of [[llm,'estimatedCostCny'],[search,'searchEstimatedCostCny'],[jev,'jevEstimatedCostCny']]) {
      for (const [lane, value] of result.byGroup) byClass[lane] = (byClass[lane] || 0) + value[field];
    }
    const monthCny = Object.values(byClass).reduce((a,b) => a+b, 0);
    const todayCny = monthCny - (byClass['previous-days'] || 0);
    delete byClass['previous-days'];
    const value = { month: d.toISOString().slice(0,7), monthCny, todayCny, byClass,
      backgroundCny: ['tieba','video','research'].reduce((sum,key) => sum + (byClass[key] || 0), 0),
      peak: isDeepSeekPeakTime(at), basis: 'recorded-usage-estimate' };
    if (cacheable) this.costUsageSnapshot = { key: cacheKey, value };
    return value;
  }

  runWithContext(context, task) {
    return this.contextStorage.run(normalizeContext(context), task);
  }

  wrapChatClient(client) {
    return new UsageTrackedChatClient(client, this);
  }

  wrapWebSearch(search) {
    return new UsageTrackedWebSearch(search, this);
  }

  reserveImageSearchCall() {
    const context = this.currentContext();
    // The burst limiter is intended for noisy group image traffic. Private
    // requests and an explicit zero limit retain the existing daily policy.
    if (context.messageType !== 'group' || !context.groupId
      || this.maxImageSearchCallsPerWindow <= 0) return true;
    const now = this.now();
    const previous = this.imageSearchRate.get(context.groupId);
    const entry = previous && now - previous.startedAt < this.imageSearchRateWindowMs
      ? previous
      : { startedAt: now, count: 0 };
    if (entry.count >= this.maxImageSearchCallsPerWindow) {
      this.imageSearchRate.set(context.groupId, entry);
      return false;
    }
    entry.count += 1;
    this.imageSearchRate.set(context.groupId, entry);
    if (this.imageSearchRate.size > 2_000) {
      for (const [groupId, candidate] of this.imageSearchRate) {
        if (now - candidate.startedAt >= this.imageSearchRateWindowMs) {
          this.imageSearchRate.delete(groupId);
        }
      }
    }
    return true;
  }

  recordBlockedSearchRate({ source } = {}) {
    const context = this.currentContext();
    this.ensureOpen().prepare(`
      INSERT INTO qq_usage_events(
        created_at, group_id, user_id, message_type, kind, source,
        allowed, succeeded, large_group, limit_reason
      ) VALUES (?, ?, ?, ?, 'search', ?, 0, 0, ?, 'image-search-rate')
    `).run(
      this.now(),
      context.groupId,
      context.userId,
      context.messageType,
      String(source || context.source || 'search'),
      context.largeGroup ? 1 : 0,
    );
  }

  prune(now = this.now()) {
    this.ensureOpen().prepare(
      'DELETE FROM qq_usage_events WHERE created_at < ?',
    ).run(now - this.retentionMs);
  }

  recordRequest(context = {}) {
    const normalized = normalizeContext({
      ...this.currentContext(),
      ...context,
    });
    this.ensureOpen().prepare(`
      INSERT INTO qq_usage_events(
        created_at, group_id, user_id, message_type, kind, source, large_group
      ) VALUES (?, ?, ?, ?, 'request', ?, ?)
    `).run(
      this.now(),
      normalized.groupId,
      normalized.userId,
      normalized.messageType,
      normalized.source,
      normalized.largeGroup ? 1 : 0,
    );
  }

  getGroupActivityProfile(groupId, now = this.now()) {
    const normalizedGroupId = String(groupId ?? '').trim();
    if (!normalizedGroupId || !this.adaptiveLimitsEnabled) {
      return {
        tier: this.adaptiveLimitsEnabled ? 'quiet' : 'fixed',
        limitPercent: 100,
        messagesPerDay: 0,
        activeUsersPerDay: 0,
        lookbackDays: this.activityLookbackDays,
      };
    }
    const cached = this.activityProfileCache.get(normalizedGroupId);
    if (cached && this.activityProfileCacheMs > 0
      && now - cached.cachedAt < this.activityProfileCacheMs) {
      return cached.profile;
    }
    const startAt = now - this.activityLookbackDays * DAY_MS;
    const database = this.ensureOpen();
    const activity = database.prepare(`
      SELECT COUNT(*) AS requests, MIN(created_at) AS firstAt
      FROM qq_usage_events
      WHERE kind = 'request' AND message_type = 'group'
        AND group_id = ? AND created_at >= ? AND created_at < ?
    `).get(normalizedGroupId, startAt, now + 1);
    const dailyUsers = database.prepare(`
      SELECT COUNT(*) AS entries
      FROM (
        SELECT CAST((created_at + ?) / ? AS INTEGER) AS dayKey, user_id
        FROM qq_usage_events
        WHERE kind = 'request' AND message_type = 'group'
          AND group_id = ? AND user_id <> ''
          AND created_at >= ? AND created_at < ?
        GROUP BY dayKey, user_id
      )
    `).get(
      SHANGHAI_OFFSET_MS,
      DAY_MS,
      normalizedGroupId,
      startAt,
      now + 1,
    );
    const requests = Number(activity.requests || 0);
    const firstAt = Number(activity.firstAt || now);
    const observedDays = Math.min(
      this.activityLookbackDays,
      Math.max(1, Math.ceil((now - Math.max(startAt, firstAt) + 1) / DAY_MS)),
    );
    const messagesPerDay = requests / observedDays;
    const activeUsersPerDay = Number(dailyUsers.entries || 0) / observedDays;
    let tierIndex = 0;
    for (let index = 0; index < this.activityMessageThresholds.length; index += 1) {
      if (messagesPerDay >= this.activityMessageThresholds[index]
        || activeUsersPerDay >= this.activityUserThresholds[index]) {
        tierIndex = index + 1;
      }
    }
    const profile = {
      tier: ACTIVITY_TIER_NAMES[tierIndex],
      limitPercent: this.activityLimitPercentages[tierIndex],
      messagesPerDay: Math.round(messagesPerDay * 10) / 10,
      activeUsersPerDay: Math.round(activeUsersPerDay * 10) / 10,
      lookbackDays: this.activityLookbackDays,
    };
    this.activityProfileCache.set(normalizedGroupId, {
      cachedAt: now,
      profile,
    });
    return profile;
  }

  adaptiveGroupLimit(groupId, hardLimit) {
    if (hardLimit <= 0) return 0;
    const profile = this.getGroupActivityProfile(groupId);
    return Math.max(1, Math.ceil(hardLimit * profile.limitPercent / 100));
  }

  groupHardLlmCallLimit(context) {
    return positiveInteger(
      this.groupLlmLimits.get(context.groupId),
      context.largeGroup
        ? this.maxLargeGroupLlmCallsPerHour
        : this.maxGroupLlmCallsPerHour,
    );
  }

  groupLlmCallLimit(context) {
    return this.adaptiveGroupLimit(
      context.groupId,
      this.groupHardLlmCallLimit(context),
    );
  }

  groupHardLlmTokenLimit(context) {
    return positiveInteger(
      this.groupLlmTokenLimits.get(context.groupId),
      context.largeGroup
        ? this.maxLargeGroupLlmTokensPerDay
        : this.maxGroupLlmTokensPerDay,
    );
  }

  groupLlmTokenLimit(context) {
    return this.adaptiveGroupLimit(
      context.groupId,
      this.groupHardLlmTokenLimit(context),
    );
  }

  groupHardSearchLimit(context) {
    return positiveInteger(
      this.groupSearchLimits.get(context.groupId),
      context.largeGroup
        ? this.maxLargeGroupSearchCallsPerDay
        : this.maxGroupSearchCallsPerDay,
    );
  }

  groupSearchLimit(context) {
    return this.adaptiveGroupLimit(
      context.groupId,
      this.groupHardSearchLimit(context),
    );
  }

  isPassiveLlmCall(context, source) {
    const normalizedSource = String(source || context.source || '');
    return context.source === 'observed-message'
      || /(?:decision|gate|summary|active-image-triage)/.test(normalizedSource);
  }

  shouldRunSecondaryReview({ source, issues = [], model } = {}) {
    const normalizedSource = String(source ?? '').trim();
    const primarySource = SECONDARY_REVIEW_SOURCES.get(normalizedSource);
    const normalizedIssues = [...new Set(
      (Array.isArray(issues) ? issues : [])
        .map((issue) => String(issue ?? '').trim())
        .filter(Boolean),
    )];
    if (!primarySource
      || normalizedIssues.length === 0
      || normalizedIssues.some((issue) => !LOCALLY_REPAIRABLE_REVIEW_ISSUES.has(issue))) {
      return true;
    }

    const context = this.currentContext();
    const limitPercent = context.largeGroup
      ? this.largeGroupSecondaryReviewPercent
      : 100;
    if (!context.groupId || limitPercent >= 100) return true;

    const now = this.now();
    const dayStart = startOfShanghaiDay(now);
    const database = this.ensureOpen();
    const primaryCalls = Number(database.prepare(`
      SELECT COUNT(*) AS count
      FROM qq_usage_events
      WHERE kind = 'llm' AND allowed = 1
        AND group_id = ? AND source = ?
        AND created_at >= ? AND created_at < ?
    `).get(context.groupId, primarySource, dayStart, dayStart + DAY_MS).count);
    const reviewLimit = Math.ceil(primaryCalls * limitPercent / 100);
    const reviewCalls = Number(database.prepare(`
      SELECT COUNT(*) AS count
      FROM qq_usage_events
      WHERE kind = 'llm' AND allowed = 1
        AND group_id = ? AND source = ?
        AND created_at >= ? AND created_at < ?
    `).get(context.groupId, normalizedSource, dayStart, dayStart + DAY_MS).count);
    if (reviewCalls < reviewLimit) return true;

    const estimate = database.prepare(`
      SELECT
        ROUND(AVG(input_tokens)) AS inputTokens,
        ROUND(AVG(output_tokens)) AS outputTokens,
        ROUND(AVG(cached_input_tokens)) AS cachedInputTokens
      FROM (
        SELECT input_tokens, output_tokens, cached_input_tokens
        FROM qq_usage_events
        WHERE kind = 'llm' AND allowed = 1 AND succeeded = 1
          AND group_id = ? AND source = ?
          AND total_tokens > 0 AND created_at >= ?
        ORDER BY created_at DESC
        LIMIT 20
      )
    `).get(context.groupId, normalizedSource, now - 7 * DAY_MS);
    const inputTokens = usageNumber(estimate.inputTokens);
    const outputTokens = usageNumber(estimate.outputTokens);
    const cachedInputTokens = Math.min(
      inputTokens,
      usageNumber(estimate.cachedInputTokens),
    );
    const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
    const quotaTokens = uncachedInputTokens
      + outputTokens
      + Math.ceil(cachedInputTokens * this.cachedTokenWeightPercent / 100);
    database.prepare(`
      INSERT INTO qq_usage_events(
        created_at, group_id, user_id, message_type, kind, source, model,
        allowed, succeeded, input_tokens, output_tokens, total_tokens,
        cached_input_tokens, quota_tokens, large_group, limit_reason
      ) VALUES (?, ?, ?, ?, 'saving', ?, ?, 0, 1, ?, ?, ?, ?, ?, ?,
        'secondary-review-budget')
    `).run(
      now,
      context.groupId,
      context.userId,
      context.messageType,
      normalizedSource,
      String(model ?? '').trim(),
      inputTokens,
      outputTokens,
      inputTokens + outputTokens,
      cachedInputTokens,
      quotaTokens,
      context.largeGroup ? 1 : 0,
    );
    return false;
  }

  recordBlockedLlmCall(database, context, now, source, model, reason) {
    database.prepare(`
      INSERT INTO qq_usage_events(
        created_at, group_id, user_id, message_type, kind, source, model,
        allowed, succeeded, large_group, limit_reason
      ) VALUES (?, ?, ?, ?, 'llm', ?, ?, 0, 0, ?, ?)
    `).run(
      now,
      context.groupId,
      context.userId,
      context.messageType,
      String(source || context.source || 'llm'),
      String(model || '').trim(),
      context.largeGroup ? 1 : 0,
      reason,
    );
  }

  startLlmCall({ source, model } = {}) {
    const context = this.currentContext();
    const now = this.now();
    const database = this.ensureOpen();
    // These legacy per-group budgets protect metered API spending. Go has its
    // own account windows; keep its usage in reports without consuming this
    // budget or preventing a later official fallback.
    const go = modelChannel(String(model || '').trim())[0] === 'commandcode-go';
    const callLimit = this.groupLlmCallLimit(context);
    if (!go && context.groupId && callLimit > 0) {
      const used = Number(database.prepare(`
        SELECT COUNT(*) AS count
        FROM qq_usage_events
        WHERE kind = 'llm' AND allowed = 1
          AND model NOT GLOB 'commandcode-http/*'
          AND group_id = ? AND created_at >= ?
      `).get(context.groupId, now - HOUR_MS).count);
      if (used >= callLimit) {
        this.recordBlockedLlmCall(
          database,
          context,
          now,
          source,
          model,
          'hourly-calls',
        );
        throw new QqUsageLimitError(context.groupId, callLimit, 'llm-calls');
      }
    }
    const tokenLimit = this.groupLlmTokenLimit(context);
    if (!go && context.groupId && tokenLimit > 0) {
      const usedTokens = Number(database.prepare(`
        SELECT COALESCE(SUM(quota_tokens), 0) AS total
        FROM qq_usage_events
        WHERE kind = 'llm' AND allowed = 1
          AND model NOT GLOB 'commandcode-http/*'
          AND group_id = ? AND created_at >= ? AND created_at < ?
      `).get(
        context.groupId,
        startOfShanghaiDay(now),
        startOfShanghaiDay(now) + DAY_MS,
      ).total);
      const peakPassive = isDeepSeekPeakTime(now)
        && this.peakPassiveTokenBudgetPercent < this.passiveTokenBudgetPercent;
      const passiveLimit = Math.floor(
        tokenLimit * (peakPassive
          ? this.peakPassiveTokenBudgetPercent
          : this.passiveTokenBudgetPercent) / 100,
      );
      if (passiveLimit > 0
        && this.isPassiveLlmCall(context, source)
        && usedTokens >= passiveLimit) {
        this.recordBlockedLlmCall(
          database,
          context,
          now,
          source,
          model,
          peakPassive ? 'peak-passive-daily-tokens' : 'passive-daily-tokens',
        );
        throw new QqUsageLimitError(
          context.groupId,
          passiveLimit,
          'llm-passive-tokens',
        );
      }
      if (usedTokens >= tokenLimit) {
        this.recordBlockedLlmCall(
          database,
          context,
          now,
          source,
          model,
          'daily-tokens',
        );
        throw new QqUsageLimitError(context.groupId, tokenLimit, 'llm-tokens');
      }
    }
    const result = database.prepare(`
      INSERT INTO qq_usage_events(
        created_at, group_id, user_id, message_type, kind, source, model,
        allowed, succeeded, large_group
      ) VALUES (?, ?, ?, ?, 'llm', ?, ?, 1, 0, ?)
    `).run(
      now,
      context.groupId,
      context.userId,
      context.messageType,
      String(source || context.source || 'llm'),
      String(model || '').trim(),
      context.largeGroup ? 1 : 0,
    );
    this.tagCostClass(result.lastInsertRowid, source);
    this.prune(now);
    return Number(result.lastInsertRowid);
  }

  finishLlmCall(reservationId, { usage, succeeded = true } = {}) {
    if (!reservationId) return;
    this.costRevision = (this.costRevision || 0) + 1;
    const normalizedUsage = usage?.usage ?? usage ?? {};
    const inputTokens = usageNumber(
      normalizedUsage.prompt_tokens ?? normalizedUsage.input_tokens,
    );
    const outputTokens = usageNumber(
      normalizedUsage.completion_tokens ?? normalizedUsage.output_tokens,
    );
    const totalTokens = usageNumber(
      normalizedUsage.total_tokens,
    ) || inputTokens + outputTokens;
    const cachedInputTokens = Math.min(inputTokens, usageNumber(
      normalizedUsage.prompt_cache_hit_tokens
        ?? normalizedUsage.prompt_tokens_details?.cached_tokens
        ?? normalizedUsage.input_tokens_details?.cached_tokens
        ?? normalizedUsage.cached_tokens,
    ));
    const explicitlyUncachedInputTokens = usageNumber(
      normalizedUsage.prompt_cache_miss_tokens,
    );
    const uncachedInputTokens = explicitlyUncachedInputTokens > 0
      ? explicitlyUncachedInputTokens
      : Math.max(0, inputTokens - cachedInputTokens);
    const quotaTokens = uncachedInputTokens
      + outputTokens
      + Math.ceil(cachedInputTokens * this.cachedTokenWeightPercent / 100);
    this.ensureOpen().prepare(`
      UPDATE qq_usage_events
      SET succeeded = ?, input_tokens = ?, output_tokens = ?, total_tokens = ?,
          cached_input_tokens = ?, quota_tokens = ?
      WHERE id = ? AND kind = 'llm'
    `).run(
      succeeded ? 1 : 0,
      inputTokens,
      outputTokens,
      totalTokens,
      cachedInputTokens,
      quotaTokens,
      reservationId,
    );
  }

  recordJevUsage({
    source,
    model,
    usage,
    succeeded = true,
    latencyMs = 0,
    error = '',
    status = 0,
  } = {}) {
    const context = this.currentContext();
    const normalizedUsage = usage?.usage ?? usage ?? {};
    const inputTokens = usageNumber(
      normalizedUsage.input_tokens ?? normalizedUsage.prompt_tokens,
    );
    const outputTokens = usageNumber(
      normalizedUsage.output_tokens ?? normalizedUsage.completion_tokens,
    );
    const totalTokens = usageNumber(normalizedUsage.total_tokens)
      || inputTokens + outputTokens;
    const cachedInputTokens = Math.min(inputTokens, jevUsageCachedInputTokens(normalizedUsage));
    const rowCost = calculateJevRowCost({
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens,
    }, this.jevPricing);
    const normalizedError = String(error ?? '').trim().slice(0, 300);
    const result = this.ensureOpen().prepare(`
      INSERT INTO qq_usage_events(
        created_at, group_id, user_id, message_type, kind, source, model,
        provider, allowed, succeeded, input_tokens, output_tokens, total_tokens,
        cached_input_tokens, estimated_cost_usd, estimated_cost_cny, input_price_usd_per_million,
        usd_to_cny, latency_ms, error_status, large_group, limit_reason
      ) VALUES (?, ?, ?, ?, 'jev', ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      this.now(),
      context.groupId,
      context.userId,
      context.messageType,
      String(source || context.source || 'jev-atmosphere'),
      String(model || '').trim(),
      this.jevPricing.provider,
      succeeded ? 1 : 0,
      inputTokens,
      outputTokens,
      totalTokens,
      cachedInputTokens,
      0,
      rowCost.estimatedCostCny,
      0,
      0,
      usageNumber(latencyMs),
      Number.isInteger(Number(status)) ? Number(status) : 0,
      context.largeGroup ? 1 : 0,
      normalizedError,
    );
    this.tagCostClass(result.lastInsertRowid, source);
    this.prune();
  }

  startSearchCall({ source, provider = '', searchType = '', requestedResults = 0, keyNumber = 0 } = {}) {
    const context = this.currentContext();
    const now = this.now();
    const database = this.ensureOpen();
    // This reservation is made immediately before the provider request. A
    // cache hit never reaches this method and is recorded separately, so the
    // daily quota is strictly a quota for real upstream Search API calls.
    const limit = this.groupSearchLimit(context);
    if (context.groupId && limit > 0) {
      const used = Number(database.prepare(`
        SELECT COUNT(*) AS count
        FROM qq_usage_events
        WHERE kind = 'search' AND allowed = 1 AND search_cache = 0
          AND group_id = ? AND created_at >= ? AND created_at < ?
      `).get(
        context.groupId,
        startOfShanghaiDay(now),
        startOfShanghaiDay(now) + DAY_MS,
      ).count);
      if (used >= limit) {
        database.prepare(`
          INSERT INTO qq_usage_events(
            created_at, group_id, user_id, message_type, kind, source,
            allowed, succeeded, large_group, limit_reason
          ) VALUES (?, ?, ?, ?, 'search', ?, 0, 0, ?, 'daily-searches')
        `).run(
          now,
          context.groupId,
          context.userId,
          context.messageType,
          String(source || context.source || 'search'),
          context.largeGroup ? 1 : 0,
        );
        throw new QqUsageLimitError(context.groupId, limit, 'search-calls');
      }
    }
    const result = database.prepare(`
      INSERT INTO qq_usage_events(
        created_at, group_id, user_id, message_type, kind, source,
        succeeded, search_results, search_cache, large_group
      ) VALUES (?, ?, ?, ?, 'search', ?, 0, 0, 0, ?)
    `).run(
      now,
      context.groupId,
      context.userId,
      context.messageType,
      String(source || context.source || 'search'),
      context.largeGroup ? 1 : 0,
    );
    database.prepare(`UPDATE qq_usage_events SET provider = ?, search_type = ?,
      search_requested_results = ?, usd_to_cny = ?, search_billing_status = 'pending',
      search_price_version = ?, search_key_number = ? WHERE id = ?`).run(provider, searchType,
      usageNumber(requestedResults), this.searchUsdToCny, EXA_PRICE_VERSION,
      usageNumber(keyNumber), result.lastInsertRowid);
    this.tagCostClass(result.lastInsertRowid, source);
    return Number(result.lastInsertRowid);
  }

  finishSearchCall(reservationId, { resultCount, succeeded = true, costDollars, errorStatus = 0 } = {}) {
    if (!reservationId) return;
    this.costRevision = (this.costRevision || 0) + 1;
    const database = this.ensureOpen();
    const row = database.prepare(`SELECT provider, search_type AS searchType,
      search_requested_results AS requestedResults, usd_to_cny AS usdToCny
      FROM qq_usage_events WHERE id = ? AND kind = 'search'`).get(reservationId);
    if (!row) return;
    const charge = searchCharge({ ...row, succeeded, costDollars }, row.usdToCny);
    database.prepare(`UPDATE qq_usage_events SET succeeded = ?, search_results = ?,
      estimated_cost_usd = ?, estimated_cost_cny = ?, search_billing_status = ?, error_status = ?
      WHERE id = ? AND kind = 'search'`).run(succeeded ? 1 : 0, usageNumber(resultCount),
      charge.usd, charge.cny, charge.status, usageNumber(errorStatus), reservationId);
  }

  recordSearchCacheHit({ source, resultCount } = {}) {
    const context = this.currentContext();
    this.ensureOpen().prepare(`
      INSERT INTO qq_usage_events(
        created_at, group_id, user_id, message_type, kind, source,
        succeeded, search_results, search_cache, large_group
      ) VALUES (?, ?, ?, ?, 'search', ?, 1, ?, 1, ?)
    `).run(
      this.now(),
      context.groupId,
      context.userId,
      context.messageType,
      String(source || context.source || 'search'),
      usageNumber(resultCount),
      context.largeGroup ? 1 : 0,
    );
  }

  getJevUsage({ startAt, endAt } = {}) {
    const now = this.now();
    const start = Number.isFinite(Number(startAt))
      ? Number(startAt)
      : startOfShanghaiDay(now);
    const end = Number.isFinite(Number(endAt)) ? Number(endAt) : now + 1;
    const rows = this.ensureOpen().prepare(`
      SELECT
        group_id AS groupId,
        source,
        model,
        succeeded,
        input_tokens AS inputTokens,
        cached_input_tokens AS cachedInputTokens,
        output_tokens AS outputTokens,
        total_tokens AS totalTokens,
        estimated_cost_usd AS estimatedCostUsd,
        estimated_cost_cny AS estimatedCostCny,
        input_price_usd_per_million AS inputPriceUsdPerMillion,
        latency_ms AS latencyMs
      FROM qq_usage_events
      WHERE kind = 'jev' AND created_at >= ? AND created_at < ?
    `).all(start, end);
    return {
      startAt: start,
      endAt: end,
      pricing: {
        provider: this.jevPricing.provider,
        model: this.jevPricing.model,
        region: this.jevPricing.region,
        currency: 'CNY',
        priceUnitTokens: PRICE_UNIT_TOKENS,
        thresholdTokens: this.jevPricing.thresholdTokens,
        inputPriceCnyPerMillion: this.jevPricing.short.input,
        cachedInputPriceCnyPerMillion: this.jevPricing.short.cachedInput,
        outputPriceCnyPerMillion: this.jevPricing.short.output,
        longContextInputPriceCnyPerMillion: this.jevPricing.long.input,
        longContextCachedInputPriceCnyPerMillion: this.jevPricing.long.cachedInput,
        longContextOutputPriceCnyPerMillion: this.jevPricing.long.output,
        priceSourceUrl: this.jevPricing.priceSourceUrl,
        checkedAt: this.jevPricing.checkedAt,
      },
      ...calculateJevCosts(rows, this.jevPricing).total,
    };
  }

  getReport({ startAt, endAt, limit = 20, allGroups = false, exaKeyStatus = null } = {}) {
    const now = this.now();
    const start = Number.isFinite(Number(startAt)) ? Number(startAt) : now - 24 * HOUR_MS;
    const end = Number.isFinite(Number(endAt)) ? Number(endAt) : now + 1;
    const rowLimit = allGroups ? Infinity : Math.min(100, Math.max(1, positiveInteger(limit, 20)));
    const database = this.ensureOpen();
    this.prune(now);
    const availability = database.prepare(`
      SELECT MIN(created_at) AS firstAt
      FROM qq_usage_events
    `).get();
    const costRows = database.prepare(`
      SELECT
        source,
        group_id AS groupId,
        created_at AS createdAt,
        model, succeeded, total_tokens AS totalTokens,
        input_tokens AS inputTokens,
        cached_input_tokens AS cachedInputTokens,
        output_tokens AS outputTokens
      FROM qq_usage_events
      WHERE kind = 'llm' AND allowed = 1
        AND created_at >= ? AND created_at < ?
    `).all(start, end);
    const costs = calculateDeepSeekCosts(costRows);
    const searchRows = database.prepare(`SELECT group_id AS groupId, source,
      estimated_cost_usd AS estimatedCostUsd, estimated_cost_cny AS estimatedCostCny,
      usd_to_cny AS usdToCny, search_billing_status AS searchBillingStatus
      FROM qq_usage_events WHERE kind = 'search' AND allowed = 1 AND search_cache = 0
      AND created_at >= ? AND created_at < ?`).all(start, end);
    const searchCosts = calculateSearchCosts(searchRows);
    const searchBySource = calculateSearchCosts(searchRows.map(r => ({ ...r, groupId: r.source }))).byGroup;
    const jevRows = database.prepare(`
      SELECT
        group_id AS groupId,
        source,
        model,
        succeeded,
        input_tokens AS inputTokens,
        cached_input_tokens AS cachedInputTokens,
        output_tokens AS outputTokens,
        total_tokens AS totalTokens,
        estimated_cost_usd AS estimatedCostUsd,
        estimated_cost_cny AS estimatedCostCny,
        input_price_usd_per_million AS inputPriceUsdPerMillion,
        latency_ms AS latencyMs
      FROM qq_usage_events
      WHERE kind = 'jev'
        AND created_at >= ? AND created_at < ?
    `).all(start, end);
    const jevCosts = calculateJevCosts(jevRows, this.jevPricing);
    const modelChannels = calculateModelChannels(costRows, jevRows, this.jevPricing);
    const savingCostRows = database.prepare(`
      SELECT
        group_id AS groupId,
        created_at AS createdAt,
        model,
        input_tokens AS inputTokens,
        cached_input_tokens AS cachedInputTokens,
        output_tokens AS outputTokens
      FROM qq_usage_events
      WHERE kind = 'saving'
        AND created_at >= ? AND created_at < ?
    `).all(start, end);
    const savingCosts = calculateDeepSeekCosts(savingCostRows);
    const privateUsageRow = database.prepare(`
      SELECT
        SUM(CASE WHEN kind = 'request' THEN 1 ELSE 0 END) AS requests,
        SUM(CASE WHEN kind = 'llm' AND allowed = 0 THEN 1 ELSE 0 END) AS blockedLlmCalls,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 THEN 1 ELSE 0 END) AS llmCalls,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 AND succeeded = 0 THEN 1 ELSE 0 END) AS llmErrors,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 AND source IN
          ('conversation-reply', 'active-reply') THEN 1 ELSE 0 END) AS primaryReplyCalls,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 AND source IN
          ('conversation-reply-review', 'active-reply-review') THEN 1 ELSE 0 END)
          AS secondaryReviewCalls,
        SUM(CASE WHEN kind = 'saving' AND limit_reason =
          'secondary-review-budget' THEN 1 ELSE 0 END) AS skippedSecondaryReviews,
        COALESCE(SUM(CASE WHEN kind = 'saving' THEN total_tokens ELSE 0 END), 0)
          AS estimatedSavedTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN input_tokens ELSE 0 END), 0) AS inputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN output_tokens ELSE 0 END), 0) AS outputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN total_tokens ELSE 0 END), 0) AS totalTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN cached_input_tokens ELSE 0 END), 0)
          AS cachedInputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN quota_tokens ELSE 0 END), 0) AS quotaTokens,
        SUM(CASE WHEN kind = 'search' AND allowed = 0 THEN 1 ELSE 0 END) AS blockedSearchCalls,
        SUM(CASE WHEN kind = 'search' AND allowed = 1 AND search_cache = 0 THEN 1 ELSE 0 END)
          AS searchCalls,
        SUM(CASE WHEN kind = 'search' AND search_cache = 1 THEN 1 ELSE 0 END) AS searchCacheHits
      FROM qq_usage_events
      WHERE group_id = '' AND created_at >= ? AND created_at < ?
    `).get(start, end);
    const privateCost = costs.byGroup.get('') ?? serializeCostSummary(
      emptyCostSummary(),
    );
    const privateUsage = {
      modelChannels: modelChannels.byGroup.get('') || [],
      ...privateCost,
      ...(searchCosts.byGroup.get('') ?? emptySearchCosts()),
      ...(jevCosts.byGroup.get('') ?? serializeJevCostSummary(emptyJevCostSummary())),
      estimatedSavedCostCny: savingCosts.byGroup.get('')?.estimatedCostCny ?? 0,
      requests: Number(privateUsageRow.requests || 0),
      blockedLlmCalls: Number(privateUsageRow.blockedLlmCalls || 0),
      llmCalls: Number(privateUsageRow.llmCalls || 0),
      llmErrors: Number(privateUsageRow.llmErrors || 0),
      primaryReplyCalls: Number(privateUsageRow.primaryReplyCalls || 0),
      secondaryReviewCalls: Number(privateUsageRow.secondaryReviewCalls || 0),
      skippedSecondaryReviews: Number(privateUsageRow.skippedSecondaryReviews || 0),
      estimatedSavedTokens: Number(privateUsageRow.estimatedSavedTokens || 0),
      inputTokens: Number(privateUsageRow.inputTokens || 0),
      outputTokens: Number(privateUsageRow.outputTokens || 0),
      totalTokens: Number(privateUsageRow.totalTokens || 0),
      cachedInputTokens: Number(privateUsageRow.cachedInputTokens || 0),
      quotaTokens: Number(privateUsageRow.quotaTokens || 0),
      blockedSearchCalls: Number(privateUsageRow.blockedSearchCalls || 0),
      searchCalls: Number(privateUsageRow.searchCalls || 0),
      searchCacheHits: Number(privateUsageRow.searchCacheHits || 0),
    };
    const groups = database.prepare(`
      SELECT
        group_id AS groupId,
        MAX(large_group) AS largeGroup,
        SUM(CASE WHEN kind = 'request' THEN 1 ELSE 0 END) AS requests,
        SUM(CASE WHEN kind = 'llm' AND allowed = 0 THEN 1 ELSE 0 END) AS blockedLlmCalls,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 THEN 1 ELSE 0 END) AS llmCalls,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 AND succeeded = 0 THEN 1 ELSE 0 END) AS llmErrors,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 AND source IN
          ('conversation-reply', 'active-reply') THEN 1 ELSE 0 END) AS primaryReplyCalls,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 AND source IN
          ('conversation-reply-review', 'active-reply-review') THEN 1 ELSE 0 END)
          AS secondaryReviewCalls,
        SUM(CASE WHEN kind = 'saving' AND limit_reason =
          'secondary-review-budget' THEN 1 ELSE 0 END) AS skippedSecondaryReviews,
        COALESCE(SUM(CASE WHEN kind = 'saving' THEN total_tokens ELSE 0 END), 0)
          AS estimatedSavedTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN input_tokens ELSE 0 END), 0) AS inputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN output_tokens ELSE 0 END), 0) AS outputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN total_tokens ELSE 0 END), 0) AS totalTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN cached_input_tokens ELSE 0 END), 0) AS cachedInputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN quota_tokens ELSE 0 END), 0) AS quotaTokens,
        SUM(CASE WHEN kind = 'search' AND allowed = 0 THEN 1 ELSE 0 END) AS blockedSearchCalls,
        SUM(CASE WHEN kind = 'search' AND allowed = 1 AND search_cache = 0 THEN 1 ELSE 0 END) AS searchCalls,
        SUM(CASE WHEN kind = 'search' AND search_cache = 1 THEN 1 ELSE 0 END) AS searchCacheHits,
        MAX(created_at) AS lastAt
      FROM qq_usage_events
      WHERE group_id <> '' AND created_at >= ? AND created_at < ?
      GROUP BY group_id
    `).all(start, end).map((row) => {
      const groupContext = {
        groupId: row.groupId,
        largeGroup: Boolean(row.largeGroup),
      };
      const activity = this.getGroupActivityProfile(row.groupId, now);
      const cost = costs.byGroup.get(row.groupId) ?? serializeCostSummary(
        emptyCostSummary(),
      );
      const jevCost = jevCosts.byGroup.get(row.groupId)
        ?? serializeJevCostSummary(emptyJevCostSummary());
      const savingCost = savingCosts.byGroup.get(row.groupId)
        ?? serializeCostSummary(emptyCostSummary());
      return {
        ...groupContext,
        modelChannels: modelChannels.byGroup.get(row.groupId) || [],
        ...cost,
        ...jevCost,
        ...(searchCosts.byGroup.get(row.groupId) ?? emptySearchCosts()),
        combinedEstimatedCostCny: cost.estimatedCostCny + jevCost.jevEstimatedCostCny
          + (searchCosts.byGroup.get(row.groupId)?.searchEstimatedCostCny ?? 0),
        estimatedSavedCostCny: savingCost.estimatedCostCny,
        activityTier: activity.tier,
        activityLimitPercent: activity.limitPercent,
        activityMessagesPerDay: activity.messagesPerDay,
        activityUsersPerDay: activity.activeUsersPerDay,
        activityLookbackDays: activity.lookbackDays,
        llmCallHardLimitPerHour: this.groupHardLlmCallLimit(groupContext) || null,
        llmCallLimitPerHour: this.groupLlmCallLimit(groupContext) || null,
        llmTokenHardLimitPerDay: this.groupHardLlmTokenLimit(groupContext) || null,
        llmTokenLimitPerDay: this.groupLlmTokenLimit(groupContext) || null,
        requests: Number(row.requests || 0),
        blockedLlmCalls: Number(row.blockedLlmCalls || 0),
        llmCalls: Number(row.llmCalls || 0),
        llmErrors: Number(row.llmErrors || 0),
        primaryReplyCalls: Number(row.primaryReplyCalls || 0),
        secondaryReviewCalls: Number(row.secondaryReviewCalls || 0),
        skippedSecondaryReviews: Number(row.skippedSecondaryReviews || 0),
        estimatedSavedTokens: Number(row.estimatedSavedTokens || 0),
        inputTokens: Number(row.inputTokens || 0),
        outputTokens: Number(row.outputTokens || 0),
        totalTokens: Number(row.totalTokens || 0),
        cachedInputTokens: Number(row.cachedInputTokens || 0),
        quotaTokens: Number(row.quotaTokens || 0),
        searchCallHardLimitPerDay: this.groupHardSearchLimit(groupContext) || null,
        searchCallLimitPerDay: this.groupSearchLimit(groupContext) || null,
        blockedSearchCalls: Number(row.blockedSearchCalls || 0),
        searchCalls: Number(row.searchCalls || 0),
        searchCacheHits: Number(row.searchCacheHits || 0),
        lastAt: Number(row.lastAt || 0),
      };
    }).sort((left, right) => (
      right.combinedEstimatedCostCny - left.combinedEstimatedCostCny
      || right.jevEstimatedCostUsd - left.jevEstimatedCostUsd
      || right.totalTokens - left.totalTokens
      || right.llmCalls - left.llmCalls
      || left.groupId.localeCompare(right.groupId)
    )).slice(0, rowLimit);
    const totals = database.prepare(`
      SELECT
        SUM(CASE WHEN kind = 'request' THEN 1 ELSE 0 END) AS requests,
        SUM(CASE WHEN kind = 'llm' AND allowed = 0 THEN 1 ELSE 0 END) AS blockedLlmCalls,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 THEN 1 ELSE 0 END) AS llmCalls,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 AND source IN
          ('conversation-reply', 'active-reply') THEN 1 ELSE 0 END) AS primaryReplyCalls,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 AND source IN
          ('conversation-reply-review', 'active-reply-review') THEN 1 ELSE 0 END)
          AS secondaryReviewCalls,
        SUM(CASE WHEN kind = 'saving' AND limit_reason =
          'secondary-review-budget' THEN 1 ELSE 0 END) AS skippedSecondaryReviews,
        COALESCE(SUM(CASE WHEN kind = 'saving' THEN total_tokens ELSE 0 END), 0)
          AS estimatedSavedTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN input_tokens ELSE 0 END), 0) AS inputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN output_tokens ELSE 0 END), 0) AS outputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN total_tokens ELSE 0 END), 0) AS totalTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN cached_input_tokens ELSE 0 END), 0) AS cachedInputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN quota_tokens ELSE 0 END), 0) AS quotaTokens,
        SUM(CASE WHEN kind = 'search' AND allowed = 0 THEN 1 ELSE 0 END) AS blockedSearchCalls,
        SUM(CASE WHEN kind = 'search' AND allowed = 1 AND search_cache = 0 THEN 1 ELSE 0 END) AS searchCalls,
        SUM(CASE WHEN kind = 'search' AND search_cache = 1 THEN 1 ELSE 0 END) AS searchCacheHits
      FROM qq_usage_events
      WHERE created_at >= ? AND created_at < ?
    `).get(start, end);
    const sources = database.prepare(`
      SELECT
        source,
        SUM(CASE WHEN kind = 'llm' AND allowed = 1 THEN 1 ELSE 0 END) AS llmCalls,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN input_tokens ELSE 0 END), 0)
          AS inputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN cached_input_tokens ELSE 0 END), 0)
          AS cachedInputTokens,
        COALESCE(SUM(CASE WHEN kind = 'llm' THEN total_tokens ELSE 0 END), 0) AS totalTokens,
        SUM(CASE WHEN kind = 'search' AND allowed = 1 AND search_cache = 0 THEN 1 ELSE 0 END) AS searchCalls
      FROM qq_usage_events
      WHERE created_at >= ? AND created_at < ?
        AND kind IN ('llm', 'search', 'jev')
      GROUP BY source
      ORDER BY totalTokens DESC, llmCalls DESC, searchCalls DESC, source ASC
    `).all(start, end).map((row) => ({
      source: row.source,
      modelChannels: modelChannels.bySource.get(row.source) || [],
      llmCalls: Number(row.llmCalls || 0),
      inputTokens: Number(row.inputTokens || 0),
      cachedInputTokens: Number(row.cachedInputTokens || 0),
      totalTokens: Number(row.totalTokens || 0),
      searchCalls: Number(row.searchCalls || 0),
      ...(costs.bySource.get(row.source) ?? serializeCostSummary(emptyCostSummary())),
      ...(searchBySource.get(row.source) ?? emptySearchCosts()),
      ...(jevCosts.bySource.get(String(row.source ?? '').trim())
        ?? serializeJevCostSummary(emptyJevCostSummary())),
    }));
    const jevTotals = jevCosts.total;
    const category = source => {
      // These are internal stage identifiers, never natural-language routing.
      if (source.startsWith('evaluation/')) return ['evaluation', '调试验收'];
      if (['tieba-style-extract','tieba-style-review','tieba-style-blind-review','tieba-style-evidence-repair'].includes(source)) return ['tieba', '贴吧学习与审核'];
      if (source.startsWith('meme-research-') || source.startsWith('web-meme-learning-')) return ['research', '梗研究与续查'];
      if (source.startsWith('video-learning-')) return ['video', '视频学习与每日补课'];
      if (source.startsWith('longtu-semantic-') || source.startsWith('meme-recall') || ['tieba-style-recall','tieba-style-select','association-transfer'].includes(source)) return ['retrieval', '梗与风格召回、选图'];
      if (source.startsWith('web-search-') || source.startsWith('knowledge-') || source.startsWith('roco-')) return ['knowledge', '知识问答与联网检索'];
      return ['chat', '聊天、上下文与其他'];
    };
    const purposes = new Map();
    for (const source of sources) {
      const [id, label] = category(source.source);
      const item = purposes.get(id) ?? { id, label, modelCostCny: 0, searchCostCny: 0, totalCostCny: 0,
        llmCalls: 0, searchCalls: 0, tokens: 0, unpricedCalls: 0, sources: [], modelChannelCalls: {} };
      for (const channel of source.modelChannels) {
        item.modelChannelCalls[channel.id] = (item.modelChannelCalls[channel.id] || 0) + channel.calls;
      }
      item.modelCostCny += source.estimatedCostCny + source.jevEstimatedCostCny;
      item.searchCostCny += source.searchEstimatedCostCny;
      item.totalCostCny = item.modelCostCny + item.searchCostCny;
      item.llmCalls += source.llmCalls + source.jevCalls;
      item.searchCalls += source.searchCalls;
      item.tokens += source.totalTokens + source.jevTotalTokens;
      item.unpricedCalls += source.unpricedCalls + source.jevUnpricedCalls + source.searchUnpricedCalls + source.searchUnknownCalls;
      item.sources.push(source.source);
      purposes.set(id, item);
    }
    return {
      startAt: start,
      endAt: end,
      modelChannels: modelChannels.total,
      dataAvailableFrom: availability.firstAt === null
        ? null
        : Number(availability.firstAt),
      pricing: {
        provider: 'deepseek',
        currency: 'CNY',
        priceUnitTokens: PRICE_UNIT_TOKENS,
        sourceUrl: DEEPSEEK_PRICING_SOURCE,
        checkedAt: DEEPSEEK_PRICING_CHECKED_AT,
        peakTimezone: 'Asia/Shanghai',
        peakPeriods: '工作日 09:00-12:00、14:00-18:00',
        ...costs.total,
        jev: {
          provider: this.jevPricing.provider,
          model: this.jevPricing.model,
          region: this.jevPricing.region,
          currency: 'CNY',
          priceUnitTokens: PRICE_UNIT_TOKENS,
          thresholdTokens: this.jevPricing.thresholdTokens,
          inputPriceCnyPerMillion: this.jevPricing.short.input,
          cachedInputPriceCnyPerMillion: this.jevPricing.short.cachedInput,
          outputPriceCnyPerMillion: this.jevPricing.short.output,
          longContextInputPriceCnyPerMillion: this.jevPricing.long.input,
          longContextCachedInputPriceCnyPerMillion: this.jevPricing.long.cachedInput,
          longContextOutputPriceCnyPerMillion: this.jevPricing.long.output,
          priceSourceUrl: this.jevPricing.priceSourceUrl,
          checkedAt: this.jevPricing.checkedAt,
          ...jevTotals,
        },
        search: {
          ...searchCosts.total, priceSourceUrl: EXA_PRICE_SOURCE,
          checkedAt: EXA_PRICE_VERSION, configuredUsdToCny: this.searchUsdToCny,
        },
        combined: {
          currency: 'CNY',
          deepseekEstimatedCostCny: costs.total.estimatedCostCny,
          jevEstimatedCostCny: jevTotals.jevEstimatedCostCny,
          searchEstimatedCostCny: searchCosts.total.searchEstimatedCostCny,
          estimatedCostCny: costs.total.estimatedCostCny + jevTotals.jevEstimatedCostCny
            + searchCosts.total.searchEstimatedCostCny,
        },
      },
      adaptiveLimitsEnabled: this.adaptiveLimitsEnabled,
      activityLookbackDays: this.activityLookbackDays,
      activityMessageThresholds: this.activityMessageThresholds,
      activityUserThresholds: this.activityUserThresholds,
      activityLimitPercentages: this.activityLimitPercentages,
      groupLlmLimitPerHour: this.maxGroupLlmCallsPerHour || null,
      largeGroupLlmLimitPerHour: this.maxLargeGroupLlmCallsPerHour || null,
      groupLlmTokenLimitPerDay: this.maxGroupLlmTokensPerDay || null,
      largeGroupLlmTokenLimitPerDay: this.maxLargeGroupLlmTokensPerDay || null,
      cachedTokenWeightPercent: this.cachedTokenWeightPercent,
      passiveTokenBudgetPercent: this.passiveTokenBudgetPercent,
      peakPassiveTokenBudgetPercent: this.peakPassiveTokenBudgetPercent,
      largeGroupSecondaryReviewPercent: this.largeGroupSecondaryReviewPercent,
      groupSearchLimitPerDay: this.maxGroupSearchCallsPerDay || null,
      largeGroupSearchLimitPerDay: this.maxLargeGroupSearchCallsPerDay || null,
      groups,
      privateUsage,
      sources,
      costBudget: this.costControl.status(Math.min(now, end - 1)),
      costBreakdown: { basis: 'recorded-usage', includesBackground: true, includesSearch: true,
        totalCostCny: costs.total.estimatedCostCny + jevTotals.jevEstimatedCostCny + searchCosts.total.searchEstimatedCostCny,
        items: [...purposes.values()].sort((a, b) => b.totalCostCny - a.totalCostCny),
        note: '含后台无群号任务与已接入记账的验收。按实际 token 和搜索调用估算；平台未对账、外部未记账调用不在此表，未知费用单列。' },
      totals: {
        requests: Number(totals.requests || 0),
        blockedLlmCalls: Number(totals.blockedLlmCalls || 0),
        llmCalls: Number(totals.llmCalls || 0),
        primaryReplyCalls: Number(totals.primaryReplyCalls || 0),
        secondaryReviewCalls: Number(totals.secondaryReviewCalls || 0),
        skippedSecondaryReviews: Number(totals.skippedSecondaryReviews || 0),
        estimatedSavedTokens: Number(totals.estimatedSavedTokens || 0),
        estimatedSavedCostCny: savingCosts.total.estimatedCostCny,
        inputTokens: Number(totals.inputTokens || 0),
        outputTokens: Number(totals.outputTokens || 0),
        totalTokens: Number(totals.totalTokens || 0),
        cachedInputTokens: Number(totals.cachedInputTokens || 0),
        quotaTokens: Number(totals.quotaTokens || 0),
        blockedSearchCalls: Number(totals.blockedSearchCalls || 0),
        searchCalls: Number(totals.searchCalls || 0),
        searchCacheHits: Number(totals.searchCacheHits || 0),
        ...jevTotals,
      },
      exaKeys: this.getExaKeyReport({ now, status: exaKeyStatus }),
    };
  }

  /**
   * Per-key Exa balance. Exa has no balance API for normal keys, so it is
   * estimated from what this bot recorded. Each month Exa spends the free
   * monthly credit first (reset on the 1st, taken as 00:00 UTC), then the
   * key's one-time bonus. Monthly spend is copied into qq_exa_key_months,
   * which pruning does not touch, so bonus use is counted across months. A
   * 402 on the key's latest call means it is out regardless of the estimate.
   */
  getExaKeyReport({ now = this.now(), status = null } = {}) {
    const date = new Date(now);
    const periodStartAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    const resetAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    const previousStartAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1);
    const monthKey = (at) => new Date(at).toISOString().slice(0, 7);
    const database = this.ensureOpen();
    const monthlySpend = database.prepare(`
      SELECT search_key_number AS keyNumber, COUNT(*) AS calls,
        SUM(estimated_cost_usd) AS spentUsd
      FROM qq_usage_events
      WHERE kind = 'search' AND allowed = 1 AND search_cache = 0 AND provider = 'exa'
        AND created_at >= ? AND created_at < ?
      GROUP BY search_key_number
    `);
    const saveMonth = database.prepare(`
      INSERT INTO qq_exa_key_months (key_number, month, spent_usd, calls)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (key_number, month) DO UPDATE SET spent_usd = excluded.spent_usd, calls = excluded.calls
    `);
    // The previous month stays within retention for a few days into the new
    // month, so its final total is saved before the raw rows are pruned.
    for (const [from, to] of [[previousStartAt, periodStartAt], [periodStartAt, resetAt]]) {
      for (const row of monthlySpend.all(from, to)) {
        if (Number(row.keyNumber) > 0) {
          saveMonth.run(Number(row.keyNumber), monthKey(from), Number(row.spentUsd || 0), Number(row.calls || 0));
        }
      }
    }
    const currentRows = monthlySpend.all(periodStartAt, resetAt);
    const spendByKey = new Map(currentRows.map((row) => [Number(row.keyNumber), row]));
    const pastMonths = database.prepare(`
      SELECT month, spent_usd AS spentUsd FROM qq_exa_key_months
      WHERE key_number = ? AND month >= ? AND month < ?
    `);
    const latestStatus = database.prepare(`
      SELECT error_status AS errorStatus FROM qq_usage_events
      WHERE kind = 'search' AND provider = 'exa' AND search_key_number = ?
        AND created_at >= ? AND created_at < ?
      ORDER BY id DESC LIMIT 1
    `);
    const liveKeys = new Map((status?.keys ?? []).map((key) => [Number(key.number), key]));
    const configured = Math.max(
      Number(status?.configured) || 0,
      this.exaKeyLabels.length,
      ...currentRows.map((row) => Number(row.keyNumber) || 0),
    );
    const amount = (list, index, fallback) => {
      const value = Number(list[index]);
      return Number.isFinite(value) && value >= 0 ? value : fallback;
    };
    const round = (value) => Number(Math.max(0, value).toFixed(6));
    const currentMonth = monthKey(periodStartAt);
    const keys = Array.from({ length: configured }, (_, index) => {
      const number = index + 1;
      const spend = spendByKey.get(number);
      const spentUsd = Number(spend?.spentUsd || 0);
      const monthlyUsd = amount(this.exaKeyMonthlyUsd, index, 10);
      const bonusUsd = amount(this.exaKeyBonusUsd, index, 0);
      const bonusUsedBefore = pastMonths.all(number, this.exaKeyBonusSince || '0000-00', currentMonth)
        .reduce((sum, row) => sum + Math.max(0, Number(row.spentUsd || 0) - monthlyUsd), 0);
      const bonusLeftAtMonthStart = Math.max(0, bonusUsd - bonusUsedBefore);
      const monthlyRemainingUsd = Math.max(0, monthlyUsd - spentUsd);
      const bonusRemainingUsd = Math.max(0, bonusLeftAtMonthStart - Math.max(0, spentUsd - monthlyUsd));
      const live = liveKeys.get(number);
      const exhausted = live?.state === 'credits-exhausted'
        || Number(latestStatus.get(number, periodStartAt, resetAt)?.errorStatus) === 402;
      return {
        number,
        label: String(this.exaKeyLabels[index] ?? '').trim() || `Key ${number}`,
        budgetUsd: round(monthlyUsd + bonusLeftAtMonthStart),
        monthlyUsd: round(monthlyUsd),
        bonusUsd: round(bonusLeftAtMonthStart),
        spentUsd: round(spentUsd),
        monthlyRemainingUsd: exhausted ? 0 : round(monthlyRemainingUsd),
        bonusRemainingUsd: exhausted ? 0 : round(bonusRemainingUsd),
        remainingUsd: exhausted ? 0 : round(monthlyRemainingUsd + bonusRemainingUsd),
        calls: Number(spend?.calls || 0),
        state: exhausted ? 'exhausted' : (live?.state && live.state !== 'available' ? live.state : 'available'),
        current: Number(status?.preferredKey) === number,
      };
    });
    const unattributed = spendByKey.get(0);
    return {
      periodStartAt,
      resetAt,
      keys,
      unattributedCalls: Number(unattributed?.calls || 0),
      unattributedSpentUsd: round(Number(unattributed?.spentUsd || 0)),
    };
  }

  close() {
    this.database?.close();
    this.database = null;
    this.activityProfileCache.clear();
  }
}
