// Protocol adapter implemented locally. The wire shape was checked against
// command-code 1.96.0 and public community protocol descriptions; no CLI runs.
export const MODEL = 'commandcode-http/deepseek-v4.1-flash';
export const UPSTREAM_MODEL = 'deepseek/deepseek-v4.1-flash';
// Local memory protection, not Command Code plan/token quotas. Text and
// image bytes are counted separately so screenshots cannot evict evidence.
// Match the QQ API's accepted inline-image envelope. A lower adapter cap
// would reject normal images already accepted and prepared by the bot.
export const MAX_BODY_BYTES = 48 * 1024 * 1024;
export const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const named = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));

export class HttpAdapterError extends Error {
  constructor(status, code, message = code) { super(message); Object.assign(this, { status, code }); }
}
const invalid = message => { throw new HttpAdapterError(422, 'unsupported_request', message); };

function imagePart(part) {
  // The QQ image builder uses DeepSeek's `original` detail. This endpoint
  // has no detail field: forward the complete original bytes for every mode.
  if (!only(part, ['type', 'image_url']) || !only(part.image_url, ['url', 'detail'])
    || (part.image_url.detail !== undefined && !['auto', 'high', 'low', 'original'].includes(part.image_url.detail))) return null;
  const url = part.image_url.url;
  if (typeof url !== 'string' || !url) return null;
  const data = url.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (data) return { type: 'image', image: url, mimeType: data[1] };
  try { const parsed = new URL(url); if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return { type: 'image', image: url }; } catch {}
  return null;
}
export function supportedMessageContent(message) {
  if (typeof message.content === 'string') return true;
  if (message.role === 'assistant' && message.content === null && message.tool_calls?.length) return true;
  return message.role === 'user' && Array.isArray(message.content) && message.content.length > 0
    && message.content.every(p => (only(p, ['type', 'text']) && p.type === 'text' && typeof p.text === 'string')
      || (p?.type === 'image_url' && Boolean(imagePart(p))));
}
export function transcriptBytes(messages) {
  return Buffer.byteLength(JSON.stringify(messages.map(m => ({ ...m, content: Array.isArray(m.content)
    ? m.content.map(p => p.type === 'image_url' ? { type: 'image_url' } : p) : m.content }))), 'utf8');
}

export function validateRequest(body) {
  if (!only(body, ['model', 'messages', 'stream', 'temperature', 'max_tokens', 'thinking', 'tools', 'tool_choice'])) invalid('Unsupported request field');
  if (body.model !== MODEL) invalid('Unsupported model');
  if (body.stream !== undefined && body.stream !== false) invalid('Client streaming is not supported');
  if (body.temperature !== undefined && (!Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2)) invalid('Invalid temperature');
  if (body.max_tokens !== undefined && (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1)) invalid('Invalid output token budget');
  if (body.thinking !== undefined && (!only(body.thinking, ['type']) || !['disabled', 'enabled'].includes(body.thinking.type))) invalid('Unsupported thinking options');
  if (body.tool_choice !== undefined && !['auto', 'none'].includes(body.tool_choice)) invalid('Required or named tool choice cannot be preserved');
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > 16)) invalid('Expected at most 16 tools');
  const declared = new Set();
  for (const tool of body.tools || []) {
    if (!only(tool, ['type', 'function']) || tool.type !== 'function'
      || !only(tool.function, ['name', 'description', 'parameters']) || !named(tool.function.name)
      || (tool.function.description !== undefined && typeof tool.function.description !== 'string')
      || !object(tool.function.parameters) || declared.has(tool.function.name)) invalid('Invalid or duplicate function declaration');
    declared.add(tool.function.name);
  }
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 100) invalid('Expected 1-100 messages');
  if (transcriptBytes(body.messages) > MAX_TRANSCRIPT_BYTES) invalid('Transcript too large');
  const pending = new Map(), used = new Set();
  for (const message of body.messages) {
    if (!only(message, ['role', 'content', 'tool_calls', 'tool_call_id', 'name', 'reasoning_content'])
      || !['system', 'user', 'assistant', 'tool'].includes(message.role)) invalid('Unsupported message');
    if (message.reasoning_content !== undefined && (message.role !== 'assistant' || typeof message.reasoning_content !== 'string')) invalid('Invalid assistant reasoning');
    if (message.role !== 'assistant' && message.tool_calls !== undefined) invalid('Only assistants can declare calls');
    if (message.role !== 'tool' && (message.tool_call_id !== undefined || message.name !== undefined)) invalid('Unexpected tool result fields');
    if (!supportedMessageContent(message)) invalid('Unsupported message content');
    if (message.role === 'tool') {
      if (!pending.has(message.tool_call_id) || (message.name !== undefined && message.name !== pending.get(message.tool_call_id))) invalid('Unmatched tool result');
      pending.delete(message.tool_call_id);
    } else if (pending.size && message.role !== 'system') invalid('Missing tool results');
    if (message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls) || !message.tool_calls.length || message.tool_calls.length > 16) invalid('Invalid tool calls');
      for (const call of message.tool_calls) {
        if (!only(call, ['id', 'type', 'function']) || !named(call.id) || call.type !== 'function'
          || !only(call.function, ['name', 'arguments']) || !named(call.function.name)
          || typeof call.function.arguments !== 'string' || used.has(call.id)) invalid('Invalid tool call');
        let args; try { args = JSON.parse(call.function.arguments); } catch { invalid('Tool arguments must be valid JSON'); }
        if (!object(args)) invalid('Tool arguments must be an object');
        used.add(call.id); pending.set(call.id, call.function.name);
      }
    }
  }
  if (pending.size || !['user', 'tool'].includes(body.messages.findLast(m => m.role !== 'system')?.role)) invalid('Expected a complete user or tool turn');
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_BODY_BYTES) invalid('Request too large');
  return body;
}

