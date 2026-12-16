const dayKey = now => new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
const kinds = new Map([['learning', 'learning'], ['学习', 'learning'], ['usage', 'usage'], ['用量', 'usage'], ['both', 'both'], ['全部', 'both']]);

// Explicit command grammar only. Natural language is owned by the turn planner.
export function parseDailyReportCommand(value) {
  const match = String(value || '').trim().match(/^\/(?:daily-report|补发日报)(?:\s+(\S+))?(?:\s+(\S+))?\s*$/u);
  return match ? { kind: kinds.get(match[1]) || '', day: match[2] || '' } : null;
}

export function dailyReportResponse(request, { userId, messageType, adminUsers, store, mid, now = Date.now() }) {
  const notice = text => ({ mode: 'daily-report-notice', messages: [{ type: 'text', text }] });
  if (messageType !== 'private') return notice('日报只在管理员私聊中补发，请私聊发送 /补发日报 学习 今天 或 /补发日报 用量 昨天。');
  if (!adminUsers?.has(String(userId))) return notice('只有已配置的管理员可以补发日报。');
  if (!['learning', 'usage', 'both'].includes(request?.kind)) return notice('请指定学习或用量日报，例如 /补发日报 学习 今天；日期也可以用 YYYY-MM-DD。');
  const reports = [];
  for (const kind of request.kind === 'both' ? ['learning', 'usage'] : [request.kind]) {
    let day = request.day || (kind === 'learning' ? '今天' : '昨天');
    const offset = new Map([['今天', 0], ['today', 0], ['昨天', 1], ['yesterday', 1], ['前天', 2]]).get(day);
    if (offset !== undefined) day = dayKey(now - offset * 86400_000);
    const stamp = /^\d{4}-\d{2}-\d{2}$/u.test(day) ? Date.parse(day + 'T00:00:00Z') : NaN;
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== day || day > dayKey(now)) {
      return notice('日期无效或尚未到来，请指定北京时间的今天、昨天或 YYYY-MM-DD。');
    }
    if (kind === 'usage') reports.push({ kind, day });
    else {
      const saved = mid && store?.curriculumReport(mid, day);
      reports.push(saved ? { kind, day, text: saved.error, items: saved.items }
        : { kind, day, messages: [{ type: 'text', text: `${day} 还没有已完成的梗学习日报；可能仍在学习或当天未执行，补发不会重新学习。` }] });
    }
  }
  return { mode: 'daily-report', messages: [], daily_reports: reports };
}
