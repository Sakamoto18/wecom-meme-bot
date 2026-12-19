import { Worker } from 'node:worker_threads';
import { setTimeout as sleep } from 'node:timers/promises';
import { backgroundBusy } from './background-load.js';
import { waitForReplyPriority } from './reply-priority.js';

// A single renderer for all learning queues. Send only one grid at a time,
// retaining the timestamps and the rest of the clip on the main thread.
let worker;
let pending;
let users = 0;

function startRenderer() {
  const thread = new Worker(new URL('./video-tiles-worker.js', import.meta.url), { execArgv: [] });
  const failed = error => {
    if (worker !== thread) return;
    worker = null;
    pending?.reject(error);
  };
  thread.on('error', failed);
  thread.on('exit', code => failed(new Error(`视频拼图线程退出 (${code})`)));
  thread.on('message', result => {
    if (worker !== thread || !pending) return;
    if (result.error) pending.reject(new Error(result.error));
    else pending.resolve(Buffer.from(result.buffer, result.byteOffset, result.byteLength));
  });
  return thread;
}

async function renderGrid(frames) {
  for (;;) {
    await waitForReplyPriority();
    if (!pending) break;
    // A corrupt frame in another clip must not invalidate this clip.
    await pending.promise.catch(() => {});
  }
  worker ??= startRenderer();
  const job = pending = Promise.withResolvers();
  const timer = setTimeout(() => {
    const stalled = worker;
    worker = null;
    void stalled.terminate();
    job.reject(new Error('视频拼图处理超时'));
  }, 60_000);
  try {
    worker.postMessage(frames.map(frame => frame.image));
    return await job.promise;
  } finally {
    clearTimeout(timer);
    pending = null;
  }
}

export async function renderVideoTiles(frames, batchSize, formatSeconds,
  { busy = backgroundBusy, pause = sleep } = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('无效的拼图帧数');
  users++;
  try {
    const tiles = [];
    for (let i = 0; i < frames.length; i += batchSize) {
      // Pace already captured material without waiting indefinitely for
      // system load to fall. renderGrid checks the reply lease after this gap.
      if (i > 0 && busy()) await pause(250);
      const batch = frames.slice(i, i + batchSize);
      const image = await renderGrid(batch);
      tiles.push({ image, start: batch[0].time, end: batch.at(-1).time,
        times: batch.map(frame => formatSeconds(frame.time)).join('、') });
    }
    return tiles;
  } finally {
    if (--users === 0 && worker) {
      const finished = worker;
      worker = null;
      await finished.terminate();
    }
  }
}
