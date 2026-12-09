import { HttpAdapterError, buildWireRequest, createCollector } from './protocol.mjs';

export const UPSTREAM_URL = 'https://api.commandcode.ai/v1/generate';
export async function requestUpstream({ body, apiKey, sessionId, workingDir, signal,
  timeoutMs = 25_000, idleMs = 12_000, fetchImpl = globalThis.fetch, onUsage = () => {}, onMetrics = () => {} }) {
  const started = performance.now(), elapsed = () => Math.round(performance.now() - started);
  const metrics = { headersMs: null, firstEventMs: null, firstTextMs: null, durationMs: null, upstreamStatus: null, eventTypes: [] };
  const controller = new AbortController();
  const abort = () => controller.abort(new HttpAdapterError(499, 'client_cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timeout = setTimeout(() => controller.abort(new HttpAdapterError(504, 'upstream_timeout')), timeoutMs);
  let idle, reader;
  const touch = () => { clearTimeout(idle); idle = setTimeout(() => controller.abort(new HttpAdapterError(504, 'upstream_idle_timeout')), idleMs); };
  try {
    const wire = buildWireRequest(body, { sessionId, workingDir });
    const collector = createCollector({ allowedTools: wire.params.tools.map(t => t.name), onUsage, onEvent: type => {
      metrics.firstEventMs ??= elapsed();
      if (type === 'text-delta') metrics.firstTextMs ??= elapsed();
      if (metrics.eventTypes.length < 32 && /^[a-z-]{1,40}$/.test(type) && !metrics.eventTypes.includes(type)) metrics.eventTypes.push(type);
    } });
    touch();
    // No subprocesses, account rotation, fingerprint fabrication or automatic
    // retries. Redirects are refused so a credential never follows another URL.
    const response = await fetchImpl(UPSTREAM_URL, { method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${apiKey}`,
        'User-Agent': 'cli', 'x-command-code-version': '1.96.0', 'x-cli-environment': 'production',
        'x-project-slug': 'longtu-bot', 'x-taste-learning': 'false', 'x-session-id': sessionId },
      body: JSON.stringify(wire) });
    metrics.headersMs = elapsed(); metrics.upstreamStatus = response.status;
    if (!response.ok) {
      const error = new HttpAdapterError(response.status >= 400 && response.status < 600 ? response.status : 502, `upstream_http_${response.status}`);
      const retry = response.headers.get('retry-after');
      const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : (Date.parse(retry) - Date.now()) / 1000;
      if (Number.isFinite(seconds) && seconds > 0) error.retryAfterSeconds = Math.min(35 * 86400, Math.ceil(seconds));
      await response.body?.cancel(); throw error;
    }
    if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
      await response.body?.cancel(); throw new HttpAdapterError(502, 'unexpected_upstream_content_type');
    }
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '', data = [], bytes = 0, doneMarker = false;
    const dispatch = () => {
      if (!data.length) return;
      const joined = data.join('\n'); data = [];
      if (joined === '[DONE]') { doneMarker = true; return; }
      if (doneMarker) throw new HttpAdapterError(502, 'event_after_done');
      let event; try { event = JSON.parse(joined); } catch { throw new HttpAdapterError(502, 'invalid_upstream_json'); }
      collector.consume(event);
    };
    const line = value => {
      if (value.endsWith('\r')) value = value.slice(0, -1);
      if (!value) dispatch();
      else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
      // The current internal endpoint also emits bare JSON lines while using
      // the text/event-stream content type. Both variants use the same strict
      // event schema, tool validation and terminal/usage checks.
      else if (value.trimStart().startsWith('{') || value.trim() === '[DONE]') { dispatch(); data.push(value.trim()); dispatch(); }
      else if (!value.startsWith(':') && !/^(event|id|retry):/.test(value)) throw new HttpAdapterError(502, 'invalid_sse_field');
    };
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      touch(); bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024) throw new HttpAdapterError(502, 'upstream_output_limit');
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) { line(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
      if (doneMarker) break;
    }
    buffer += decoder.decode(); if (buffer) line(buffer); dispatch();
    return collector.result();
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (error instanceof HttpAdapterError) throw error;
    throw new HttpAdapterError(502, 'upstream_transport_error');
  } finally {
    clearTimeout(timeout); clearTimeout(idle); signal?.removeEventListener('abort', abort);
    try { await reader?.cancel(); } catch { /* already disconnected */ }
    metrics.durationMs = elapsed(); onMetrics(metrics);
  }
}
