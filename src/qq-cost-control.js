const DAY = 86_400_000;
const OFFSET = 8 * 3600_000;
const LANES = { tieba: { limit: 0.35, reserve: 0.05 }, video: { limit: 0.20, reserve: 0.08 },
  research: { limit: 0.20, reserve: 0.12 }, proactive: { limit: 0.10, reserve: 0.03 } };
const TIEBA_STAGES = new Set(['tieba-style-extract', 'tieba-style-blind-review', 'tieba-style-review', 'tieba-style-evidence-repair']);
const SUMMARY_STAGES = new Set(['group-topic-summary', 'group-style-card', 'conversation-summary', 'member-memory-summary']);

// Internal work identifiers, never natural-language intent or retrieval rules.
export function costClassFor(source = '', context = {}) {
  if (source.startsWith('evaluation/')) return 'evaluation';
  if (context.costClass) return context.costClass;
  if (SUMMARY_STAGES.has(source)) return 'proactive';
  if (context.source === 'observed-message') return 'proactive';
  if (TIEBA_STAGES.has(source)) return 'tieba';
  if (!context.groupId && source.startsWith('meme-research-')) return 'research';
  if (!context.groupId && source.startsWith('video-learning-')) return 'video';
  return 'interactive';
}

/** Soft spending target: optional jobs yield at whole-job boundaries; addressed
 * answers and their evidence checks are never denied by this controller. */
export class QqCostControl {
  constructor(tracker, { monthlyTargetCny = 0, backgroundDailyCny = 0.75 } = {}) {
    this.tracker = tracker;
    this.monthlyTargetCny = Math.max(0, Number(monthlyTargetCny) || 0);
    this.backgroundDailyCny = Math.max(0, Number(backgroundDailyCny) || 0);
    this.inFlight = new Map();
  }
  get enabled() { return this.monthlyTargetCny > 0; }
  status(at = this.tracker.now()) {
    if (!this.enabled) return { enabled: false };
    const usage = this.tracker.getCostControlUsage(at);
    const date = new Date(at + OFFSET);
    const days = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    const daysLeft = days - date.getUTCDate() + 1;
    const dailyTargetCny = Math.max(0, Math.min(this.monthlyTargetCny / days,
      (this.monthlyTargetCny - usage.monthCny + usage.todayCny) / daysLeft));
    return { enabled: true, ...usage, monthlyTargetCny: this.monthlyTargetCny,
      monthRemainingCny: Math.max(0, this.monthlyTargetCny - usage.monthCny), dailyTargetCny,
      backgroundDailyCny: Math.min(this.backgroundDailyCny, dailyTargetCny * 0.25),
      foregroundPriority: true, optionalPaused: usage.monthCny >= this.monthlyTargetCny * 0.9 || usage.todayCny >= dailyTargetCny,
      nextDayAt: Math.floor((at + OFFSET) / DAY) * DAY - OFFSET + DAY };
  }
  check(lane) {
    if (!this.enabled || !LANES[lane]) return { allowed: true };
    const state = this.status();
    const held = [...this.inFlight.values()];
    const totalHeld = held.reduce((sum, row) => sum + row.amount, 0);
    const backgroundHeld = held.filter(row => row.lane !== 'proactive').reduce((sum, row) => sum + row.amount, 0);
    const laneHeld = held.filter(row => row.lane === lane).reduce((sum, row) => sum + row.amount, 0);
    const rule = LANES[lane];
    let reason = '';
    if (state.monthCny + totalHeld + rule.reserve > this.monthlyTargetCny * 0.9) reason = 'monthly-reserve';
    else if (state.todayCny + totalHeld + rule.reserve > state.dailyTargetCny) reason = 'daily-target';
    else if (lane !== 'proactive' && state.backgroundCny + backgroundHeld + rule.reserve > state.backgroundDailyCny) reason = 'background-budget';
    else if ((state.byClass[lane] || 0) + laneHeld + rule.reserve > rule.limit) reason = 'lane-budget';
    if (reason) return { allowed: false, reason, retryAt: state.nextDayAt };
    if (lane !== 'proactive' && state.peak) {
      const d = new Date(this.tracker.now() + OFFSET);
      d.setUTCHours(d.getUTCHours() < 12 ? 12 : 18, 0, 0, 0);
      return { allowed: false, reason: 'off-peak-scheduled', retryAt: d.getTime() - OFFSET };
    }
    return { allowed: true };
  }
  async run(lane, task) {
    const decision = this.check(lane);
    if (!decision.allowed) return { ran: false, ...decision };
    const key = Symbol(lane);
    if (this.enabled && LANES[lane]) this.inFlight.set(key, { lane, amount: LANES[lane].reserve });
    try {
      const value = await this.tracker.runWithContext({ ...this.tracker.currentContext(), costClass: lane }, task);
      return { ran: true, value };
    } finally { this.inFlight.delete(key); }
  }
}
