import { createHash } from 'node:crypto';

const failure = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });

// A token belongs to one bridge invocation, not to all deliveries of a QQ
// message. Only its transport retry may replay this result. Normal duplicate
// events still go through QqService's existing message deduplication.
export function createMediaRequestReplay({ ttlMs = 300_000, maxEntries = 256,
  maxBytes = 32 * 1024 * 1024, now = Date.now } = {}) {
  const entries = new Map();
  let bytes = 0;
  return async function run(token, payload, execute) {
    if (!token || payload?.media_share !== true || !payload.message_id) return execute();
    if (typeof token !== 'string' || !/^[a-f0-9]{32}$/u.test(token)) {
      throw failure('媒体请求标识无效', 400);
    }
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now()) {
        bytes -= entry.bytes;
        entries.delete(key);
      }
    }
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const previous = entries.get(token);
    if (previous) {
      if (previous.digest !== digest) throw failure('媒体请求标识对应的内容不一致');
      if (previous.pending) return previous.pending;
      if (previous.error) throw previous.error;
      return JSON.parse(previous.json);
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
    return entry.pending;
  };
}
