const dayKey = now => new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
const kinds = new Map([['learning', 'learning'], ['学习', 'learning'], ['usage', 'usage'], ['用量', 'usage'], ['both', 'both'], ['全部', 'both']]);
const commands = new Map([
  ['补发日报', 'both'], ['日报补发', 'both'],
  ['补发用量日报', 'usage'], ['用量日报补发', 'usage'],
  ['补发学习日报', 'learning'], ['学习日报补发', 'learning'],
]);
const offsets = new Map([['今天', 0], ['today', 0], ['昨天', 1], ['yesterday', 1], ['前天', 2]]);

// Only documented command syntax bypasses the turn planner. Without a slash
// the entire message must equal one of the short Chinese commands.
export function parseDailyReportCommand(value) {
  const text = String(value || '').trim();
  if (!text.startsWith('/')) return commands.has(text) ? { kind: commands.get(text), day: '' } : null;
  const [name, ...args] = text.slice(1).split(/\s+/u);
  let kind = name === 'daily-report' ? 'both' : commands.get(name);
  if (!kind) return null;
  if (kind === 'both' && kinds.has(args[0])) kind = kinds.get(args.shift());
  if (args.length > 1) return { kind: '', day: '' };
  return { kind, day: args[0] || '' };
}

function learningReport(store, mid, day) {
  const result = { kind: 'learning', day };
  try {
    const saved = mid && store?.curriculumReport(mid, day);
    if (!saved) return { ...result, messages: [{ type: 'text', text: `${day} 还没有已完成的梗学习日报。补发不会重新学习。` }] };
    if (saved.error?.trim()) return { ...result, text: saved.error, items: saved.items };
  } catch {
    // A failed learning lookup must not suppress a separate usage report.
  }
  return { ...result, preparation_failed: true,
    messages: [{ type: 'text', text: `${day} 的学习日报暂时无法读取，请稍后私聊发送 /补发学习日报 ${day}。` }] };
}

export function dailyReportResponse(request, { userId, messageType, adminUsers, store, mid, now = Date.now() }) {
  const notice = text => ({ mode: 'daily-report-notice', messages: [{ type: 'text', text }] });
  if (messageType !== 'private') return notice('日报只发给管理员本人，请私聊发送 /补发日报。');
  if (!adminUsers?.has(String(userId))) return notice('只有已配置的管理员可以补发日报。');
  if (!['learning', 'usage', 'both'].includes(request?.kind)) return notice('私聊发 /补发日报 即可收到昨天的用量和今天凌晨的梗指南学习日报。');
  const reports = [];
  for (const kind of request.kind === 'both' ? ['learning', 'usage'] : [request.kind]) {
    let day = request.day || (kind === 'learning' ? '今天' : '昨天');
    const offset = offsets.get(day);
    if (offset !== undefined) day = dayKey(now - offset * 86400_000);
    const stamp = /^\d{4}-\d{2}-\d{2}$/u.test(day) ? Date.parse(day + 'T00:00:00Z') : NaN;
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== day || day > dayKey(now)) {
      return notice('日期无效或尚未到来。直接发 /补发日报 即可，也可以指定北京时间的今天、昨天或 YYYY-MM-DD。');
    }
    reports.push(kind === 'usage' ? { kind, day } : learningReport(store, mid, day));
  }
  return { mode: 'daily-report', messages: [], daily_reports: reports };
}
