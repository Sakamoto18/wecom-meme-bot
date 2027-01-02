// The order here is receipt order. Classifiers, OCR and queued replies can
// finish in any order. Never derive a topic from word overlap or recency.
const TTL = 20 * 60_000;
const MAX_GROUPS = 128;
const MAX_THREADS = 3;
const WINDOW = 24;
const clip = (value, n) => typeof value === 'string' ? value.trim().slice(0, n) : '';

export class LiveDiscussion {
  groups = new Map();
  sequence = 0;

  constructor(now = Date.now) { this.now = now; }

  admit(key, payload) {
    const now = this.now();
    const state = this.groups.get(key) ?? { rows: [], threads: [] };
    this.groups.delete(key);
    this.groups.set(key, state);
    if (this.groups.size > MAX_GROUPS) this.groups.delete(this.groups.keys().next().value);
    state.rows = state.rows.filter(row => now - row.at < TTL);
    state.threads = state.threads.filter(thread => now - thread.at < TTL)
      .map(thread => ({ ...thread, anchors: thread.anchors.filter(row => now - row.at < TTL) }))
      .filter(thread => thread.anchors.length);
    const current = {
      id: ++this.sequence, at: now, messageId: clip(payload.messageId, 80),
      sender: clip(payload.senderName, 40), userId: clip(payload.userId, 80),
      text: clip(payload.text, 180),
      ...(payload.quotedMessageId ? { quote: clip(payload.quotedMessageId, 80) } : {}),
      ...(payload.mentions?.length ? { to: payload.mentions.slice(0, 6).map(p => clip(p.userId, 80)) } : {}),
      ...(payload.imageBase64s?.length ? { images: payload.imageBase64s.length } : {}),
    };
    const rows = [...new Map([...state.threads.flatMap(t => t.anchors), ...state.rows]
      .filter(row => !current.messageId || row.messageId !== current.messageId)
      .map(row => [row.id, row])).values()].sort((a, b) => a.id - b.id);
    const threads = state.threads.map(({ id, topic, focus, anchors }) => ({
      id, topic, focus, sources: anchors.map(row => row.id),
    }));
    const turn = { key, current, rows, threads };
    state.rows = [...state.rows, current].slice(-WINDOW);
    return turn;
  }

  // Retain at most two model-nominated source messages per topic beyond
  // the recent window. The planner must still select its own evidence.
  update(turn, result) {
    const state = this.groups.get(turn.key);
    const { current, threads, rows } = turn;
    if (!state?.rows.includes(current) || this.now() - current.at >= TTL) return;
    const topic = clip(result?.topic, 50), focus = clip(result?.focus, 80);
    const ids = result?.source_ids;
    if (!topic || !focus || !Array.isArray(ids) || !ids.length || ids.length > 2) return;
    const sources = new Map([...rows, current].map(row => [row.id, row]));
    const anchors = [...new Set(ids)].map(id => sources.get(id));
    if (anchors.some(row => !row || this.now() - row.at >= TTL)) return;
    const threadId = result.thread_id;
    if (threadId != null && !threads.some(t => t.id === threadId)) return;
    const id = threadId ?? current.id;
    const previous = state.threads.find(t => t.id === id);
    if (threadId != null && (!previous || previous.updated > current.id)) return;
    const thread = { id, topic, focus, anchors, at: current.at, updated: current.id };
    state.threads = [thread, ...state.threads.filter(t => t.id !== id)]
      .sort((a, b) => b.updated - a.updated).slice(0, MAX_THREADS);
    return { topic, focus, sources: anchors.map(row => row.id) };
  }
}

export function discussionContext(turn) {
  if (!turn) return;
  return { current_id: turn.current.id, threads: turn.threads,
    recent: turn.rows.map(({ at, ...row }) => ({ ...row, ageSeconds: Math.round((turn.current.at - at) / 1000) })) };
}

export function discussionHistory(turn) {
  // Never copy an OCR guess or generated topic into selectable user text.
  return (turn?.rows ?? []).filter(row => row.text).map(({ at, ...row }) => ({
    role: 'user', content: '【群聊原话，仅作背景】' + JSON.stringify(row),
  }));
}
