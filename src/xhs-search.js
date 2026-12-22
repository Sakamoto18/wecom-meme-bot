import { randomUUID } from 'node:crypto';
import { currentReplyPriority, waitForReplyPriority } from './reply-priority.js';

const clean = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, max) : '';

export function xhsNoteIdentity(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !['www.xiaohongshu.com', 'xiaohongshu.com'].includes(url.hostname)) return '';
    return url.pathname.match(/^\/(?:explore|discovery\/item|search_result)\/([a-zA-Z0-9]+)\/?$/u)?.[1] || '';
  } catch { return ''; }
}

export function normalizeXhsSearchResults(rows, limit = 3) {
  const seen = new Set();
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const noteId = xhsNoteIdentity(row?.url);
    if (!noteId || seen.has(noteId) || (row.noteId && row.noteId !== noteId)) return [];
    const body = clean(row.body, 1800);
    const title = clean(row.title, 180);
    const comments = (Array.isArray(row.comments) ? row.comments : []).slice(0, 5)
      .map(item => ({ id: clean(item.id, 80), text: clean(item.text, 240) })).filter(item => item.text);
    const imageText = (Array.isArray(row.imageText) ? row.imageText : []).slice(0, 2)
      .map(item => ({ imageIndex: Number.isInteger(item.imageIndex) ? item.imageIndex : 0,
        text: clean(item.text, 900) })).filter(item => item.text);
    if (!title && !body && !imageText.length && !comments.length) return [];
    seen.add(noteId);
    const readStatus = {
      body: row.readStatus?.body === 'read' ? 'read' : 'unread',
      images: clean(row.readStatus?.images, 60) || 'unread',
      comments: clean(row.readStatus?.comments, 60) || 'unread',
      video: 'unread',
    };
    const description = [
      body ? `${readStatus.body === 'read' ? '笔记正文摘录' : '搜索卡片摘要'}：${body}` : '',
      ...imageText.map(item => `图片${item.imageIndex + 1} OCR（可能误读）：${item.text}`),
      ...comments.map(item => `评论${item.id ? ` ${item.id}` : ''}（网友表达）：${item.text}`),
      `读取范围：正文=${readStatus.body}；图片=${readStatus.images}；评论=${readStatus.comments}；视频未观看。`,
    ].filter(Boolean).join('\n');
    return [{ title, url: row.url, canonicalUrl: `https://www.xiaohongshu.com/explore/${noteId}`,
      noteId, author: clean(row.author, 120), publishedDate: clean(row.publishedDate, 80),
      description, body, comments, imageText, readStatus, contentSource: 'xiaohongshu-browser' }];
  }).slice(0, limit);
}

export class XhsSearchClient {
  constructor(options = {}) {
    this.endpoint = String(options.endpoint || '').trim();
    this.enabled = options.enabled !== false && Boolean(this.endpoint);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 38_000;
    this.maxResults = Math.max(1, Math.min(3, options.maxResults || 3));
    this.now = options.now ?? Date.now;
    this.cache = new Map();
    this.pending = new Map();
    this.cooldownUntil = 0;
    this.cooldownCode = '';
  }

  async search(query, options = {}) {
    if (!this.enabled) throw new Error('小红书搜索未配置');
    query = String(query ?? '').trim().slice(0, 240);
    if (!query) return { results: [], resultCount: 0, fromCache: false };
    const key = JSON.stringify([query.normalize('NFKC'), options.mode === 'current',
      options.xhsReadImages === true, options.xhsIncludeComments === true]);
    const cached = this.cache.get(key);
    if (!options.forceRefresh && cached?.expiresAt > this.now()) return { ...cached.value, fromCache: true };
    if (this.pending.has(key)) return { ...await this.pending.get(key), fromCache: true };
    if (this.cooldownUntil > this.now()) throw new Error(`小红书搜索暂不可用（${this.cooldownCode}）`);
    // Wait before publishing the task so a foreground caller cannot wait on itself.
    await waitForReplyPriority();
    if (this.pending.has(key)) return { ...await this.pending.get(key), fromCache: true };
    const ready = this.cache.get(key);
    if (!options.forceRefresh && ready?.expiresAt > this.now()) return { ...ready.value, fromCache: true };
    const request = this.fetchResults(query, options);
    this.pending.set(key, request);
    try {
      const value = await request;
      for (const [cacheKey, entry] of this.cache) if (entry.expiresAt <= this.now()) this.cache.delete(cacheKey);
      while (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value);
      // Missing details or an empty page are retried soon, never cached for hours.
      const complete = value.results.length && value.results.every(row => row.readStatus.body === 'read') && !value.partial;
      this.cache.set(key, { value, expiresAt: this.now() + (complete
        ? (options.mode === 'current' ? 60_000 : 30 * 60_000) : 30_000) });
      return value;
    } finally { this.pending.delete(key); }
  }

  async fetchResults(query, options) {
    const info = { requestId: randomUUID(), provider: 'xiaohongshu', searchType: 'browser',
      endpoint: this.endpoint, query, requestedResults: this.maxResults };
    let started = false, succeeded = false, resultCount = 0, errorStatus = 0;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref();
    try {
      options.onBeforeUpstreamRequest?.(info);
      started = true;
      const response = await this.fetchImpl(this.endpoint, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ query, limit: this.maxResults,
          priority: currentReplyPriority() === 'foreground' ? 1
            : options.usageSource === 'web-meme-learning-search' ? 3 : 2,
          read_images: options.xhsReadImages === true,
          include_comments: options.xhsIncludeComments === true }) });
      errorStatus = response.ok ? 0 : response.status;
      if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new Error(`小红书搜索 HTTP ${response.status}`); }
      const payload = await response.json();
      controller.signal.throwIfAborted();
      if (payload.status !== 'success') {
        const code = ['login_required', 'challenge', 'busy', 'timeout', 'unavailable'].includes(payload.code) ? payload.code : 'unavailable';
        this.cooldownCode = code;
        this.cooldownUntil = this.now() + (['login_required', 'challenge'].includes(code) ? 60_000 : 10_000);
        throw new Error(`小红书搜索暂不可用（${code}）`);
      }
      const results = normalizeXhsSearchResults(payload.results, this.maxResults);
      succeeded = true; resultCount = results.length;
      return { query, results, resultCount, rawResultCount: resultCount, retainedResultCount: resultCount,
        endpoint: this.endpoint, fromCache: false, partial: payload.partial === true };
    } catch (error) {
      if (error?.name === 'QqUsageLimitError') throw error;
      // Neither browser payloads nor network errors may echo session/signed URLs.
      if (controller.signal.aborted) throw new Error('小红书搜索超时');
      if (String(error.message).startsWith('小红书搜索')) throw error;
      throw new Error('小红书搜索请求失败');
    } finally {
      clearTimeout(timer);
      if (started) options.onUpstreamRequest?.({ ...info, succeeded, resultCount, errorStatus });
    }
  }
}
