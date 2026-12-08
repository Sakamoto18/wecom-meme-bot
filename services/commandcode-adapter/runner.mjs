import { spawn } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { AdapterError, CLI_MODEL, normalizeUsage } from './protocol.mjs';

export function childEnvironment(apiKey, inherited = process.env) {
  const allowed = new Set(['systemroot', 'windir', 'userprofile', 'appdata', 'localappdata', 'temp', 'tmp', 'lang', 'lc_all']);
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => allowed.has(name.toLowerCase())));
  env.PATH = process.platform === 'win32'
    ? [path.dirname(process.execPath), path.join(inherited.SystemRoot || inherited.SYSTEMROOT || 'C:\\Windows', 'System32')].join(';')
    : '/usr/bin:/bin';
  env.COMMAND_CODE_API_KEY = apiKey;
  env.NO_COLOR = '1';
  return env;
}

export function runCli({ executable = process.execPath, entry, cwd, apiKey, prompt, timeoutMs = 45_000,
  signal, onUsage = () => {}, spawnImpl = spawn, argsOverride }) {
  if (signal?.aborted) return Promise.reject(new AdapterError(499, 'cancelled', 'Request cancelled'));
  const args = argsOverride || [entry, '-p', '--model', CLI_MODEL, '--output-format', 'json',
    '--max-turns', '1', '--no-session', '--skip-onboarding', '--permission-mode', 'dont-ask',
    '--safe-mode', '--no-skills', '--no-plugins', '--no-auto-update'];
  return new Promise((resolve, reject) => {
    const child = spawnImpl(executable, args, { cwd, env: childEnvironment(apiKey), shell: false,
      windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    let pending = '', bytes = 0, result, failure, closed = false;
    const decoder = new StringDecoder('utf8');
    function stop(error) {
      if (closed || failure) return;
      failure = error;
      if (!child.pid) return;
      if (process.platform === 'win32') {
        const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
        killer.on('error', () => child.kill());
        killer.on('close', code => { if (code) child.kill(); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    }
    const abort = () => stop(new AdapterError(499, 'cancelled', 'Request cancelled'));
    const timer = setTimeout(() => stop(new AdapterError(504, 'cli_timeout', 'CLI request timed out')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    function frame(line) {
      if (!line.trim()) return;
      let data;
      try { data = JSON.parse(line); } catch { stop(new AdapterError(502, 'invalid_cli_output', 'CLI emitted non-JSON output')); return; }
      if (data.type === 'event' && String(data.event?.type || '').startsWith('tool_')) {
        stop(new AdapterError(502, 'unexpected_tool', 'CLI attempted a tool in text-only mode'));
      }
      if (data.type === 'result') {
        if (result) { stop(new AdapterError(502, 'invalid_cli_output', 'CLI emitted multiple results')); return; }
        result = data;
        const usage = normalizeUsage(data.usage);
        if (usage) {
          try { onUsage(usage); } catch { stop(new AdapterError(500, 'ledger_failed', 'Usage recording failed')); }
        }
      }
    }
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) { stop(new AdapterError(502, 'output_limit', 'CLI output exceeded limit')); return; }
      pending += decoder.write(chunk);
      let index;
      while ((index = pending.indexOf('\n')) >= 0) { frame(pending.slice(0, index)); pending = pending.slice(index + 1); }
    });
    // Never persist raw stderr: it may contain request data or auth diagnostics.
    child.stderr.on('data', chunk => { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) stop(new AdapterError(502, 'output_limit', 'CLI output exceeded limit')); });
    child.stdin.on('error', () => {});
    child.on('error', () => { failure = new AdapterError(503, 'cli_start_failed', 'CLI could not start'); });
    child.on('close', code => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      pending += decoder.end(); if (pending.trim()) frame(pending);
      closed = true;
      if (failure) return reject(failure);
      if (code !== 0 || result?.subtype !== 'success' || result?.stopReason !== 'end_turn') {
        return reject(new AdapterError(code === 5 ? 429 : 502,
          code === 3 ? 'cli_auth_required' : code === 5 ? 'cli_rate_limited' : 'cli_failed',
          'CLI did not complete successfully'));
      }
      const usage = normalizeUsage(result.usage);
      if (!usage || typeof result.finalText !== 'string' || !result.finalText.trim()) {
        return reject(new AdapterError(502, 'incomplete_cli_result', 'CLI result lacks text or token usage'));
      }
      resolve({ text: result.finalText, usage });
    });
    child.stdin.end(prompt);
  });
}
