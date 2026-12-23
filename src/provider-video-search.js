import { availableParallelism } from 'node:os';
import { buildBilibiliWbiParams } from './bilibili-ai-summary.js';
import { createBilibiliSessionProvider } from './bilibili-session-provider.js';

const COVER_DOMAINS = {
  bilibili: ['hdslb.com', 'biliimg.com'],
  douyin: ['douyinpic.com', 'douyincdn.com', 'byteimg.com', 'pstatp.com'],
  xiaohongshu: ['xhscdn.com'],
};
export const VIDEO_PROVIDERS = Object.keys(COVER_DOMAINS);

// Use the same site search as video learning, with the user's unmodified
// query. This leaves the two browser-heavy providers room to load on Windows.
export async function bilibiliSearch(query, session, fetchImpl, parentSignal, limit = 5) {
  const deadline = AbortSignal.timeout(8500);
  const signal = parentSignal ? AbortSignal.any([deadline, parentSignal]) : deadline;
  const cookie = await session();
  signal.throwIfAborted();
  const headers = {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    referer: 'https://www.bilibili.com/', ...(cookie ? { cookie } : {}),
  };
  const get = async path => {
    const res = await fetchImpl(new URL(path, 'https://api.bilibili.com/'), { headers, signal, redirect: 'error' });
    if (!res.ok) throw Error('unavailable');
    return res.json();
  };
  const keys = (await get('/x/web-interface/nav'))?.data?.wbi_img;
  if (!keys?.img_url || !keys?.sub_url) throw Error('unavailable');
  const params = buildBilibiliWbiParams({ search_type: 'video', keyword: query, page: 1 }, keys.img_url, keys.sub_url);
  const { code, data } = await get('/x/web-interface/wbi/search/type?' + new URLSearchParams(params));
  if (code !== 0 || !Array.isArray(data?.result)) throw Error('unavailable');
  const items = [];
  for (const row of data.result.slice(0, 20)) {
    if (!/^BV[0-9A-Za-z]{10}$/.test(row?.bvid) || row.type !== 'video' || !row.title) continue;
    const title = String(row.title).replace(/<[^>]*>/g, '').trim().slice(0, 220);
    if (!title) continue;
    items.push({ title, author: String(row.author || '').slice(0, 100),
      description: String(row.description || '').slice(0, 320), publishedAt: row.pubdate,
      url: 'https://www.bilibili.com/video/' + row.bvid, cover: row.pic,
      duration: row.duration, source: 'site-api' });
    if (items.length === limit) break;
  }
  if (data.result.length && !items.length) throw Error('unavailable');
  return items;
}

