import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'dotenv';

export function repliesIdle(backend, bridge, adapter, quietSeconds) {
  return backend?.ok === true && bridge?.ok === true
    && backend.activeMessages === 0 && backend.activeReplies === 0
    && bridge.activeMessages === 0 && bridge.idleSeconds >= quietSeconds
    && adapter?.active === 0 && adapter.waiting === 0;
}

export async function waitForReplyIdle({ readStatus, quietMs = 20_000, timeoutMs = 300_000,
  now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = console.log }) {
  const started = now();
  let quietSince = null, lastLog = -Infinity;
  while (now() - started < timeoutMs) {
    // Missing/unavailable operational endpoints are unsafe, never "idle".
    const [backend, bridge, adapter] = await readStatus();
    if (repliesIdle(backend, bridge, adapter, quietMs / 1000)) {
      quietSince ??= now();
      if (now() - quietSince >= quietMs) return;
    } else quietSince = null;
    if (now() - lastLog >= 15_000) {
      log(`Waiting for replies: backend=${backend?.activeMessages}, bridge=${bridge?.activeMessages}, Go=${adapter?.active}, queued=${adapter?.waiting}`);
      lastLog = now();
    }
    await sleep(1000);
  }
  throw Error('Replies are still active; restart cancelled. Do not force-stop services.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const env = parse(readFileSync(path.join(root, '.env.qq')));
  const config = JSON.parse(readFileSync(process.env.COMMANDCODE_HTTP_CONFIG
    || 'C:/longtu-commandcode/config/http-adapter.json', 'utf8').replace(/^\uFEFF/, ''));
  const get = async (url, token) => {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw Error(`Operational status failed: HTTP ${response.status}`);
    return response.json();
  };
  await waitForReplyIdle({ readStatus: () => Promise.all([
    get('http://127.0.0.1:8787/v1/qq/operations', env.QQ_API_TOKEN),
    get('http://127.0.0.1:8790/operations', env.QQ_API_TOKEN),
    get('http://127.0.0.1:8796/status', config.token),
  ]) });
  console.log('Replies and delivery are idle; restart may proceed immediately.');
}
