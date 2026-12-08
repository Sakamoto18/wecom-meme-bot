import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'dotenv';

const args = process.argv.slice(2);
const mode = args[0];
if (!['official', 'commandcode-trial', 'commandcode-http-trial'].includes(mode) || !args[1]) throw Error('Usage: node scripts/switch-chat-provider.mjs official|commandcode-trial|commandcode-http-trial <env-file> [validation-report]');
const env = parse(readFileSync(path.resolve(args[1])));
const file = env.QQ_LLM_ROUTE_FILE;
if (!file || !path.isAbsolute(file)) throw Error('QQ_LLM_ROUTE_FILE must be an absolute path');
let validated = false, userApprovedTrial = false, pendingChecks = [];
const acceptIncompleteQuality = args.includes('--accept-incomplete-quality');
if (acceptIncompleteQuality && mode !== 'commandcode-http-trial') throw Error('Explicit quality acceptance applies only to the HTTP trial');
if (mode !== 'official') {
  if (!args[2]) throw Error('A successful live trial report and confirmed Go allowance billing are required');
  const report = JSON.parse(readFileSync(path.resolve(args[2]), 'utf8'));
  const isHttp = mode === 'commandcode-http-trial';
  const baseUrl = isHttp ? env.COMMANDCODE_HTTP_BASE_URL : env.COMMANDCODE_ADAPTER_BASE_URL;
  const token = isHttp ? env.COMMANDCODE_HTTP_TOKEN : env.COMMANDCODE_ADAPTER_TOKEN;
  if (report.schema !== (isHttp ? 'commandcode-http-trial-v1' : 'commandcode-trial-v1') || (!acceptIncompleteQuality && report.passed !== true) || report.billingVerified !== true
    || report.baseUrl !== baseUrl || !Number.isFinite(report.at) || report.at > Date.now()
    || Date.now() - report.at > 7 * 86400_000) throw Error('Trial report is incomplete or stale');
  if (isHttp && (!Array.isArray(report.checks) || report.checks.some(check => check.passed !== true && (!acceptIncompleteQuality || check.name !== 'json-persona-and-format'))
    || !['json-persona-and-format', 'tool-evidence-roundtrip'].every(name => report.checks.some(check => check.name === name && (check.passed === true || (acceptIncompleteQuality && name === 'json-persona-and-format'))))
    || ![2, 3].includes(report.usage?.requests))) throw Error('HTTP persona, formatting and tool checks must all pass');
  const url = new URL(baseUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('Adapter must be on loopback');
  url.pathname = '/status';
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw Error('Adapter is not ready');
  const status = await response.json();
  if (!status.ready || (isHttp && (status.transport !== 'http' || status.model !== 'commandcode-http/deepseek-v4.1-flash'))) throw Error('Adapter is not ready');
  pendingChecks = isHttp ? report.checks.filter(check => check.passed !== true).map(check => check.name) : [];
  validated = report.passed === true && pendingChecks.length === 0;
  userApprovedTrial = acceptIncompleteQuality;
}
mkdirSync(path.dirname(file), { recursive: true });
const temporary = `${file}.${process.pid}.tmp`;
writeFileSync(temporary, JSON.stringify({ mode, validated, at: Date.now(), ...(userApprovedTrial
  ? { userApprovedTrial: true, approval: 'explicit-user-request', pendingChecks } : {}) }) + '\n', { mode: 0o600 });
renameSync(temporary, file);
console.log(`Chat route: ${mode}. Official credentials are unchanged.`);
