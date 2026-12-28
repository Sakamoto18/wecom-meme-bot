// Only collect related messages by the same speaker for the same bot and group.
// No send pacing: a bare @ waits silently; actual questions start immediately.
export class QqFollowupTurns {
  constructor({ now = Date.now, windowMs = 30_000, judge = () => false } = {}) {
    this.judge = judge;
    this.reviews = new Map();
    this.now = now;
    this.windowMs = windowMs;
    this.turns = new Map();
  }

  trackProactive(payload, decision) {
    if (!payload.botUserId || !payload.observeOnly || payload.addressedToOtherBot
      || payload.mentions.some(p => p.userId !== payload.botUserId)
      || payload.forwardedText || payload.quotedForwardedText
      || payload.forwardImageBase64s?.length || payload.quotedForwardImageBase64s?.length) return null;
    const key = JSON.stringify([payload.botUserId, payload.groupId, payload.userId]);
    if (this.turns.has(key) || this.reviews.has(key) || this.turns.size >= 1000) return null;
    // Start only after the ordinary admission gates have agreed to speak.
    // A continuation must retain that optional status and never invent an @.
    return this.collect(key, null, { ...payload }, decision);
  }

  accept(payload, options = {}) {
    if (payload.messageType !== 'group' || !payload.botUserId || options.peer) return null;
    const key = JSON.stringify([payload.botUserId, payload.groupId, payload.userId]);
    // Only overlapping turns by this speaker need asynchronous arbitration.
    // Other speakers and stop commands must not queue behind the model.
    const earlier = this.reviews.get(key);
    const admit = () => this.admit(key, payload, options);
    const result = earlier && !options.command ? earlier.then(admit, admit) : admit();
    if (!result?.then) return result;
    this.reviews.set(key, result);
    return result.finally(() => {
      if (this.reviews.get(key) === result) this.reviews.delete(key);
    });
  }

  admit(key, payload, { direct = false, command = false } = {}) {
    for (const [id, turn] of this.turns) if (this.now() - turn.updatedAt > (turn.base ? 120_000 : this.windowMs)) this.turns.delete(id);
    const turn = this.turns.get(key);
    if (payload.messageId && turn?.ids.has(payload.messageId)) return { duplicate: true };
    if (payload.addressedToOtherBot) {
      // Stop collecting on the old request without cancelling its answer.
      this.turns.delete(key);
      return null;
    }
    // A supplied record is a separate evidence bundle: its image indices refer
    // to exact ordered occurrences, including duplicates. Ordinary follow-up
    // merging deduplicates/caps images and would corrupt that correspondence.
    if (payload.forwardedText || payload.quotedForwardedText
      || payload.forwardImageBase64s?.length || payload.quotedForwardImageBase64s?.length) {
      if (turn && direct) this.turns.delete(key);
      return null;
    }
    if (command || payload.mentions.some(p => p.userId !== payload.botUserId)
      || (!turn?.base && !direct && payload.quotedAuthor && payload.quotedAuthor.userId !== payload.botUserId)) {
      return null;
    }
    if (!turn && !direct) return null;
    // A nudge or a non-text event with no usable attachment cannot own
    // delivery of an existing answer. Leave that answer in flight.
    if (turn?.base && payload.pureBotMention) return { waiting: true };
    if (turn && !payload.pureBotMention && !payload.text
      && !payload.imageBase64s?.length && !payload.quotedImageBase64s?.length) return null;
    if (turn?.base) {
      const apply = related => {
        // The old answer may have finished during review. Never resurrect it
        // or cancel a replacement that now owns this key.
        if (this.turns.get(key) !== turn) {
          if (this.turns.has(key) || (!direct && (related !== true || turn.activeDecision))) return null;
          return this.collect(key, null, payload);
        }
        if (related === true) return this.collect(key, turn, payload);
        this.turns.delete(key);
        return direct ? this.collect(key, null, payload) : null;
      };
      if (turn.count >= 5 || turn.parts.join('\n').length + payload.text.length + 1 > 6000
        || ['imageBase64s', 'quotedImageBase64s'].some(field =>
          new Set([...(turn.base[field] || []), ...(payload[field] || [])]).size > 4)) return apply(false);
      try {
        const verdict = this.judge(turn.base, payload);
        return verdict?.then ? verdict.then(apply, () => apply(false)) : apply(verdict);
      } catch { return apply(false); }
    }
    return this.collect(key, turn, payload);
  }

  collect(key, turn, payload, activeDecision = null) {
    if (!turn) {
      turn = { count: 0, ids: new Set(), parts: [], base: null, activeDecision, updatedAt: this.now() };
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
      // Keep each original message and owner when the selected pair is
      // folded into one request. Quoting B must not reattribute A's picture.
      payload.imageOrigins = {};
      for (const field of ['imageBase64s', 'quotedImageBase64s']) {
        const images = new Map();
        for (const part of [previous, payload]) {
          const source = field === 'quotedImageBase64s'
            ? { messageId: part.quotedMessageId, userId: part.quotedAuthor?.userId, name: part.quotedAuthor?.name }
            : { messageId: part.messageId, userId: part.userId, name: part.senderName };
          for (const [i, data] of (part[field] ?? []).entries()) {
            if (!images.has(data)) images.set(data, part.imageOrigins?.[field]?.[i] ?? source);
          }
        }
        payload[field] = [...images.keys()];
        payload.imageOrigins[field] = [...images.values()];
      }
      if (!payload.quotedMessageId && !payload.quotedAuthor && !payload.quotedText) {
        for (const field of ['quotedText', 'quotedMessageId', 'quotedAuthor']) payload[field] = previous[field];
      } else if (previous.quotedText && previous.quotedMessageId !== payload.quotedMessageId) {
        payload.quotedText = [
          `此前引用（${previous.quotedAuthor?.name || '群友'}）：${previous.quotedText}`,
          `本次引用：${payload.quotedText || ''}`,
        ].join('\n');
      }
      payload.hasImage ||= previous.hasImage;
      payload.imageBase64 = payload.imageBase64s[0] || '';
      payload.quotedImageBase64 = payload.quotedImageBase64s[0] || '';
    }
    payload.text = turn.parts.join('\n').slice(0, 6000);
    payload.pureBotMention = false;
    if (turn.activeDecision && payload.observeOnly) {
      payload.mergedActiveDecision = turn.activeDecision;
    } else {
      turn.activeDecision = null;
      payload.observeOnly = false;
      if (!payload.mentions.some(p => p.userId === payload.botUserId)) payload.mentions.push({ userId: payload.botUserId, name: '' });
    }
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
