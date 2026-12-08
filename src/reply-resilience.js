// Diagnostics and optional memory work must not consume a completed answer.
// Never use these wrappers for generation, safety checks, or usage accounting.
export function safeLogger(logger = console) {
  return Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(method => [method, (...args) => {
    try {
      const pending = logger?.[method]?.(...args);
      if (pending && typeof pending.then === 'function') Promise.resolve(pending).catch(() => {});
    } catch { /* A failed log sink cannot prevent delivery or provider fallback. */ }
  }]));
}

export async function optionalReplyEffect(logger, label, action) {
  try { return await action(); }
  catch { safeLogger(logger).warn(`QQ 可选回复后处理失败：${label}`); return undefined; }
}

const strings = value => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
const object = value => value && typeof value === 'object' && !Array.isArray(value);

export function normalizeReplyResult(result) {
  if (!object(result) || typeof result.mode !== 'string' || typeof result.answer !== 'string'
    || (!result.answer.trim() && result.mode !== 'learning-pending')) {
    throw new TypeError('回复结果缺少有效正文或模式');
  }
  // Preserve text verbatim and explicit learning-pending silence. Missing
  // diagnostic counts remain unknown; they are never fabricated as zero.
  return {
    ...result,
    naturalnessIssues: strings(result.naturalnessIssues),
    groundingQueries: strings(result.groundingQueries),
    references: strings(result.references),
    abstractAssociations: Array.isArray(result.abstractAssociations) ? result.abstractAssociations : [],
    searchResult: object(result.searchResult) ? result.searchResult : undefined,
    review: object(result.review) ? { ...result.review, issues: strings(result.review.issues) } : undefined,
  };
}
