import { budgetQqCall } from './qq-reply-budget.js';
import { readFileSync } from 'node:fs';
import { currentReplySignal, waitForReplyPriority } from './reply-priority.js';
import { safeLogger } from './reply-resilience.js';
import { OpenAICompatibleChatClient, ChatProviderError, CHAT_CONTINUATION, buildMessages } from './chat-client.js';
import { MAX_TRANSCRIPT_BYTES, MAX_BODY_BYTES, supportedMessageContent, transcriptBytes } from '../services/commandcode-http-adapter/protocol.mjs';

export const COMMANDCODE_MODEL = 'commandcode-cli/deepseek-v4.1-flash';
export const COMMANDCODE_HTTP_MODEL = 'commandcode-http/deepseek-v4.1-flash';

export function httpCooldownMs(error) {
  // A slow/invalid response is evidence about this request, not an account
  // outage. In particular, 504 and output validation must not divert the
  // rest of a reply's catalogue calls to the paid provider.
  if (![401, 402, 403, 429].includes(error.status)) return 0;
  const knownWindow = [402, 429].includes(error.status)
    && ['five-hour', 'daily', 'weekly', 'monthly', 'local-daily'].includes(error.limitKind);
  const untilReset = knownWindow ? Number(error.quotaResetAt) - Date.now() : 0;
  if (Number.isFinite(untilReset) && untilReset > 0) return Math.max(1000, Math.min(35 * 86400_000, untilReset));
  // Unknown rate limits and repaired credentials must get another chance
  // promptly; an unverified Retry-After cannot lock Go out for hours.
  return Math.max(1000, Math.min(60_000, Number(error.retryAfterMs) || 60_000));
}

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
  return !httpIneligibilityReason(history, input, options);
}

export function httpIneligibilityReason(history, input, options = {}) {
  if (options.thinking && (!['disabled', 'enabled'].includes(options.thinking.type)
    || Object.keys(options.thinking).some(k => k !== 'type'))) return 'thinking-options';
  if (options.toolChoice !== undefined && !['auto', 'none'].includes(options.toolChoice)) return 'tool-choice';
  if (Number(options.timeoutMs ?? 60_000) <= 0
    || (Number(options.deadlineAt) > 0 && Number(options.deadlineAt) <= Date.now())) return 'remaining-time';
  if (!Number.isSafeInteger(options.maxTokens ?? 800) || Number(options.maxTokens ?? 800) < 1) return 'output-budget';
  if ((options.tools?.length ?? 0) > 16) return 'tool-count';
  const messages = buildMessages(history, input, options);
  if (messages.length > 100 || transcriptBytes(messages) > MAX_TRANSCRIPT_BYTES
    || Buffer.byteLength(JSON.stringify({ messages, tools: options.tools }), 'utf8') > MAX_BODY_BYTES - 1024) return 'transcript-size';
  return messages.every(m => ['system', 'user', 'assistant', 'tool'].includes(m.role)
      && supportedMessageContent(m)
      && Object.keys(m).every(k => ['role', 'content', 'tool_calls', 'tool_call_id', 'name', 'reasoning_content'].includes(k)))
    ? '' : 'message-capability';
}

export class SwitchableChatClient {
  constructor({ official, trial, httpTrial, routeFile = '', systemPrompt, logger = console }) {
    Object.assign(this, { official, trial, httpTrial, routeFile, systemPrompt, logger });
    this.logger = safeLogger(logger);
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
      const approved = value.validated === true || (value.mode === 'commandcode-http-trial' && value.userApprovedTrial === true);
      return ['commandcode-trial', 'commandcode-http-trial'].includes(value.mode) && approved ? value.mode : 'official';
    } catch { return 'official'; }
  }
  async complete(history, input, options = {}) {
    await waitForReplyPriority();
    currentReplySignal()?.throwIfAborted();
    options = budgetQqCall(options);
    if (this.route === 'commandcode-http-trial') {
      const source = /^[a-z0-9_-]{1,80}$/i.test(options.usageSource || '') ? options.usageSource : 'unspecified';
      const unsupported = httpIneligibilityReason(history, input, { ...options, systemPrompt: options.systemPrompt ?? this.systemPrompt });
      // Local adaptation/validation is not permission to spend on official.
      // Only a configured official route or an unavailable Go service falls back.
      if (unsupported) throw Object.assign(new ChatProviderError(`Go request cannot be represented: ${unsupported}`), { code: 'unsupported_local_request' });
      const bypass = Date.now() < this.httpCooldownUntil ? 'account-cooldown'
        : !this.httpTrial?.isConfigured ? 'not-configured' : '';
      if (bypass) {
        this.logger.log?.(`[chat-provider] official source=${source} reason=${bypass}; at=${new Date().toISOString()}`);
        return this.official.complete(history, input, options);
      }
      const started = Date.now();
      const deadlineAt = Math.min(Number(options.deadlineAt) || Infinity, started + Number(options.timeoutMs ?? 60_000));
      const available = deadlineAt - started;
      let toolExecuted = false, callerHookFailed = false;
      try {
        // Give Go the caller's full budget. The adapter owns concurrency and
        // queues recovery requests too; another in-flight request is not a
        // reason to send this one straight to official.
        const answer = await this.httpTrial.complete(history, input, { ...options, deadlineAt,
          timeoutMs: available,
          onBeforeUpstreamRequest: async info => {
            try { await options.onBeforeUpstreamRequest?.(info); } catch (error) { callerHookFailed = true; throw error; }
          },
          onUsage: info => {
            try { options.onUsage?.(info); } catch (error) { callerHookFailed = true; throw error; }
          },
          ...(typeof options.onToolCall === 'function' ? { onToolCall: async call => {
            toolExecuted = true; return options.onToolCall(call);
          } } : {}) });
        if (this.httpCooldownUntil > 0 && this.httpCooldownUntil <= started) {
          this.httpCooldownUntil = 0;
          this.logger.log?.(`[chat-provider] Go recovered source=${source}; at=${new Date().toISOString()}`);
        }
        return answer;
      } catch (error) {
        currentReplySignal()?.throwIfAborted();
        if (callerHookFailed || !(error instanceof ChatProviderError)) throw error;
        // Resume from the failed HTTP turn, preserving completed tools and
        // remaining budgets. Never replay a turn when no continuation exists.
        const cooldownMs = httpCooldownMs(error);
        if (cooldownMs) this.httpCooldownUntil = Math.max(this.httpCooldownUntil, Date.now() + cooldownMs);
        const remaining = deadlineAt - Date.now();
        const continuation = error[CHAT_CONTINUATION];
        if ((toolExecuted && !continuation) || remaining < 2000) throw error;
        this.logger.warn?.(`[chat-provider] Go request failed (${error.code || error.status || 'transport'}); official fallback; source=${source}; limit=${error.limitKind || 'none'}; cooldown=${Math.ceil(cooldownMs / 1000)}s; at=${new Date().toISOString()}`);
        return this.official.complete(history, input, { ...options, deadlineAt, timeoutMs: remaining,
          ...(continuation ? { [CHAT_CONTINUATION]: continuation } : {}) });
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
