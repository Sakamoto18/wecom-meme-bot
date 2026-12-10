import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { normalizeQuota, fetchAccountQuota, createQuotaCache, quotaCooldown } from '../services/commandcode-http-adapter/quota.mjs';
import { HttpAdapterError, MODEL } from '../services/commandcode-http-adapter/protocol.mjs';
import { createHttpAdapter } from '../services/commandcode-http-adapter/server.mjs';
import { createCommandCodeQuotaReader } from '../src/commandcode-quota.js';
import { createQqApiServer } from '../src/qq-api.js';

const NOW = Date.parse('2026-12-08T12:30:00Z');
const subscription = { data: { planId: 'individual-go-v1', currentPeriodStart: '2026-12-08T08:32:08Z', currentPeriodEnd: '2027-01-08T08:32:08Z' } };
const credits = { credits: { monthlyCredits: 9.972281338 }, windowLimits: {
  fiveHour: { used: 0.027718662, cap: 3, resetAt: NOW + 3600000, exceeded: false },
  weekly: { used: 0.027718662, cap: 6, resetAt: NOW + 6 * 86400000, exceeded: false },
} };
const summary = { totalMonthlyCredits: 0.027718662, totalCost: 999, totalPurchasedCredits: 998, periodBasis: 'billing-period' };

test('分别识别5小时、7天和月度耗尽，等所有受限窗口重置，陈旧数据不判定限额',()=>{
  const window=(id,resetAt)=>({id,resetAt,remaining:0,exceeded:true,status:'reported'});
  for(const [id,duration] of [['five-hour',3600000],['weekly',3*86400000],['monthly',29*86400000]]){
    const result=quotaCooldown({status:'ready',windows:[window(id,NOW+duration)]},NOW);
    assert.equal(result.kind,id);assert.equal(result.retryAfterSeconds,duration/1000);
  }
  const result=quotaCooldown({status:'ready',windows:[window('five-hour',NOW+3600000),window('weekly',NOW+86400000)]},NOW);
  assert.equal(result.kind,'weekly');assert.equal(result.resetAt,NOW+86400000);
  assert.equal(quotaCooldown({status:'stale',windows:[window('monthly',NOW+86400000)]},NOW),null);
});

test('上游429后读取账户窗口，响应带真实限额类型和重置时间，不能把短窗口当月耗尽',async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'quota-recovery-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const settings={token:'p'.repeat(40),evalToken:'e'.repeat(40),credentialFile:path.join(dir,'p'),evalCredentialFile:path.join(dir,'e'),
    ledger:path.join(dir,'ledger'),workDir:dir,maxRequests:0,productionMaxRequestsPerDay:1,maxInflight:1,timeoutMs:25000,idleMs:12000};
  writeFileSync(settings.credentialFile,'prod');writeFileSync(settings.evalCredentialFile,'eval');let reads=0;
  const adapter=createHttpAdapter({settings,now:()=>new Date(NOW),upstream:async()=>{throw new HttpAdapterError(429,'upstream_http_429');},
    quotaFetchImpl:async(url,o)=>{reads++;return url.pathname.endsWith('/credits')?Response.json({...credits,credits:{monthlyCredits:9,monthlyCreditsGranted:10},
      windowLimits:{fiveHour:{used:3,cap:3,exceeded:true,resetAt:NOW+120000}}}):responder(url,o);}});
  adapter.server.listen(0,'127.0.0.1');await once(adapter.server,'listening');t.after(()=>{adapter.server.closeAllConnections();adapter.server.close();});
  const response=await fetch(`http://127.0.0.1:${adapter.server.address().port}/v1/chat/completions`,{method:'POST',headers:{Authorization:`Bearer ${settings.token}`},
    body:JSON.stringify({model:MODEL,messages:[{role:'user',content:'测试'}]})});
  assert.equal(response.status,429);assert.equal(response.headers.get('retry-after'),'120');
  const body=await response.json();assert.equal(body.error.limit_kind,'five-hour');assert.equal(body.error.quota_reset_at,NOW+120000);assert.equal(reads,2);
});
const responder = (url, options) => {
  assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error');
  assert.equal(url.origin, 'https://api.commandcode.ai');
  if (url.pathname.endsWith('/credits')) return Response.json(credits);
  if (url.pathname.endsWith('/subscriptions')) return Response.json(subscription);
  assert.equal(url.searchParams.get('since'), '2026-12-08T08:32:08.000Z');
  return Response.json(summary);
};

