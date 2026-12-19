import { cpus } from 'node:os';
import { replyPriorityState } from './reply-priority.js';

// Only admit optional work at task boundaries. Never interrupt playback,
// block a caller holding a conversation lock, or stall the reply path.
export class CpuPressure {
  reset() {
    this.last = null;
    this.high = this.low = 0;
    this.hot = false;
  }

  constructor() { this.reset(); }

  sample(cores) {
    if (!cores?.length) { this.reset(); return; }
    let idle = 0, total = 0;
    for (const { times } of cores) {
      idle += times.idle;
      // Windows kernel time already includes interrupt handling.
      total += times.idle + times.user + times.nice + times.sys;
    }
    const prev = this.last;
    this.last = { idle, total, count: cores.length };
    if (!prev) return;
    const elapsed = total - prev.total, rest = idle - prev.idle;
    if (cores.length !== prev.count || !(elapsed > 0 && rest >= 0 && rest <= elapsed)) {
      this.reset();
      return;
    }
    const busy = 100 * (elapsed - rest) / elapsed;
    this.high = busy >= 85 ? this.high + 1 : 0;
    this.low = busy < 65 ? this.low + 1 : 0;
    if (this.high >= 3) this.hot = true;
    if (this.low >= 3) this.hot = false;
  }
}

const pressure = new CpuPressure();

export function backgroundBusy() {
  return pressure.hot || replyPriorityState().activeReplies > 0;
}

export function startBackgroundMonitor() {
  if (process.platform !== 'win32') return () => {};
  const sample = () => {
    try { pressure.sample(cpus()); }
    catch { pressure.reset(); } // Missing counters must not strand a queue.
  };
  sample();
  const timer = setInterval(sample, 2_000);
  timer.unref();
  return () => { clearInterval(timer); pressure.reset(); };
}
