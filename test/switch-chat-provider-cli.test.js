import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/switch-chat-provider.mjs', import.meta.url));

test('切换命令要求真实验收项与服务就绪，拒绝失败/过期报告；官方可随时切回', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'provider-switch-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let status = { ready: true, transport: 'http', model: 'commandcode-http/deepseek-v4.1-flash' }, reads = 0;
  const server = http.createServer((req, res) => {
    reads++;
    assert.equal(req.url, '/status'); assert.equal(req.headers.authorization, 'Bearer local-test-token');
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(status));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const envFile = path.join(dir, 'adapter.env'), routeFile = path.join(dir, 'route.json'), reportFile = path.join(dir, 'report.json');
  writeFileSync(envFile, `QQ_LLM_ROUTE_FILE='${routeFile}'\nCOMMANDCODE_HTTP_BASE_URL=${baseUrl}\nCOMMANDCODE_HTTP_TOKEN=local-test-token\n`);
  const run = (mode, ...extra) => exec(process.execPath, [script, mode, envFile, reportFile, ...extra], { timeout: 10000 });
  const report = { schema: 'commandcode-http-trial-v1', at: Date.now(), baseUrl, passed: true, billingVerified: true,
    checks: [{ name: 'json-persona-and-format', passed: true }, { name: 'tool-evidence-roundtrip', passed: true }], usage: { requests: 2 } };
  await run('official'); assert.equal(reads, 0);
  const original = readFileSync(routeFile, 'utf8');
  for (const patch of [{ passed: false }, { billingVerified: false }, { at: Date.now() + 86400000 },
    { at: Date.now() - 8 * 86400000 }, { baseUrl: 'http://localhost:1/v1' }, { schema: 'commandcode-trial-v1' },
    { checks: [] }, { checks: [{ name: 'json-persona-and-format', passed: false }, report.checks[1]] }, { usage: { requests: 1 } }]) {
    writeFileSync(reportFile, JSON.stringify({ ...report, ...patch }));
    await assert.rejects(run('commandcode-http-trial'));
    assert.equal(readFileSync(routeFile, 'utf8'), original);
  }
  assert.equal(reads, 0);
  writeFileSync(reportFile, JSON.stringify(report));
  for (const patch of [{ ready: false }, { transport: 'cli' }, { model: 'unexpected' }]) {
    const previous = status; status = { ...status, ...patch };
    await assert.rejects(run('commandcode-http-trial'));
    status = previous; assert.equal(readFileSync(routeFile, 'utf8'), original);
  }
  await run('commandcode-http-trial');
  assert.equal(JSON.parse(readFileSync(routeFile, 'utf8')).mode, 'commandcode-http-trial');
  const incomplete = { ...report, passed: false, checks: [{ name: 'json-persona-and-format', passed: false }, report.checks[1]] };
  writeFileSync(reportFile, JSON.stringify(incomplete));
  await run('commandcode-http-trial', '--accept-incomplete-quality');
  const approved = JSON.parse(readFileSync(routeFile, 'utf8'));
  assert.equal(approved.validated, false); assert.equal(approved.userApprovedTrial, true);
  assert.deepEqual(approved.pendingChecks, ['json-persona-and-format']);
  assert.deepEqual(JSON.parse(readFileSync(reportFile, 'utf8')), incomplete);
  for (const patch of [{ billingVerified: false }, { checks: [incomplete.checks[0], { name: 'tool-evidence-roundtrip', passed: false }] }]) {
    writeFileSync(reportFile, JSON.stringify({ ...incomplete, ...patch }));
    await assert.rejects(run('commandcode-http-trial', '--accept-incomplete-quality'));
  }
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await run('official');
  assert.equal(JSON.parse(readFileSync(routeFile, 'utf8')).mode, 'official');
});
