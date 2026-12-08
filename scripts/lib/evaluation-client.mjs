import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { OpenAICompatibleChatClient } from '../../src/chat-client.js';
import { QqUsageTracker } from '../../src/qq-usage-tracker.js';

const positiveInteger = (value, fallback) => {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid evaluation request limit');
  return number;
};

// Live evaluation has its own key, hard HTTP-attempt limit and durable usage
// ledger. No production-key fallback, prompts, answers or credentials in logs.
export function createEvaluationClient({ env, output, ...options }) {
  const apiKey = String(env.LLM_EVAL_API_KEY || '').trim();
  if (!apiKey || apiKey === String(env.LLM_API_KEY || '').trim()) {
    throw new Error('Live evaluation requires a separate LLM_EVAL_API_KEY; production key reuse is disabled.');
  }
  if (!output) throw new Error('An evaluation report path is required');
  const maxRequests = positiveInteger(env.LLM_EVAL_MAX_REQUESTS, 20);
  const ledger = `${output}.usage.jsonl`;
  mkdirSync(path.dirname(ledger), { recursive: true });
  const record = event => appendFileSync(ledger, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
  const rawClient = new OpenAICompatibleChatClient({
    ...options, apiKey,
    baseUrl: env.LLM_EVAL_BASE_URL || env.LLM_BASE_URL || 'https://api.deepseek.com',
    model: env.LLM_EVAL_MODEL || env.LLM_MODEL || 'deepseek-flash',
  });
  const tracker = env.LLM_EVAL_USAGE_DATABASE_FILE
    ? new QqUsageTracker({ databaseFilePath: env.LLM_EVAL_USAGE_DATABASE_FILE }) : null;
  const client = rawClient;
  const usage = { requests: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  // Refuse to reset a previous run's cap or let two processes share its ledger.
  // A deliberate new paid run must have a distinct output path.
  writeFileSync(ledger, JSON.stringify({ at: new Date().toISOString(), kind: 'run',
    model: client.model, maxRequests }) + '\n', { flag: 'wx' });
  return {
    get isConfigured() { return client.isConfigured; },
    get model() { return client.model; },
    get usage() { return { ...usage, maxRequests, ledger }; },
    close() { tracker?.close(); },
    async complete(history, input, callOptions = {}) {
      let requestId, reservation;
      try { return await client.complete(history, input, {
        ...callOptions,
        usageSource: `evaluation/${callOptions.usageSource || 'model'}`,
        onBeforeUpstreamRequest: async info => {
          if (usage.requests >= maxRequests) throw new Error(`Evaluation request budget exhausted (${maxRequests})`);
          tracker?.finishLlmCall(reservation, { succeeded: false }); reservation = null;
          requestId = ++usage.requests;
          record({ kind: 'request', requestId, source: callOptions.usageSource || 'evaluation', model: info.model });
          await callOptions.onBeforeUpstreamRequest?.(info);
          reservation = tracker?.startLlmCall({ source: `evaluation/${callOptions.usageSource || 'model'}`, model: info.model });
        },
        onUsage: info => {
          tracker?.finishLlmCall(reservation, { usage: info.usage, succeeded: true }); reservation = null;
          const u = info.usage ?? {};
          const number = value => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
          const inputTokens = number(u.prompt_tokens ?? u.input_tokens);
          const outputTokens = number(u.completion_tokens ?? u.output_tokens);
          const cachedInputTokens = Math.min(inputTokens, number(u.prompt_cache_hit_tokens
            ?? u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? u.cached_tokens));
          usage.inputTokens += inputTokens;
          usage.outputTokens += outputTokens;
          usage.cachedInputTokens += cachedInputTokens;
          record({ kind: 'usage', requestId, source: callOptions.usageSource || 'evaluation',
            model: info.model, inputTokens, outputTokens, cachedInputTokens });
          callOptions.onUsage?.(info);
        },
      }); } finally { tracker?.finishLlmCall(reservation, { succeeded: false }); }
    },
  };
}
