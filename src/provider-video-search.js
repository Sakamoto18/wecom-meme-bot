const COVER_DOMAINS = {
  bilibili: ['hdslb.com', 'biliimg.com'],
  douyin: ['douyinpic.com', 'douyincdn.com', 'byteimg.com', 'pstatp.com'],
  xiaohongshu: ['xhscdn.com'],
};
export const VIDEO_PROVIDERS = Object.keys(COVER_DOMAINS);

export function createProviderVideoSearch(env = process.env, fetchImpl = fetch) {
  const endpoints = {
    bilibili: env.BILIBILI_PROVIDER_URL || env.DOUYIN_PROVIDER_URL,
    douyin: env.DOUYIN_PROVIDER_URL,
    xiaohongshu: env.XHS_PROVIDER_URL,
  };
  if (!Object.values(endpoints).some(Boolean)) return null;
  const cache = new Map();
  const pending = new Map();
  const cooldown = new Map();

  async function post(provider, params) {
    const base = endpoints[provider];
    if (!VIDEO_PROVIDERS.includes(provider) || !base) throw Error('unconfigured');
    const response = await fetchImpl(new URL('/video/search', base), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, ...params }), redirect: 'error', signal: AbortSignal.timeout(params.sample_id ? 39_000 : 35_000),
    });
    if (!response.ok) throw Error('unavailable');
    const data = await response.json();
    if (data?.status !== 'success') throw Error(data?.code || 'unavailable');
    return data;
  }

  return {
    async search(provider, query, visual = false) {
      const key = JSON.stringify([provider, query, visual]);
      const entry = cache.get(key);
      if (entry?.expires > Date.now()) return entry.rows;
      if (pending.has(key)) return pending.get(key);
      if (cooldown.get(provider)?.until > Date.now()) throw Error(cooldown.get(provider).reason);
      if (pending.size >= 12) throw Error('busy');
      const task = post(provider, { query, visual }).then(({ results }) => {
        if (!Array.isArray(results)) throw Error('unavailable');
        const rows = results.slice(0, 5);
        if (cache.size >= 96) cache.delete(cache.keys().next().value);
        cache.set(key, { rows, expires: Date.now() + (rows.length ? 90_000 : 10_000) });
        return rows;
      }).catch(error => {
        if (['login_required', 'challenge'].includes(error.message)) {
          cooldown.set(provider, { until: Date.now() + 90_000, reason: error.message });
        }
        throw error;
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
