import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createAdapter } from '../services/commandcode-adapter/server.mjs';
import { MODEL, buildPrompt, validateRequest } from '../services/commandcode-adapter/protocol.mjs';
import { runCli, childEnvironment } from '../services/commandcode-adapter/runner.mjs';

function fixture(t, overrides = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cli-adapter-'));
  const settings = { token: 'adapter-'.repeat(8), evalToken: 'evaluation-'.repeat(8), port: 8795, maxRequests: 3,
    cliEntry: path.join(dir, 'cli.mjs'), workDir: dir, ledger: path.join(dir, 'usage.jsonl'),
    credentialFile: path.join(dir, 'credential'), evalCredentialFile: path.join(dir, 'eval-credential'), ...overrides };
  writeFileSync(settings.cliEntry, ''); writeFileSync(settings.credentialFile, 'upstream-test-key');
  writeFileSync(settings.evalCredentialFile, 'upstream-eval-test-key');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { settings, dir };
}
const request = () => ({ model: MODEL, messages: [{ role: 'system', content: '仅输出JSON' }, { role: 'user', content: 'A  B\nC  D' }], max_tokens: 100, stream: false });
async function serve(t, settings, runner) {
  const adapter = createAdapter({ settings, runner });
  adapter.server.listen(0, '127.0.0.1'); await once(adapter.server, 'listening');
  t.after(() => new Promise(resolve => { adapter.server.closeAllConnections(); adapter.server.close(resolve); }));
  const base = `http://127.0.0.1:${adapter.server.address().port}`;
  return { ...adapter, base, post: (body = request(), key = settings.token, signal) => fetch(base + '/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal }) };
}
const successful = async ({ onUsage }) => { const usage = { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 }; onUsage(usage); return { text: 'A  B\nC  D', usage }; };

test('文字格式与角色完整编码；图片、工具、流式、思考不静默降级', () => {
  const body = validateRequest(request());
  assert.deepEqual(JSON.parse(buildPrompt(body).split('\n').at(-1)).messages, body.messages);
  for (const patch of [{ tools: [] }, { stream: true }, { thinking: { type: 'enabled' } }, { model: 'other' },
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a' } }] }] }]) {
    assert.throws(() => validateRequest({ ...body, ...patch }), e => e.status === 422);
  }
});

test('鉴权、能力拒绝和未配置状态都不启动 CLI；试用请求上限跨重启保留', async t => {
  const { settings } = fixture(t, { maxRequests: 1 }); let calls = 0;
  const a = await serve(t, settings, async options => { calls++; return successful(options); });
  assert.equal((await a.post(request(), 'bad-token')).status, 401);
  assert.equal((await a.post({ ...request(), tools: [] })).status, 422);
  const response = await a.post(); assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, 'A  B\nC  D');
  assert.equal((await a.post()).status, 503); assert.equal(calls, 1);
  const restored = createAdapter({ settings }); assert.equal(restored.state().attempts, 1); assert.equal(restored.state().ready, false);
  const ledger = readFileSync(settings.ledger, 'utf8');
  assert.doesNotMatch(ledger, /A  B|upstream-test-key|仅输出JSON|adapter-adapter/);
  assert.equal(JSON.parse(ledger.split('\n')[1]).cashCostCny, null);
});

test('评测凭证与正式凭证隔离，队列串行且并发不能越过总上限', async t => {
  const { settings } = fixture(t, { maxRequests: 2 }); let active = 0, maximum = 0; const keys = [];
  const a = await serve(t, settings, async options => {
    keys.push(options.apiKey); active++; maximum = Math.max(maximum, active);
    await new Promise(r => setTimeout(r, 20)); active--; return successful(options);
  });
  const results = await Promise.all([a.post(request(), settings.evalToken), a.post(), a.post()]);
  assert.deepEqual(results.map(r => r.status), [200, 200, 503]);
  assert.equal(maximum, 1); assert.deepEqual(keys, ['upstream-eval-test-key', 'upstream-test-key']);
});

test('未购买或未填凭证时关闭付费入口', async t => {
  const { settings } = fixture(t, { maxRequests: 0 });
  const a = await serve(t, settings, () => assert.fail('disabled'));
  assert.equal((await a.post()).status, 503);
  assert.equal(a.state().attempts, 0);
});

test('真实子进程管道保留中文、空格和用量；终止超时与工具调用', async t => {
  const { settings, dir } = fixture(t);
  const output = { type: 'result', subtype: 'success', stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 5 }, finalText: '龙玉涛  好\n第二行' };
  writeFileSync(settings.cliEntry, `process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(JSON.stringify(output))}));`);
  const usages = [];
  const result = await runCli({ entry: settings.cliEntry, argsOverride: [settings.cliEntry], cwd: dir, apiKey: 'test', prompt: 'a', onUsage: u => usages.push(u) });
  assert.equal(result.text, output.finalText); assert.equal(usages[0].total_tokens, 35);
  writeFileSync(settings.cliEntry, 'setInterval(()=>{},1000);');
  await assert.rejects(runCli({ entry: settings.cliEntry, argsOverride: [settings.cliEntry], cwd: dir, apiKey: 'test', prompt: '', timeoutMs: 150 }), e => e.code === 'cli_timeout');
  writeFileSync(settings.cliEntry, `console.log(JSON.stringify({type:'event',event:{type:'tool_running',toolName:'read_file'}}));setInterval(()=>{},1000);`);
  await assert.rejects(runCli({ entry: settings.cliEntry, argsOverride: [settings.cliEntry], cwd: dir, apiKey: 'test', prompt: '' }), e => e.code === 'unexpected_tool');
  writeFileSync(settings.cliEntry, `console.log(JSON.stringify(${JSON.stringify({ ...output, subtype: 'max_turns', stopReason: 'max_turns' })}));process.exitCode=8;`);
  await assert.rejects(runCli({ entry: settings.cliEntry, argsOverride: [settings.cliEntry], cwd: dir, apiKey: 'test', prompt: '' }), e => e.code === 'cli_failed');
});

test('子进程环境不继承官方密钥、npm 凭证和自定义 Node 注入', () => {
  const env = childEnvironment('cli-key', { LLM_API_KEY: 'private', NPM_TOKEN: 'secret', NODE_OPTIONS: '--require=evil', COMMAND_CODE_API_KEY: 'other', SystemRoot: 'C:\\Windows' });
  assert.equal(env.COMMAND_CODE_API_KEY, 'cli-key');
  for (const key of ['LLM_API_KEY', 'NPM_TOKEN', 'NODE_OPTIONS']) assert.equal(env[key], undefined);
});

test('客户端断开会终止运行中的 CLI，不占用后续队列', async t => {
  const { settings } = fixture(t); let notifyStarted, observedAbort = false;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  let calls = 0;
  const a = await serve(t, settings, async options => {
    calls++;
    if (calls > 1) return successful(options);
    notifyStarted();
    await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => {
      observedAbort = true; reject(Error('cancelled'));
    }, { once: true }));
  });
  const controller = new AbortController();
  const pending = a.post(request(), settings.token, controller.signal);
  await started;
  controller.abort(); await assert.rejects(pending);
  const next = await a.post(); assert.equal(next.status, 200); assert.equal(observedAbort, true);
  assert.equal(a.state().attempts, 2);
});

test('截断 JSON、缺用量和错误退出不作为成功答案；子进程失败不暴露 stderr', async t => {
  const { settings, dir } = fixture(t);
  for (const source of [
    "process.stdout.write('not json')",
    "console.log(JSON.stringify({type:'result',subtype:'success',stopReason:'end_turn',finalText:'partial'}))",
    "console.error('secret diagnostic');process.exitCode=3",
  ]) {
    writeFileSync(settings.cliEntry, source);
    await assert.rejects(runCli({ entry: settings.cliEntry, argsOverride: [settings.cliEntry], cwd: dir,
      apiKey: 'test', prompt: '' }), e => { assert.doesNotMatch(e.message, /secret diagnostic|partial/); return true; });
  }
});
