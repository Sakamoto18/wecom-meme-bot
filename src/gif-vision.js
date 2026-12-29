import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';

const previews = new Map();
let active = 0;
const MARKER = '（GIF 动图';
const incomplete = MARKER + '未能抽帧，可能仅显示一帧；不能据此断言整段无字或没有变化）';

// Only internal source labels carry this suffix. Preserve it when a selected
// past picture changes roles (current, quoted, then historical).
export function gifHint(label = '') {
  const at = label.indexOf(MARKER);
  return at < 0 ? '' : label.slice(at);
}

async function render(bytes, timeoutMs) {
  if (active >= 2 || timeoutMs < 100) return { limited: true };
  const worker = new Worker(new URL('./gif-keyframes.js', import.meta.url), {
    workerData: bytes, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 96 },
  });
  active++;
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('GIF 解码提前退出')));
      timer = setTimeout(() => resolve({ limited: true }), Math.min(3000, timeoutMs));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
    active--;
  }
}

// A single sheet goes to OCR, planning and vision. Cache only derived pixels
// briefly so rapid follow-ups and the bridge's original GIF share the work.
export async function gifForVision(base64, deadline, bytes = Buffer.from(base64, 'base64')) {
  if (bytes.length < 13) throw new Error('GIF 头部不完整');
  const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8);
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000) {
    throw new Error('GIF 尺寸异常');
  }
  const original = { base64, mime: 'image/gif', hint: '' };
  if (bytes.length > 12 * 1024 * 1024 || width * height > 4_194_304) return { ...original, hint: incomplete };
  const key = createHash('sha256').update(bytes).digest('hex');
  if (previews.has(key)) return previews.get(key).preview;
  const sheet = await render(bytes, deadline - performance.now());
  if (sheet.limited) return { ...original, hint: incomplete };
  if (sheet.count === 1) return original;
  const hint = MARKER + '共' + sheet.count + '帧，选取第' + sheet.frames.join('、')
    + '帧；从左到右、从上到下是同一动图的时间顺序。看后续帧和短暂变化，按原文读完整字幕，重复字只记一次，结合动作和语境理解梗，不把分格当成多人或多张图）';
  const preview = { base64: sheet.base64, mime: sheet.mime, hint, ocr: sheet.ocr };
  if (previews.size >= 8) {
    const oldest = previews.keys().next().value;
    clearTimeout(previews.get(oldest).expiry);
    previews.delete(oldest);
  }
  clearTimeout(previews.get(key)?.expiry);
  const expiry = setTimeout(() => previews.delete(key), 60_000).unref();
  previews.set(key, { preview, expiry });
  return preview;
}
