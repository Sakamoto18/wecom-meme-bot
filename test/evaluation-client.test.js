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
