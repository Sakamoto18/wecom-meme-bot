import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SwitchableChatClient, createSwitchableChatClient } from '../src/chat-provider-switch.js';
import { QqUsageTracker } from '../src/qq-usage-tracker.js';

test('官方默认保持；热切换只转接纯文本，图片工具思考和短超时继续官方', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'chat-route-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeFile = path.join(dir, 'route.json'); const calls = [];
  const client = new SwitchableChatClient({ routeFile,
    official: { isConfigured: true, model: 'deepseek-flash', async complete(...args) { calls.push(['official', args]); return 'official'; } },
    trial: { isConfigured: true, async complete(...args) { calls.push(['trial', args]); return 'trial'; } } });
  const history = [{ role: 'assistant', content: '上一句' }];
  assert.equal(await client.complete(history, '你好'), 'official');
  writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-trial', validated: false }));
  assert.equal(await client.complete([], '你好'), 'official');
  writeFileSync(routeFile, JSON.stringify({ mode: 'commandcode-trial', validated: true }));
  assert.equal(await client.complete(history, 'A  B\nC'), 'trial');
  assert.deepEqual(calls.at(-1)[1], [history, 'A  B\nC', {}]);
  for (const options of [{ tools: [{ type: 'function' }] }, { thinking: { type: 'enabled' } }, { timeoutMs: 8000 }]) assert.equal(await client.complete([], '问题', options), 'official');
  assert.equal(await client.complete([], [{ type: 'image_url', image_url: { url: 'image' } }]), 'official');
  assert.equal(await client.complete([], '超长资料'.repeat(20000)), 'official');
  assert.equal(await client.complete([], '问题', { deadlineAt: Date.now() + 1000 }), 'official');
  client.systemPrompt = '基座资料'.repeat(20000);
  assert.equal(await client.complete([], '短问题'), 'official');
  client.systemPrompt = '';
  client.trial.complete = async () => { throw Error('trial unavailable'); };
  await assert.rejects(client.complete([], '问题'), /trial unavailable/);
  writeFileSync(routeFile, JSON.stringify({ mode: 'official' }));
  assert.equal(await client.complete([], '问题'), 'official');
});

test('具体客户端先计量，再组合路由，CLI 用量不会冒充官方收费', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'chat-route-cost-'));
  const tracker = new QqUsageTracker({ databaseFilePath: path.join(dir, 'usage.sqlite') });
  t.after(() => { tracker.close(); rmSync(dir, { recursive: true, force: true }); });
  const route = path.join(dir, 'route.json'); writeFileSync(route, JSON.stringify({ mode: 'commandcode-trial', validated: true }));
  const client = createSwitchableChatClient({ env: { LLM_API_KEY: 'official-secret', LLM_MODEL: 'deepseek-flash', COMMANDCODE_ADAPTER_TOKEN: 'adapter-secret', QQ_LLM_ROUTE_FILE: route }, tracker,
    fetchImpl: async (url, options) => { const body = JSON.parse(options.body);
      assert.equal(options.headers.Authorization, url.startsWith('http://127.') ? 'Bearer adapter-secret' : 'Bearer official-secret');
      return Response.json({ model: body.model, usage: { prompt_tokens: 100, completion_tokens: 10 }, choices: [{ message: { content: 'ok' } }] }); } });
  await client.complete([], 'text', { usageSource: 'trial' });
  await client.complete([], 'fact', { usageSource: 'fact', thinking: { type: 'enabled' } });
  const rows = tracker.ensureOpen().prepare("SELECT source,model,input_tokens FROM qq_usage_events WHERE kind='llm'").all();
  assert.deepEqual(rows.map(r => [r.source, r.model, r.input_tokens]), [['trial', 'commandcode-cli/deepseek-v4.1-flash', 100], ['fact', 'deepseek-flash', 100]]);
});
