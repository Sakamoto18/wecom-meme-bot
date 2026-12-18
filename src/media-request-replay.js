import { createHash } from 'node:crypto';

const failure = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });

// A token belongs to one bridge invocation, not to all deliveries of a QQ
// message. Only its transport retry may replay this result. Normal duplicate
// events still go through QqService's existing message deduplication.
export function createMediaRequestReplay({ ttlMs = 300_000, maxEntries = 256,
  maxBytes = 32 * 1024 * 1024, now = Date.now, mediaOnly = true, waitMs = 0 } = {}) {
  const entries = new Map();
  let bytes = 0;
  const validate = token => {
    if (typeof token !== 'string' || !/^[a-f0-9]{32}$/u.test(token)) {
      throw failure('请求标识无效', 400);
    }
  };
  const prune = () => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now()) {
        bytes -= entry.bytes;
        entries.delete(key);
      }
    }
  };
  const read = async (token, entry) => {
    if (!entry.pending) {
      if (entry.error) throw entry.error;
      return JSON.parse(entry.json);
    }
    if (!waitMs) return entry.pending;
    let timer;
    try {
      return await Promise.race([entry.pending, new Promise(resolve => {
        timer = setTimeout(() => resolve({ mode: 'reply-pending', request_id: token, messages: [] }), waitMs);
      })]);
    } finally { clearTimeout(timer); }
  };
  const run = async function (token, payload, execute) {
    if (!token || (mediaOnly && payload?.media_share !== true) || !payload.message_id) return execute();
    validate(token);
    prune();
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const previous = entries.get(token);
    if (previous) {
      if (previous.digest !== digest) throw failure('媒体请求标识对应的内容不一致');
      return read(token, previous);
    }
    // Never evict an accepted request to make room for another: an uncertain
    // first response must not turn its retry into a second execution.
    if (entries.size >= maxEntries) throw failure('媒体请求恢复队列已满，请稍后重试', 503);
    const entry = { digest, expiresAt: Infinity, bytes: 0, pending: null };
    entries.set(token, entry);
    entry.pending = Promise.resolve().then(execute).then(result => {
      const json = JSON.stringify(result);
      const size = Buffer.byteLength(json);
      if (bytes + size <= maxBytes) {
        entry.json = json;
        entry.bytes = size;
        bytes += size;
      } else {
        // Keep a small tombstone. The original response is still returned,
        // but an oversized response can never trigger blind re-execution.
        entry.error = failure('媒体结果超过恢复缓存容量，请重新分享');
      }
      return result;
    }).catch(error => {
      entry.error = error;
      throw error;
    }).finally(() => {
      entry.pending = null;
      entry.expiresAt = now() + ttlMs;
    });
    return read(token, entry);
  };
  // Polling only observes an accepted invocation; a missing/expired token can
  // never start another model request or replay a side effect.
  run.poll = async token => {
    validate(token);
    prune();
    const entry = entries.get(token);
    if (!entry) throw failure('请求结果不存在或已过期', 404);
    return read(token, entry);
  };
  return run;
}
