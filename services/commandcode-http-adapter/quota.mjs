// Account billing GETs only. Never generate tokens or spend the request budget.
const BASE = 'https://api.commandcode.ai/v1/';
const amount = value => (typeof value === 'number' || (typeof value === 'string' && value.trim()))
  && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const timestamp = value => {
  const time = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : null;
};
const unwrap = value => value?.data && typeof value.data === 'object' ? value.data : value;
const round = value => Math.round(value * 1e9) / 1e9;

export function normalizeQuota({ credits, subscription, summary, fetchedAt, errors = [] }) {
  const root = unwrap(credits), balances = root?.credits, limits = root?.windowLimits;
  const plan = unwrap(subscription);
  const windows = [['five-hour', '5 小时窗口', 'fiveHour'], ['daily', '每日', 'daily'], ['weekly', '7 天窗口', 'weekly']]
    .map(([id, label, key]) => {
      const raw = limits?.[key], used = amount(raw?.used), cap = amount(raw?.cap);
      return { id, label, used, cap, remaining: used !== null && cap !== null ? round(Math.max(0, cap - used)) : null,
        resetAt: timestamp(raw?.resetAt), exceeded: raw?.exceeded === true,
        status: raw ? 'reported' : limits ? 'not-reported' : 'unavailable' };
    });
  const remaining = amount(balances?.monthlyCredits);
  const periodStart = timestamp(plan?.currentPeriodStart), periodEnd = timestamp(plan?.currentPeriodEnd);
  // Only a summary explicitly queried for this active billing period is usable.
  const periodValid = periodStart !== null && periodEnd !== null && periodStart <= fetchedAt && fetchedAt < periodEnd;
  const spent = periodValid ? amount(unwrap(summary)?.totalMonthlyCredits) : null;
  const granted = amount(balances?.monthlyCreditsGranted);
  const cap = granted ?? (remaining !== null && spent !== null ? round(remaining + spent) : null);
  const used = remaining !== null && cap !== null && remaining <= cap ? round(cap - remaining) : null;
  windows.push({ id: 'monthly', label: '月度（订阅账期）', used, cap, remaining,
    resetAt: periodEnd, periodStart, exceeded: remaining === 0,
    status: remaining !== null ? 'reported' : 'unavailable',
    capBasis: granted !== null ? 'platform-granted' : cap !== null ? 'balance-plus-period-usage' : 'unknown' });
  return { enabled: true, scope: 'account', unit: 'usd-allowance', fetchedAt,
    status: errors.length ? 'partial' : 'ready', errors, windows,
    plan: typeof plan?.planId === 'string' ? plan.planId.slice(0, 80) : null,
    source: 'commandcode-billing-api' };
}

export async function fetchAccountQuota({ apiKey, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 7000 }) {
  const signal = AbortSignal.timeout(timeoutMs), errors = [];
  const get = async (resource, name) => {
    try {
      const response = await fetchImpl(new URL(resource, BASE), { method: 'GET', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', 'User-Agent': 'cli',
          'x-command-code-version': '1.96.0', 'x-cli-environment': 'production' } });
      if (!response.ok) {
        await response.body?.cancel();
        errors.push(`${name}:http_${response.status}`); return null;
      }
      // Billing payloads are small. Never log or return arbitrary account fields.
      let size = 0; const chunks = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 128 * 1024) throw Error('oversized');
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('invalid');
      return body;
    } catch {
      errors.push(`${name}:${signal.aborted ? 'timeout' : 'unavailable'}`); return null;
    }
  };
  const [credits, subscription] = await Promise.all([get('billing/credits', 'credits'), get('billing/subscriptions', 'subscription')]);
  if (credits && !unwrap(credits)?.credits) errors.push('credits:invalid');
  const plan = unwrap(subscription), start = timestamp(plan?.currentPeriodStart), end = timestamp(plan?.currentPeriodEnd);
  if (subscription && (start === null || end === null)) errors.push('subscription:invalid');
  let summary = null;
  if (amount(unwrap(credits)?.credits?.monthlyCreditsGranted) === null && start !== null && end !== null && start <= now() && now() < end) {
    summary = await get('usage/summary?since=' + encodeURIComponent(new Date(start).toISOString()), 'summary');
    if (summary && amount(unwrap(summary)?.totalMonthlyCredits) === null) errors.push('summary:invalid');
  }
  return normalizeQuota({ credits, subscription, summary, fetchedAt: now(), errors });
}

export function createQuotaCache({ credential, fetchImpl, now = Date.now, ttlMs = 300_000, timeoutMs = 7000 }) {
  let key = '', snapshot = null, pending = null, checkedAt = null;
  return async ({ force = false } = {}) => {
    const current = credential();
    if (!current) return { enabled: true, status: 'unavailable', fetchedAt: null, windows: [], errors: ['credential:unavailable'] };
    if (current !== key) { key = current; snapshot = null; pending = null; checkedAt = null; }
    if (pending) return pending;
    if (!force && checkedAt !== null && now() - checkedAt < ttlMs) return snapshot;
    const previous = snapshot;
    const request = (async () => {
      const next = await fetchAccountQuota({ apiKey: current, fetchImpl, now, timeoutMs });
      const value = next.errors.length && previous
        ? { ...previous, status: 'stale', errors: next.errors, lastAttemptAt: now() }
        : { ...next, status: next.windows.some(w => w.used !== null || w.remaining !== null) ? next.status : 'unavailable' };
      if (key === current) { snapshot = value; checkedAt = now(); }
      return value;
    })();
    pending = request;
    try { return await request; } finally { if (pending === request) pending = null; }
  };
}

export function quotaCooldown(quota, at = Date.now()) {
  if (!['ready', 'partial'].includes(quota?.status)) return null;
  const blocked = (quota.windows || []).filter(w => w.status === 'reported'
    && (w.exceeded === true || w.remaining === 0 || (w.cap > 0 && w.used >= w.cap)));
  if (!blocked.length) return null;
  const monthly = blocked.find(w => w.id === 'monthly');
  // Every exhausted shared window must recover. An unknown reset is probed
  // shortly instead of inventing a monthly lockout.
  const known = blocked.filter(w => Number(w.resetAt) > at);
  const resetAt = known.length ? Math.max(...known.map(w => Number(w.resetAt))) : at + 60_000;
  return { kind: monthly ? 'monthly' : known.sort((a,b) => b.resetAt-a.resetAt)[0]?.id || 'unknown',
    windows: blocked.map(w => w.id), resetAt, retryAfterSeconds: Math.max(1, Math.ceil((resetAt-at)/1000)) };
}
