import { readFileSync } from 'node:fs';
import { OpenAICompatibleChatClient, ChatProviderError, buildMessages } from './chat-client.js';

export const COMMANDCODE_MODEL = 'commandcode-cli/deepseek-v4.1-flash';
export const COMMANDCODE_HTTP_MODEL = 'commandcode-http/deepseek-v4.1-flash';

// Capability decisions concern explicit protocol fields, never keywords in a
// person's message. Each concrete client owns its own accounting wrapper.
export function cliEligible(history, input, options = {}) {
  if (options.tools?.length || options.thinking?.type === 'enabled'
    || Number(options.timeoutMs || 60_000) < 45_000 || Number(options.maxTokens || 800) > 4096
    || (Number(options.deadlineAt) > 0 && Number(options.deadlineAt) - Date.now() < 45_000)) return false;
  const messages = buildMessages(history, input, options);
  if (messages.length > 100 || Buffer.byteLength(JSON.stringify(messages), 'utf8') > 128 * 1024) return false;
  return messages.every(m => ['system', 'user', 'assistant'].includes(m.role)
    && typeof m.content === 'string' && Object.keys(m).every(k => ['role', 'content'].includes(k)));
}

export function httpEligible(history, input, options = {}) {
  if ((options.thinking && (options.thinking.type !== 'disabled' || Object.keys(options.thinking).some(k => k !== 'type')))
    || (options.toolChoice !== undefined && !['auto', 'none'].includes(options.toolChoice))
    || Number(options.timeoutMs ?? 60_000) < 15_000 || Number(options.maxTokens ?? 800) > 4096
    || (Number(options.deadlineAt) > 0 && Number(options.deadlineAt) - Date.now() < 15_000)
    || (options.tools?.length ?? 0) > 16) return false;
  const messages = buildMessages(history, input, options);
  return messages.length <= 100 && Buffer.byteLength(JSON.stringify(messages), 'utf8') <= 128 * 1024
    && messages.every(m => ['system', 'user', 'assistant', 'tool'].includes(m.role)
      && (typeof m.content === 'string' || (m.role === 'assistant' && m.content === null && m.tool_calls?.length))
      && Object.keys(m).every(k => ['role', 'content', 'tool_calls', 'tool_call_id', 'name'].includes(k)));
}

export class SwitchableChatClient {
  constructor({ official, trial, httpTrial, routeFile = '', systemPrompt, logger = console }) {
    Object.assign(this, { official, trial, httpTrial, routeFile, systemPrompt, logger });
    this.httpCooldownUntil = 0;
  }
  get isConfigured() { return this.official.isConfigured; }
  // Existing health and auxiliary DeepSeek routing continue to describe the
  // official configuration. Calls are recorded by the selected concrete client.
  get model() { return this.official.model; }
  get route() {
    if (!this.routeFile) return 'official';
    try {
      const value = JSON.parse(readFileSync(this.routeFile, 'utf8').replace(/^\uFEFF/, ''));
      return ['commandcode-trial', 'commandcode-http-trial'].includes(value.mode) && value.validated === true ? value.mode : 'official';
    } catch { return 'official'; }
  }
  async complete(history, input, options = {}) {
    if (this.route === 'commandcode-http-trial') {
      if (Date.now() < this.httpCooldownUntil || !this.httpTrial?.isConfigured
        || !httpEligible(history, input, { ...options, systemPrompt: options.systemPrompt ?? this.systemPrompt })) {
        return this.official.complete(history, input, options);
      }
      const started = Date.now();
      const deadlineAt = Math.min(Number(options.deadlineAt) || Infinity, started + Number(options.timeoutMs ?? 60_000));
      let toolExecuted = false, callerHookFailed = false;
      try {
        return await this.httpTrial.complete(history, input, { ...options, deadlineAt, timeoutMs: deadlineAt - started,
          onBeforeUpstreamRequest: async info => {
            try { await options.onBeforeUpstreamRequest?.(info); } catch (error) { callerHookFailed = true; throw error; }
          },
          onUsage: info => {
            try { options.onUsage?.(info); } catch (error) { callerHookFailed = true; throw error; }
          },
          ...(typeof options.onToolCall === 'function' ? { onToolCall: async call => {
            toolExecuted = true; return options.onToolCall(call);
          } } : {}) });
      } catch (error) {
        if (callerHookFailed || !(error instanceof ChatProviderError)) throw error;
        // One provider fallback, counted by its own tracker. Never replay a
        // turn after any tool handler ran, and never extend the caller's time.
        this.httpCooldownUntil = Date.now() + 60_000;
        const remaining = deadlineAt - Date.now();
        if (toolExecuted || remaining < 2000) throw error;
        this.logger.warn?.('[chat-provider] HTTP trial failed; using official once; cooling down 60s');
        return this.official.complete(history, input, { ...options, deadlineAt, timeoutMs: remaining });
      }
    }
    if (this.route !== 'commandcode-trial' || !cliEligible(history, input,
      { ...options, systemPrompt: options.systemPrompt ?? this.systemPrompt })) return this.official.complete(history, input, options);
    if (!this.trial?.isConfigured) throw Error('Command Code trial is not configured; switch back to official');
    // Never retry a failed CLI request against a paid provider implicitly.
    return this.trial.complete(history, input, options);
  }
}

export function createSwitchableChatClient({ env, tracker, systemPrompt, fetchImpl, logger }) {
  const official = tracker.wrapChatClient(new OpenAICompatibleChatClient({ apiKey: env.LLM_API_KEY,
    baseUrl: env.LLM_BASE_URL || 'https://api.deepseek.com', model: env.LLM_MODEL || 'deepseek-chat', systemPrompt, fetchImpl }));
  const trial = tracker.wrapChatClient(new OpenAICompatibleChatClient({ apiKey: env.COMMANDCODE_ADAPTER_TOKEN,
    baseUrl: env.COMMANDCODE_ADAPTER_BASE_URL || 'http://127.0.0.1:8795/v1',
    model: COMMANDCODE_MODEL, systemPrompt, fetchImpl }));
  const httpTrial = tracker.wrapChatClient(new OpenAICompatibleChatClient({ apiKey: env.COMMANDCODE_HTTP_TOKEN,
    baseUrl: env.COMMANDCODE_HTTP_BASE_URL || 'http://127.0.0.1:8796/v1', model: COMMANDCODE_HTTP_MODEL, systemPrompt, fetchImpl }));
  return new SwitchableChatClient({ official, trial, httpTrial, routeFile: env.QQ_LLM_ROUTE_FILE || '', systemPrompt, logger });
}
