// The backend only holds the loopback adapter token, never the upstream key.
export function createCommandCodeQuotaReader({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const baseUrl = env.COMMANDCODE_HTTP_BASE_URL, token = env.COMMANDCODE_HTTP_TOKEN;
  if (!baseUrl || !token) return async () => null;
  let url;
  try {
    url = new URL(baseUrl);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) throw Error('invalid');
    url.pathname = '/quota'; url.search = '?refresh=1'; url.hash = '';
  } catch { return async () => ({ enabled: true, status: 'unavailable', windows: [], errors: ['adapter:invalid-address'] }); }
  return async () => {
    try {
      const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(8500) });
      if (!response.ok) { await response.body?.cancel(); throw Error('unavailable'); }
      const body = await response.json();
      if (body.enabled !== true || !Array.isArray(body.windows)) throw Error('invalid');
      return body;
    } catch { return { enabled: true, status: 'unavailable', windows: [], fetchedAt: null, errors: ['adapter:unavailable'] }; }
  };
}
