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
async function bilibiliSearch(query, session, fetchImpl) {
  const signal = AbortSignal.timeout(8500);
  const cookie = await session();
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
    if (items.length === 5) break;
  }
  if (data.result.length && !items.length) throw Error('unavailable');
  return items;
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
  async function inBrowser(provider, params) {
    if (active >= browserSlots) {
      if (waiting.length >= 4) throw Error('busy');
      await new Promise((resolve, reject) => {
        const start = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(start), 1);
          reject(Error('busy'));
        }, 36_000);
        if (provider === 'bilibili') waiting.unshift(start);
        else waiting.push(start);
      });
    } else active++;
    try {
      if (cooldown.get(provider)?.until > Date.now()) throw Error(cooldown.get(provider).reason);
      return await post(provider, params);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  async function post(provider, params) {
    const base = endpoints[provider];
    if (!VIDEO_PROVIDERS.includes(provider) || !base) throw Error('unconfigured');
    const response = await fetchImpl(new URL('/video/search', base), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, ...params }), redirect: 'error', signal: AbortSignal.timeout(params.sample_id ? 39_000 : 35_000),
    });
    if (!response.ok) throw Error('unavailable');
    const data = await response.json();
    if (data?.status !== 'success') {
      if (['login_required', 'challenge'].includes(data?.code)) {
        cooldown.set(provider, { until: Date.now() + 90_000, reason: data.code });
      }
      throw Error(data?.code || 'unavailable');
    }
    return data;
  }

  async function lookup(provider, query, visual) {
    if (provider === 'bilibili' && bilibiliSession) {
      try {
        return { results: await bilibiliSearch(query, bilibiliSession, fetchImpl) };
      } catch {
        // Keep the browser search as an independent same-site fallback.
      }
    }
    return inBrowser(provider, { query, visual });
  }

  return {
    async search(provider, query, visual = false) {
      const key = JSON.stringify([provider, query, visual]);
      const entry = cache.get(key);
      if (entry?.expires > Date.now()) return entry.rows;
      if (pending.has(key)) return pending.get(key);
      if (cooldown.get(provider)?.until > Date.now()) throw Error(cooldown.get(provider).reason);
      if (pending.size >= 12) throw Error('busy');
      const task = lookup(provider, query, visual).then(({ results }) => {
        if (!Array.isArray(results)) throw Error('unavailable');
        const rows = results.slice(0, 5);
        if (cache.size >= 96) cache.delete(cache.keys().next().value);
        cache.set(key, { rows, expires: Date.now() + (rows.length ? 90_000 : 10_000) });
        return rows;
      }).finally(() => pending.delete(key));
      pending.set(key, task);
      return task;
    },
    async sample(provider, sampleId) {
      if (!/^[a-f0-9]{32}$/.test(sampleId)) return [];
      const { frames } = await post(provider, { sample_id: sampleId });
      return (Array.isArray(frames) ? frames : []).slice(0, 3)
        .filter(s => typeof s === 'string' && s.length <= 334_000 && s.startsWith('/9j/'))
        .map(s => 'data:image/jpeg;base64,' + s);
    },
    async cover(provider, value) {
      if (!value) return '';
      const url = new URL(value, 'https://invalid.invalid');
      if (url.username || url.password || url.port || !['http:', 'https:'].includes(url.protocol)
        || !COVER_DOMAINS[provider]?.some(domain => url.hostname.endsWith('.' + domain))) return '';
      url.protocol = 'https:';
      const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(3500) });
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
