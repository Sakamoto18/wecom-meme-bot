// Seed the old persisted schema without restoring a retired runtime writer.
export function seedHistoricalUsage(tracker, {
  groupId = '', source = 'jev-style', model = 'qwen3.7-plus',
  inputTokens = 1000, cachedInputTokens = 0, outputTokens = 100,
  costCny = 0.0028, succeeded = true, latencyMs = 0,
} = {}) {
  tracker.ensureOpen().prepare(`INSERT INTO qq_usage_events
    (created_at, group_id, kind, source, model, allowed, succeeded,
     input_tokens, cached_input_tokens, output_tokens, total_tokens, estimated_cost_cny, latency_ms)
    VALUES (?, ?, 'jev', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`)
    .run(tracker.now(), groupId, source, model, Number(succeeded), inputTokens,
      cachedInputTokens, outputTokens, inputTokens + outputTokens, costCny, latencyMs);
}
