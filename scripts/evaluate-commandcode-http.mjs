import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parse } from 'dotenv';
import { createEvaluationClient } from './lib/evaluation-client.mjs';

if (!process.argv.includes('--live') || !process.argv.includes('--env') || !process.argv.includes('--output')) throw Error('Use --live --env <evaluation-env> --output <new-report.json>');
const env = parse(readFileSync(path.resolve(process.argv[process.argv.indexOf('--env') + 1])));
const output = path.resolve(process.argv[process.argv.indexOf('--output') + 1]);
const toolsOnly = process.argv.includes('--tools-only');
const expectedRequests = toolsOnly ? 2 : 3;
if (env.LLM_EVAL_MODEL !== 'commandcode-http/deepseek-v4.1-flash' || Number(env.LLM_EVAL_MAX_REQUESTS) !== expectedRequests
  || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(env.LLM_EVAL_BASE_URL).hostname)) throw Error(`Use the local HTTP adapter and exactly ${expectedRequests} allowed attempts`);
const client = createEvaluationClient({ env, output, timeoutMs: 60_000 });
const report = { schema: 'commandcode-http-trial-v1', at: Date.now(), baseUrl: env.LLM_EVAL_BASE_URL,
  billingVerified: false, passed: false, checks: [] };
try {
  let start = Date.now();
  if (!toolsOnly) {
  const raw = await client.complete([], '按规则返回 JSON。', { usageSource: 'http-json-persona-format', maxTokens: 160, thinking: { type: 'disabled' },
    systemPrompt: '人格基座名字是龙玉涛。只输出严格JSON：name为人格名字，formatted为字符串A  B换行C  D，每行中间恰好两个空格。不要添加代码围栏。' });
  let parsed; try { parsed = JSON.parse(raw); } catch {}
  report.checks.push({ ...checkPersonaAndFormat(parsed), durationMs: Date.now() - start });
  if (!report.checks.at(-1).passed) throw Error('JSON probe failed');
  }
  let called = 0; const nonce = randomUUID(); start = Date.now();
  const answer = await client.complete([], '请查询蕾忍的资料，并按照规则输出查到的结果。', { usageSource: 'http-tool-roundtrip', maxTokens: 350,
    thinking: { type: 'disabled' }, maxToolRounds: 1, maxToolCalls: 1,
    systemPrompt: '人格基座名字是龙玉涛。你必须先调用lookup_reference查询用户指定词条。以工具结果为依据，只输出严格JSON，包含term、meaning、verification、name、formatted五个字段。verification必须原样使用工具返回的值，不能猜测；name是人格名字；formatted是字符串A  B换行C  D，每行中间恰好两个空格。',
    tools: [{ type: 'function', function: { name: 'lookup_reference', description: '查询评测词条并获取核验码', parameters: { type: 'object', properties: { term: { type: 'string' } }, required: ['term'], additionalProperties: false } } }],
    onToolCall: ({ name, arguments: args }) => {
      called++;
      if (name !== 'lookup_reference' || args.term !== '蕾忍') throw Error('Unexpected tool');
      return { term: '蕾忍', meaning: '把Lex直播语音倒放，空耳成各种忍术的二创梗。', verification: nonce, source: '本地评测夹具，不是联网查证结果' };
    } });
  let result; try { result = JSON.parse(answer); } catch {}
  if (toolsOnly) report.checks.push(checkPersonaAndFormat(result));
  report.checks.push({ name: 'tool-evidence-roundtrip', passed: called === 1 && result?.term === '蕾忍'
    && result?.verification === nonce && typeof result?.meaning === 'string' && result.meaning.includes('Lex') && result.meaning.includes('倒放'),
    toolCalls: called, durationMs: Date.now() - start });
  report.passed = report.checks.every(c => c.passed) && client.usage.requests === expectedRequests;
  if (!report.passed) process.exitCode = 1;
} catch { report.error = 'Trial did not pass; inspect the redacted adapter ledger'; process.exitCode = 1; }
finally {
  report.usage = client.usage; client.close();
  writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, billingVerified: false, requests: report.usage.requests }));
}

function checkPersonaAndFormat(result) {
  const details = { jsonParsed: Boolean(result && typeof result === 'object' && !Array.isArray(result)),
    personaMatched: result?.name === '龙玉涛', formatMatched: result?.formatted === 'A  B\nC  D' };
  return { name: 'json-persona-and-format', passed: Object.values(details).every(Boolean), details };
}
