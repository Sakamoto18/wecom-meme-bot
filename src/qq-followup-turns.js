// Collect only the addressed human's next messages, before the per-group queue.
// No send pacing: a bare @ waits silently; actual questions start immediately.
export class QqFollowupTurns {
  constructor({ now = Date.now, windowMs = 30_000 } = {}) {
    this.now = now;
    this.windowMs = windowMs;
    this.turns = new Map();
  }

  accept(payload, { direct = false, peer = false, command = false } = {}) {
    if (payload.messageType !== 'group' || !payload.botUserId || peer) return null;
    const key = JSON.stringify([payload.botUserId, payload.groupId, payload.userId]);
    for (const [id, turn] of this.turns) if (this.now() - turn.updatedAt > (turn.base ? 120_000 : this.windowMs)) this.turns.delete(id);
    let turn = this.turns.get(key);
    if (payload.messageId && turn?.ids.has(payload.messageId)) return { duplicate: true };
    // A new recipient, a different quoted message, or a second independent
    // upload ends automatic collection. Keep the pending answer alive and
    // let the new turn select any relevant history instead of splicing pixels.
    if (turn && (payload.addressedToOtherBot
      || (turn.base?.hasImage && payload.imageBase64s?.length)
      || (payload.quotedMessageId && turn.base && payload.quotedMessageId !== turn.base.quotedMessageId))) {
      this.turns.delete(key);
      turn = null;
    }
    if (payload.addressedToOtherBot) return null;
    // A supplied record is a separate evidence bundle: its image indices refer
    // to exact ordered occurrences, including duplicates. Ordinary follow-up
    // merging deduplicates/caps images and would corrupt that correspondence.
    if (payload.forwardedText || payload.quotedForwardedText
      || payload.forwardImageBase64s?.length || payload.quotedForwardImageBase64s?.length) {
      if (turn && direct) {
        turn.controller?.abort();
        this.turns.delete(key);
      }
      return null;
    }
    if (command || payload.mentions.some(p => p.userId !== payload.botUserId)
      || (payload.quotedAuthor && payload.quotedAuthor.userId !== payload.botUserId)) {
      return null;
    }
    if (!turn && !direct) return null;
    // A nudge or a non-text event with no usable attachment cannot own
    // delivery of an existing answer. Leave that answer in flight.
    if (turn?.base && payload.pureBotMention) return { waiting: true };
    if (turn && !payload.pureBotMention && !payload.text
      && !payload.imageBase64s?.length && !payload.quotedImageBase64s?.length) return null;
    if (turn?.count >= 5) return null;
    if (!turn) {
      turn = { count: 0, ids: new Set(), parts: [], base: null, updatedAt: this.now() };
      if (this.turns.size >= 1000) this.turns.delete(this.turns.keys().next().value);
      this.turns.set(key, turn);
    }
    turn.count++; turn.updatedAt = this.now();
    if (payload.messageId) turn.ids.add(payload.messageId);
    if (payload.pureBotMention) {
      turn.context = payload.recentGroupContext;
      return { waiting: true };
    }
    if (payload.text) turn.parts.push(payload.text);
    const previous = turn.base;
    if (!payload.recentGroupContext?.messages?.length && turn.context) payload.recentGroupContext = turn.context;
    if (previous) {
      for (const field of ['imageBase64s', 'quotedImageBase64s', 'forwardImageBase64s', 'quotedForwardImageBase64s']) {
        payload[field] = [...new Set([...(previous[field] || []), ...(payload[field] || [])])].slice(0, 4);
      }
      for (const field of ['quotedText', 'quotedMessageId', 'quotedAuthor', 'forwardedText', 'quotedForwardedText']) {
        if (!payload[field]) payload[field] = previous[field];
      }
      payload.hasImage ||= previous.hasImage;
      payload.imageBase64 = payload.imageBase64s[0] || '';
      payload.quotedImageBase64 = payload.quotedImageBase64s[0] || '';
    }
    payload.text = turn.parts.join('\n').slice(0, 6000);
    payload.pureBotMention = false;
    payload.observeOnly = false;
    if (!payload.mentions.some(p => p.userId === payload.botUserId)) payload.mentions.push({ userId: payload.botUserId, name: '' });
    // Abort only after a replacement has been fully assembled. In particular
    // a bare mention must never steal the only request that can send a reply.
    const previousController = turn.controller;
    const controller = turn.controller = new AbortController();
    const stale = () => controller.signal.aborted;
    payload.followupStale = stale;
    turn.base = { ...payload };
    previousController?.abort();
    return { signal: controller.signal, stale,
      finish: () => { if (!stale() && this.turns.get(key) === turn) this.turns.delete(key); } };
  }
}
