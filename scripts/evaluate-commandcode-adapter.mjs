import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { createEvaluationClient } from './lib/evaluation-client.mjs';

if (!process.argv.includes('--live')) throw Error('This script requires --live and a separate evaluation key');
const file = process.argv[process.argv.indexOf('--env') + 1];
const output = process.argv[process.argv.indexOf('--output') + 1];
if (!process.argv.includes('--env') || !process.argv.includes('--output')) throw Error('Usage: --live --env <evaluation-env> --output <report.json>');
const env = parse(readFileSync(path.resolve(file)));
if (Number(env.LLM_EVAL_MAX_REQUESTS) > 3 || Number(env.LLM_EVAL_MAX_REQUESTS) < 1) throw Error('Use an explicit 1–3 request evaluation budget');
if (env.LLM_EVAL_MODEL !== 'commandcode-cli/deepseek-v4.1-flash') throw Error('Wrong evaluation model');
const url = new URL(env.LLM_EVAL_BASE_URL);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('Evaluation must use the local CLI adapter');
const client = createEvaluationClient({ env, output: path.resolve(output), timeoutMs: 60_000 });
const report = { schema: 'commandcode-trial-v1', at: Date.now(), baseUrl: env.LLM_EVAL_BASE_URL,
  billingVerified: false, passed: false, checks: [] };
try {
  const text = await client.complete([], '只回复“连接成功”四个字。', { maxTokens: 100, usageSource: 'commandcode-connect' });
  report.checks.push({ name: 'plain-text', passed: text.trim() === '连接成功' });
  const raw = await client.complete([], '返回对象。', { systemPrompt: '仅输出严格JSON，内容为{"ok":true,"name":"龙玉涛"}。不得读取文件或调用工具。', maxTokens: 100, usageSource: 'commandcode-json' });
  let parsed; try { parsed = JSON.parse(raw); } catch {}
  report.checks.push({ name: 'json-and-persona-instruction', passed: parsed?.ok === true && parsed?.name === '龙玉涛' });
  const formatted = await client.complete([], '原样输出以下两行，保留两个空格与换行：\nA  B\nC  D', { maxTokens: 100, usageSource: 'commandcode-format' });
  report.checks.push({ name: 'spaces-and-newlines', passed: formatted.trim() === 'A  B\nC  D' });
  report.passed = report.checks.every(c => c.passed);
} catch (error) { report.error = 'Trial failed; inspect adapter status and redacted ledger'; process.exitCode = 1; }
finally {
  report.usage = client.usage; client.close();
  writeFileSync(path.resolve(output), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, billingVerified: false, requests: report.usage.requests }));
}