export function buildWireRequest(body, { sessionId, workingDir, platform = process.platform, date = new Date().toISOString().slice(0, 10) }) {
  validateRequest(body);
  const system = [], messages = [], names = new Map();
  for (const message of body.messages) {
    if (message.role === 'system') { system.push(message.content); continue; }
    const content = [];
    if (message.role === 'tool') {
      content.push({ type: 'tool-result', toolCallId: message.tool_call_id, toolName: names.get(message.tool_call_id),
        output: { type: 'text', value: message.content } });
    } else {
      if (message.reasoning_content) content.push({ type: 'reasoning', text: message.reasoning_content });
      if (Array.isArray(message.content)) content.push(...message.content.map(p => p.type === 'image_url' ? imagePart(p) : { type: 'text', text: p.text }));
      else if (message.content !== null && (message.content.length || !message.tool_calls?.length)) content.push({ type: 'text', text: message.content });
      for (const call of message.tool_calls || []) {
        names.set(call.id, call.function.name);
        content.push({ type: 'tool-call', toolCallId: call.id, toolName: call.function.name, input: JSON.parse(call.function.arguments) });
      }
    }
    messages.push({ role: message.role, content });
  }
  const tools = body.tool_choice === 'none' ? [] : (body.tools || []).map(({ function: f }) => ({
    name: f.name, description: f.description || '', input_schema: f.parameters,
  }));
  return {
    config: { workingDir, date, environment: platform, structure: [], isGitRepo: false, currentBranch: '', mainBranch: '', gitStatus: '', recentCommits: [] },
    memory: null, taste: null, skills: null, permissionMode: 'standard', threadId: sessionId,
    params: { model: UPSTREAM_MODEL, messages, system: system.join('\n\n') || ' ', tools,
      max_tokens: body.max_tokens ?? 800, stream: true, reasoning_effort: body.thinking?.type === 'enabled' ? 'medium' : 'off',
      ...(body.temperature !== undefined ? { temperature: body.temperature } : {}) },
  };
}