test('读取真实窗口与账期，月上限只由套餐用量+余额还原，不混入充值或现金费用', async () => {
  const calls = [];
  const result = await fetchAccountQuota({ apiKey: 'private', now: () => NOW, fetchImpl: async (url, opts) => {
    calls.push(url.pathname); return responder(url, opts);
  } });
  assert.deepEqual(calls, ['/v1/billing/credits', '/v1/billing/subscriptions', '/v1/usage/summary']);
  assert.equal(result.status, 'ready'); assert.equal(result.scope, 'account');
  const [five, daily, week, month] = result.windows;
  assert.equal(five.cap, 3); assert.equal(week.cap, 6);
  assert.equal(daily.status, 'not-reported'); assert.equal(daily.cap, null);
  assert.equal(month.cap, 10); assert.equal(month.used, 0.027718662);
  assert.equal(month.remaining, 9.972281338); assert.equal(month.capBasis, 'balance-plus-period-usage');
  assert.equal(month.resetAt, Date.parse(subscription.data.currentPeriodEnd));
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('零额度、缺失值、过期账期与每日窗口保持区分，不硬编码套餐宣传上限', () => {
  const zero = normalizeQuota({ credits: { credits: { monthlyCredits: 0, monthlyCreditsGranted: 0 },
    windowLimits: { daily: { used: 2, cap: 2, exceeded: true, resetAt: 1796817600 } } }, subscription, fetchedAt: NOW });
  assert.equal(zero.windows[1].remaining, 0); assert.equal(zero.windows[1].resetAt, 1796817600000);
  assert.equal(zero.windows[3].cap, 0); assert.equal(zero.windows[3].used, 0);
  const expired = normalizeQuota({ credits, summary, subscription, fetchedAt: NOW + 90 * 86400000 });
  assert.equal(expired.windows[3].cap, null); assert.equal(expired.windows[3].used, null);
  const unknown = normalizeQuota({ credits: { credits: { monthlyCredits: null } }, fetchedAt: NOW });
  assert.equal(unknown.windows[3].remaining, null); assert.equal(unknown.windows[3].cap, null);
  assert.equal(unknown.windows[0].status, 'unavailable');
});

test('额度查询缓存五分钟、并发合并；刷新失败保留旧值和旧时间；换 key 不沿用旧账户', async () => {
  let time = NOW, key = 'a', calls = 0, fail = false;
  const read = createQuotaCache({ credential: () => key, now: () => time,
    fetchImpl: async (url, options) => { calls++; return fail ? new Response('private error', { status: 503 }) : responder(url, options); } });
  const [first, parallel] = await Promise.all([read(), read()]);
  assert.deepEqual(first, parallel); assert.equal(calls, 3);
  time += 299999; await read(); assert.equal(calls, 3);
  time++; fail = true;
  const stale = await read(); assert.equal(calls, 5); assert.equal(stale.status, 'stale');
  assert.equal(stale.fetchedAt, NOW); assert.deepEqual(stale.windows, first.windows);
  assert.ok(!JSON.stringify(stale).includes('private error'));
  await read(); assert.equal(calls, 5);
  key = 'b'; const other = await read(); assert.equal(other.status, 'unavailable');
  assert.equal(other.windows[3].remaining, null); assert.equal(calls, 7);
});

test('额度请求超时或畸形响应只影响额度，缺少凭证不会联网', async () => {
  const read = createQuotaCache({ credential: () => '', fetchImpl: () => { throw Error('must not fetch'); } });
  assert.equal((await read()).status, 'unavailable');
  const timed = await fetchAccountQuota({ apiKey: 'secret', now: () => NOW, timeoutMs: 10,
    fetchImpl: (_url, options) => new Promise((_, reject) => {
      // Keep a referenced timer so Node's test runner waits for the abort.
      const timer = setTimeout(() => reject(Error('late')), 200);
      options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
    }) });
  assert.deepEqual(timed.errors, ['credits:timeout', 'subscription:timeout']);
  const invalid = await fetchAccountQuota({ apiKey: 'secret', now: () => NOW, fetchImpl: async () => Response.json({ private: 'secret' }) });
  assert.ok(invalid.errors.includes('credits:invalid')); assert.equal(invalid.windows[3].cap, null);
  assert.ok(!JSON.stringify(invalid).includes('secret'));
});

async function listen(server, t) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('受鉴权的 quota 端点贯通日报；查询不触发推理、不占次数，每日保护按 UTC 独立显示', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'go-quota-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { token: 'p'.repeat(40), evalToken: 'e'.repeat(40), credentialFile: path.join(dir, 'p.key'),
    evalCredentialFile: path.join(dir, 'e.key'), ledger: path.join(dir, 'ledger.jsonl'), workDir: dir,
    maxRequests: 4, productionMaxRequestsPerDay: 1000, maxInflight: 2, timeoutMs: 25000, idleMs: 12000 };
  writeFileSync(settings.credentialFile, 'upstream-secret'); writeFileSync(settings.evalCredentialFile, 'different-key');
  writeFileSync(settings.ledger, [
    { at: '2026-12-08T01:00:00Z', kind: 'start', credentialKind: 'adapter' },
    { at: '2026-12-08T01:00:00Z', kind: 'start', credentialKind: 'evaluation' },
  ].map(JSON.stringify).join('\n') + '\n');
  let fetches = 0, time = NOW;
  const adapter = createHttpAdapter({ settings, now: () => new Date(time), upstream: () => { throw Error('must not generate'); },
    quotaFetchImpl: async (url, options) => { fetches++; return responder(url, options); } });
  const adapterUrl = await listen(adapter.server, t);
  assert.equal((await fetch(adapterUrl + '/quota')).status, 401);
  assert.equal((await fetch(adapterUrl + '/quota', { headers: { Authorization: `Bearer ${settings.evalToken}` } })).status, 403);
  assert.equal(fetches, 0);
  const reader = createCommandCodeQuotaReader({ env: { COMMANDCODE_HTTP_BASE_URL: adapterUrl + '/v1', COMMANDCODE_HTTP_TOKEN: settings.token } });
  const reportBase = { totals: { llmCalls: 3 }, pricing: { estimatedCostCny: 1 } };
  const reportServer = createQqApiServer({ service: {}, apiToken: 'report-secret',
    usageTracker: { getReport: () => structuredClone(reportBase) }, commandCodeQuota: reader });
  const reportUrl = await listen(reportServer, t);
  assert.equal((await fetch(reportUrl + '/v1/qq/usage')).status, 401); assert.equal(fetches, 0);
  const result = await (await fetch(reportUrl + '/v1/qq/usage', { headers: { Authorization: 'Bearer report-secret' } })).json();
  assert.equal(result.report.commandCodeQuota.windows[3].cap, 10);
  assert.equal(result.report.commandCodeQuota.localDaily.used, 1);
  assert.equal(result.report.commandCodeQuota.localDaily.cap, 1000);
  assert.equal(result.report.commandCodeQuota.localDaily.remaining, 999);
  assert.equal(result.report.commandCodeQuota.localDaily.resetAt, Date.parse('2026-12-09T00:00:00Z'));
  assert.equal(result.report.pricing.estimatedCostCny, 1); assert.equal(fetches, 3);
  assert.equal(adapter.state().attempts, 2); assert.equal(adapter.state().evaluationAttempts, 1);
  time += 1000; await reader(); assert.equal(fetches, 6, '日报强制更新额度，不沿用五分钟缓存');
  assert.equal(adapter.state().attempts, 2, '读取额度不消耗模型请求');
  time = Date.parse('2026-12-09T00:00:01Z');
  assert.equal((await reader()).localDaily.used, 0);
});

