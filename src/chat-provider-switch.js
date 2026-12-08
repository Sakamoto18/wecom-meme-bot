import { readFileSync } from 'node:fs';
import { OpenAICompatibleChatClient, buildMessages } from './chat-client.js';

export const COMMANDCODE_MODEL = 'commandcode-cli/deepseek-v4.1-flash';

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

export class SwitchableChatClient {
  constructor({ official, trial, routeFile = '', systemPrompt, logger = console }) {
    Object.assign(this, { official, trial, routeFile, systemPrompt, logger });
  }
  get isConfigured() { return this.official.isConfigured; }
  // Existing health and auxiliary DeepSeek routing continue to describe the
  // official configuration. Calls are recorded by the selected concrete client.
  get model() { return this.official.model; }
  get route() {
    if (!this.routeFile) return 'official';
    try {
      const value = JSON.parse(readFileSync(this.routeFile, 'utf8').replace(/^\uFEFF/, ''));
      return value.mode === 'commandcode-trial' && value.validated === true ? 'commandcode-trial' : 'official';
    } catch { return 'official'; }
  }
  complete(history, input, options = {}) {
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
  return new SwitchableChatClient({ official, trial, routeFile: env.QQ_LLM_ROUTE_FILE || '', systemPrompt, logger });
}