export function normalizeUsage(raw) {
  if (!object(raw)) return null;
  const input = raw.inputTokens, output = raw.outputTokens;
  if (![input, output].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  const cached = raw.inputTokenDetails?.cacheReadTokens ?? raw.cacheReadTokens;
  if (cached !== undefined) {
    if (!Number.isSafeInteger(cached) || cached < 0 || cached > input) return null;
    usage.prompt_tokens_details = { cached_tokens: cached };
  }
  return usage;
}

export function createCollector({ allowedTools = [], onUsage = () => {}, onEvent = () => {} } = {}) {
  let text = '', reasoning = '', usage = null, finished = false, reason = '';
  const calls = new Map(), provisional = new Set(), allowed = new Set(allowedTools);
  const meta = new Set(['start', 'start-step', 'text-start', 'text-end', 'reasoning-start', 'reasoning-end', 'response-metadata']);
  const bad = code => { throw new HttpAdapterError(502, code); };
  return {
    consume(event) {
      if (!object(event) || typeof event.type !== 'string') bad('invalid_upstream_event');
      onEvent(event.type);
      if (event.type === 'error' || event.type === 'abort') {
        let detail = event.error;
        if (typeof detail === 'string') { try { detail = JSON.parse(detail); } catch { detail = null; } }
        const status = Number(event.statusCode ?? detail?.statusCode ?? detail?.status ?? detail?.error?.status);
        if ([401, 402, 403, 429].includes(status)) throw new HttpAdapterError(status, `upstream_http_${status}`);
        bad('upstream_stream_error');
      }
      // The CLI protocol sends provider/cache metadata after the final answer.
      // These trailers cannot mutate text, tools, finish reason or token usage.
      if (['provider-metadata', 'cache-write-tokens'].includes(event.type)) return;
      if (finished) bad('event_after_finish');
      if (event.type === 'text-delta') {
        const delta = event.text ?? event.delta;
        if (typeof delta !== 'string') bad('invalid_text_delta');
        text += delta;
      } else if (event.type === 'reasoning-delta') {
        // Deliberately never reinterpret reasoning or ordinary text as tools.
        if (typeof event.text !== 'string' && typeof event.delta !== 'string') bad('invalid_reasoning_delta');
        reasoning += event.text ?? event.delta;
      } else if (event.type.startsWith('tool-input-')) {
        if (!['tool-input-start', 'tool-input-delta', 'tool-input-end'].includes(event.type) || !named(event.id)) bad('invalid_provisional_tool');
        if (!calls.has(event.id)) provisional.add(event.id);
      } else if (event.type === 'tool-call') {
        if (!named(event.toolCallId) || !named(event.toolName) || !allowed.has(event.toolName)
          || !object(event.input) || event.providerExecuted) bad('invalid_upstream_tool');
        const call = { id: event.toolCallId, type: 'function', function: { name: event.toolName, arguments: JSON.stringify(event.input) } };
        if (calls.has(call.id) && JSON.stringify(calls.get(call.id)) !== JSON.stringify(call)) bad('conflicting_tool_call');
        calls.set(call.id, call); provisional.delete(call.id);
        if (calls.size > 16) bad('too_many_tool_calls');
      } else if (event.type === 'finish' || event.type === 'finish-step') {
        const raw = event.totalUsage ?? event.usage;
        if (raw !== undefined) {
          const parsed = normalizeUsage(raw);
          if (!parsed) bad('invalid_upstream_usage');
          usage = parsed; onUsage(usage);
        }
        if (event.type === 'finish') { finished = true; reason = event.finishReason || event.rawFinishReason; }
      } else if (!meta.has(event.type)) bad('unknown_upstream_event');
    },
    result() {
      if (!finished) bad('incomplete_upstream_stream');
      if (!usage) bad('missing_upstream_usage');
      if (provisional.size) bad('incomplete_tool_call');
      if (!['stop', 'tool-calls'].includes(reason)) bad(reason === 'length' ? 'output_truncated' : 'unsupported_finish_reason');
      if (reason === 'tool-calls' && !calls.size) bad('missing_tool_call');
      if (calls.size && reason !== 'tool-calls') bad('unexpected_tool_finish');
      if (!calls.size && !text.trim()) bad('empty_upstream_response');
      return { message: { role: 'assistant', content: text, ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(calls.size ? { tool_calls: [...calls.values()] } : {}) },
        finishReason: calls.size ? 'tool_calls' : 'stop', usage };
    },
  };
}
