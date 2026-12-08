import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'dotenv';

const args = process.argv.slice(2);
const mode = args[0];
if (!['official', 'commandcode-trial'].includes(mode) || !args[1]) throw Error('Usage: node scripts/switch-chat-provider.mjs official|commandcode-trial <env-file> [validation-report]');
const env = parse(readFileSync(path.resolve(args[1])));
const file = env.QQ_LLM_ROUTE_FILE;
if (!file || !path.isAbsolute(file)) throw Error('QQ_LLM_ROUTE_FILE must be an absolute path');
let validated = false;
if (mode === 'commandcode-trial') {
  if (!args[2]) throw Error('A successful live trial report and confirmed Go allowance billing are required');
  const report = JSON.parse(readFileSync(path.resolve(args[2]), 'utf8'));
  if (report.schema !== 'commandcode-trial-v1' || report.passed !== true || report.billingVerified !== true
    || report.baseUrl !== env.COMMANDCODE_ADAPTER_BASE_URL || Date.now() - report.at > 7 * 86400_000) throw Error('Trial report is incomplete or stale');
  const url = new URL(env.COMMANDCODE_ADAPTER_BASE_URL);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('Adapter must be on loopback');
  url.pathname = '/status';
  const response = await fetch(url, { headers: { Authorization: `Bearer ${env.COMMANDCODE_ADAPTER_TOKEN}` }, signal: AbortSignal.timeout(5000) });
  if (!response.ok || !(await response.json()).ready) throw Error('CLI adapter is not ready');
  validated = true;
}
mkdirSync(path.dirname(file), { recursive: true });
const temporary = `${file}.${process.pid}.tmp`;
writeFileSync(temporary, JSON.stringify({ mode, validated, at: Date.now() }) + '\n', { mode: 0o600 });
renameSync(temporary, file);
console.log(`Chat route: ${mode}. Official credentials are unchanged.`);