test('适配器不可用或非本机地址时日报正常返回，不泄露凭证', async t => {
  const unavailable = createCommandCodeQuotaReader({ env: { COMMANDCODE_HTTP_BASE_URL: 'http://127.0.0.1:8796/v1', COMMANDCODE_HTTP_TOKEN: 'secret' },
    fetchImpl: async () => { throw Error('private secret'); } });
  assert.equal((await unavailable()).status, 'unavailable');
  for (const base of ['https://external.example/v1', 'http://user:pass@127.0.0.1/v1']) {
    const read = createCommandCodeQuotaReader({ env: { COMMANDCODE_HTTP_BASE_URL: base, COMMANDCODE_HTTP_TOKEN: 'secret' },
      fetchImpl: () => { throw Error('must not fetch'); } });
    assert.equal((await read()).status, 'unavailable');
  }
  assert.equal(await createCommandCodeQuotaReader({ env: {} })(), null);
  const server = createQqApiServer({ service: {}, apiToken: 'token', usageTracker: { getReport: () => ({ totals: { llmCalls: 3 } }) },
    commandCodeQuota: async () => { throw Error('private secret'); } });
  const url = await listen(server, t);
  const result = await (await fetch(url + '/v1/qq/usage', { headers: { Authorization: 'Bearer token' } })).json();
  assert.equal(result.report.totals.llmCalls, 3); assert.equal(result.report.commandCodeQuota.status, 'unavailable');
  assert.ok(!JSON.stringify(result).includes('private secret'));
});