// A consumer owns only its subscription. The final departing consumer also
// cancels the upstream fetch (or removes it before it gets a browser slot).
function subscribe(entry, signal) {
  entry.users++;
  return new Promise((resolve, reject) => {
    let attached = true;
    const finish = (done, value) => {
      if (!attached) return;
      attached = false;
      signal?.removeEventListener('abort', cancel);
      if (--entry.users === 0 && !entry.settled) entry.controller.abort();
      done(value);
    };
    const cancel = () => finish(reject, signal.reason);
    entry.task.then(value => finish(resolve, value), error => finish(reject, error));
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

export function createProviderVideoSearch(env = process.env, fetchImpl = fetch, {
  bilibiliSession = createBilibiliSessionProvider({ providerUrl: env.BILIBILI_PROVIDER_URL, timeoutMs: 5000 }),
  browserSlots = availableParallelism() <= 2 ? 1 : 2,
} = {}) {
  const endpoints = {
    bilibili: env.BILIBILI_PROVIDER_URL || env.DOUYIN_PROVIDER_URL,
    douyin: env.DOUYIN_PROVIDER_URL,
    xiaohongshu: env.XHS_PROVIDER_URL,
  };
  if (!Object.values(endpoints).some(Boolean)) return null;
  const cache = new Map();
  const pending = new Map();
  const cooldown = new Map();
  const waiting = [];
  let active = 0;

  // All three lookups start together. Only expensive page loads share a
  // small pool. Prefer the Bilibili fallback if its site API was unavailable.
  async function inBrowser(provider, params, signal, trace) {
    const queuedAt = Date.now();
    signal.throwIfAborted();
    if (active >= browserSlots) {
      if (waiting.length >= 4) throw Error('busy');
      await new Promise((resolve, reject) => {
        const remove = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          const index = waiting.indexOf(start);
          if (index >= 0) waiting.splice(index, 1);
        };
        const start = () => { remove(); resolve(); };
        const cancel = () => { remove(); reject(signal.reason); };
        const timer = setTimeout(() => { remove(); reject(Error('busy')); }, 36_000);
        signal.addEventListener('abort', cancel, { once: true });
        if (provider === 'bilibili') waiting.unshift(start);
        else waiting.push(start);
      });
    } else active++;
    try {
      signal.throwIfAborted();
      if (cooldown.get(provider)?.until > Date.now()) throw Error(cooldown.get(provider).reason);
      trace({ stage: 'browser-start', provider, queueMs: Date.now() - queuedAt });
      return await post(provider, params, signal);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  async function post(provider, params, signal) {
    const base = endpoints[provider];
    if (!VIDEO_PROVIDERS.includes(provider) || !base) throw Error('unconfigured');
    const timeout = AbortSignal.timeout(params.sample_id ? 39_000 : 35_000);
    const response = await fetchImpl(new URL('/video/search', base), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, ...params }), redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw Error('unavailable');
    const data = await response.json();
    signal?.throwIfAborted();
    if (data?.status !== 'success') {
      if (['login_required', 'challenge'].includes(data?.code)) {
        cooldown.set(provider, { until: Date.now() + 90_000, reason: data.code });
      }
      throw Error(data?.code || 'unavailable');
    }
    return data;
  }

  async function douyinPageClosed(signal) {
    try {
      const response = await fetchImpl(new URL('/login-status', endpoints.douyin), {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
      });
      if (!response.ok) return false;
      const status = await response.json();
      // With no open tab the Provider reports unknown, not a login verdict.
      return status?.browser_ready === true && status.manual_check === false
        && ['unknown', 'logged_in'].includes(status.state);
    } catch {
      return false;
    }
  }

  async function lookup(provider, query, visual, signal, trace) {
    const blocked = cooldown.get(provider);
    if (blocked?.until > Date.now()) {
      const retry = provider === 'douyin' && blocked.reason === 'challenge'
        && await douyinPageClosed(signal);
      signal.throwIfAborted();
      if (!retry || cooldown.get(provider) !== blocked) throw Error(blocked.reason);
      cooldown.delete(provider);
    }
    if (provider === 'bilibili' && bilibiliSession) {
      try {
        return { results: await bilibiliSearch(query, bilibiliSession, fetchImpl, signal) };
      } catch {
        // Keep the browser search as an independent same-site fallback.
      }
    }
    return inBrowser(provider, { query, visual }, signal, trace);
  }

  return {
    async search(provider, query, visual = false, { signal, forceRefresh = false, trace = () => {} } = {}) {
      signal?.throwIfAborted();
      const key = JSON.stringify([provider, query, visual]);
      const cached = cache.get(key);
      if (!forceRefresh && cached?.expires > Date.now()) {
        trace({ stage: 'candidate-cache', provider, count: cached.rows.length });
        return cached.rows;
      }
      const other = pending.get(key);
      if (other && !other.controller.signal.aborted) return subscribe(other, signal);
      if (pending.size >= 12) throw Error('busy');
      const entry = { controller: new AbortController(), users: 0, settled: false };
      const upstream = entry.controller.signal;
      pending.set(key, entry);
      entry.task = lookup(provider, query, visual, upstream, trace).then(({ results }) => {
        upstream.throwIfAborted();
        if (!Array.isArray(results)) throw Error('unavailable');
        const rows = results.slice(0, 5);
        // Visual sample handles expire at the provider after five minutes.
        const ttl = !rows.length ? 30_000 : visual ? 90_000 : 300_000;
        if (cache.size >= 96) cache.delete(cache.keys().next().value);
        cache.set(key, { rows, expires: Date.now() + ttl });
        return rows;
      }).finally(() => {
        entry.settled = true;
        if (pending.get(key) === entry) pending.delete(key);
      });
      return subscribe(entry, signal);
    },
    async sample(provider, sampleId, signal) {
      if (!/^[a-f0-9]{32}$/.test(sampleId)) return [];
      const { frames } = await post(provider, { sample_id: sampleId }, signal);
      return (Array.isArray(frames) ? frames : []).slice(0, 3)
        .filter(s => typeof s === 'string' && s.length <= 334_000 && s.startsWith('/9j/'))
        .map(s => 'data:image/jpeg;base64,' + s);
    },
    async cover(provider, value, signal) {
      if (!value) return '';
      const url = new URL(value, 'https://invalid.invalid');
      if (url.username || url.password || url.port || !['http:', 'https:'].includes(url.protocol)
        || !COVER_DOMAINS[provider]?.some(domain => url.hostname.endsWith('.' + domain))) return '';
      url.protocol = 'https:';
      const timeout = AbortSignal.timeout(3500);
      const res = await fetchImpl(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      const mime = res.headers.get('content-type')?.split(';')[0];
      const limit = 500_000;
      if (!res.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(mime)
        || Number(res.headers.get('content-length')) > limit) {
        await res.body?.cancel();
        return '';
      }
      const parts = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > limit) return '';
        parts.push(chunk);
      }
      return size ? 'data:' + mime + ';base64,' + Buffer.concat(parts).toString('base64') : '';
    },
  };
}
