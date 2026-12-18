import { AsyncLocalStorage } from 'node:async_hooks';

// A single clock includes time in the group queue. Optional catalogues cannot
// each start a new 8–30 second timeout when an earlier stage was slow.
const turns = new AsyncLocalStorage();
export const QQ_TEXT_TARGET_MS = 30_000;
// Leave the second half for drafting, evidence review and QQ delivery.
const RETRIEVAL_MS = QQ_TEXT_TARGET_MS / 2;
const PREPARE_MS = 7_500;
const FINISH_MS = 18_000;
const extras = new Set(['tieba-style-recall', 'tieba-style-select', 'association-transfer',
  'mention-intent-reply', 'meme-recall', 'meme-recall-final', 'roco-route']);
const finishing = new Set(['longtu-semantic-retrieve', 'longtu-semantic-select',
  'tieba-style-output-review', 'meme-use-review']);

export async function withQqReplyBudget(task, now = Date.now) {
  const turn = { now, start: now(), skipped: new Set(), active: true };
  try { return await turns.run(turn, task); }
  finally { turn.active = false; }
}

export function qqRetrievalRemainingMs() {
  const turn = turns.getStore();
  return turn?.active ? Math.max(0, turn.start + RETRIEVAL_MS - turn.now()) : Infinity;
}

export function markQqReplyStarted() {
  const turn = turns.getStore();
  if (turn?.active) turn.queueMs = Math.max(0, turn.now() - turn.start);
}

export function qqReplyTiming() {
  const turn = turns.getStore();
  if (!turn?.active) return null;
  return { elapsedMs: Math.max(0, turn.now() - turn.start), queueMs: turn.queueMs ?? 0,
    skipped: [...turn.skipped] };
}

// Preserve explicit requests for knowledge. The model alone decides relevance.
// Drafts, factual verification, image understanding, tools, learning and media
// retain their original deadlines, even when an answer is already overdue.
export function setQqReplyKnowledge(plan) {
  const turn = turns.getStore();
  if (!turn?.active) return;
  turn.game = plan?.retrieval?.game === true;
  turn.meme = plan?.retrieval?.meme === true || plan?.knowledgeKind === 'meme';
}

export function budgetQqCall(options) {
  const turn = turns.getStore();
  const source = options.usageSource;
  if (!turn?.active || (!extras.has(source) && !finishing.has(source))) return options;
  if (turn.game && source === 'roco-route') return options;
  const now = turn.now();
  if (finishing.has(source)) turn.finishBy ??= Math.min(turn.start + FINISH_MS, now + 2_500);
  let end = finishing.has(source) ? turn.finishBy : turn.start + PREPARE_MS;
  if (turn.meme && (source === 'meme-recall' || source === 'meme-recall-final')) {
    // One clock for every batch and the final comparison. Even a slow image
    // turn gets a short attempt at explicit recall. A miss never forces a hit.
    turn.recallBy ??= now + Math.max(3_500, Math.min(7_500, qqRetrievalRemainingMs()));
    end = turn.recallBy;
  }
  const deadlineAt = Math.min(end, Number(options.deadlineAt) || Infinity,
    now + (options.timeoutMs ?? Infinity));
  if (deadlineAt - now < 1_000) {
    turn.skipped.add(source);
    // Handled by the existing optional selector fallbacks, before accounting
    // or opening an HTTP connection. Never trigger a paid provider retry.
    throw Object.assign(new Error('本轮可选检索时间已用完'), { name: 'ReplyBudgetExceeded' });
  }
  return { ...options, deadlineAt, timeoutMs: deadlineAt - now };
}
