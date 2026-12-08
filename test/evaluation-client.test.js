import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEvaluationClient } from '../scripts/lib/evaluation-client.mjs';

test('真实评测拒绝生产密钥，逐轮计量、限制 HTTP 次数，账本不保存内容和凭证', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'evaluation-client-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'report.json');
  for (const key of ['', 'production-secret']) assert.throws(() => createEvaluationClient({ output,
    env: { LLM_API_KEY: 'production-secret', LLM_EVAL_API_KEY: key } }), /separate/);
  let requests = 0;
  const env = { LLM_API_KEY: 'production-secret', LLM_EVAL_API_KEY: 'evaluation-secret', LLM_EVAL_MAX_REQUESTS: '2' };
  const client = createEvaluationClient({ output, env, fetchImpl: async () => {
    requests++;
    return Response.json({ usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 64 },
      choices: [{ message: requests === 1 ? { tool_calls: [{ id: 't', type: 'function', function: { name: 'search', arguments: '{}' } }] }
        : { content: 'private-answer' } }] });
  } });
  assert.equal(await client.complete([], 'private-question', { tools: [{ type: 'function', function: { name: 'search' } }],
    onToolCall: async () => 'private-tool-evidence', usageSource: 'meme-recall' }), 'private-answer');
  await assert.rejects(client.complete([], 'again'), /budget exhausted/);
  assert.equal(requests, 2);
  assert.equal(client.usage.inputTokens, 200);
  assert.equal(client.usage.cachedInputTokens, 128);
  const ledger = readFileSync(`${output}.usage.jsonl`, 'utf8');
  assert.doesNotMatch(ledger, /private-|production-secret|evaluation-secret/);
  assert.equal(ledger.trim().split('\n').map(JSON.parse).filter(x => x.kind === 'usage').length, 2);
  assert.throws(() => createEvaluationClient({ output, env }), /EEXIST/);
});

test('验收预算拒绝未发出的请求，实际两轮费用归入日报验收类别', async t => {
  const { QqUsageTracker } = await import('../src/qq-usage-tracker.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'evaluation-meter-'));
  const file = path.join(dir, 'usage.sqlite');
  const client = createEvaluationClient({ output: path.join(dir, 'eval.json'), env: {
    LLM_EVAL_API_KEY: 'evaluation-secret', LLM_EVAL_MAX_REQUESTS: '2', LLM_EVAL_USAGE_DATABASE_FILE: file,
  }, fetchImpl: async () => Response.json({ usage: { prompt_tokens: 100, completion_tokens: 10 }, choices: [{ message: { content: 'ok' } }] }) });
  t.after(() => { client.close(); rmSync(dir, { recursive: true, force: true }); });
  await client.complete([], 'x', { usageSource: 'case' });
  await client.complete([], 'y', { usageSource: 'case' });
  await assert.rejects(client.complete([], 'over budget'), /budget exhausted/);
  const tracker = new QqUsageTracker({ databaseFilePath: file });
  try {
    const report = tracker.getReport();
    assert.equal(report.totals.totalTokens, 220);
    assert.equal(report.totals.llmCalls, 2);
    assert.equal(report.costBreakdown.items.find(i => i.id === 'evaluation').llmCalls, 2);
  } finally { tracker.close(); }
});
