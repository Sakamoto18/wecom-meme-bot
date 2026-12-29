// Decode a single animation in a disposable worker. The main event loop also
// handles unrelated groups, so a malformed LZW stream must not stall it.
import { parentPort, workerData } from 'node:worker_threads';
import { GifReader } from 'omggif';
import { encodePngRows } from './png.js';

function background(bytes, transparent) {
  if (transparent || !(bytes[10] & 128)) return 0xddddddff;
  const offset = 13 + bytes[11] * 3;
  return bytes.readUIntBE(offset, 3) * 256 + 255;
}

// GIF frames are patches on a shared canvas. Apply disposal only AFTER
// observing the displayed frame, including patches we won't show the model.
function walk(reader, bytes, visit) {
  const { width, height } = reader;
  const canvas = Buffer.alloc(width * height * 4);
  const fill = (frame, x, y, w, h) => {
    const pixel = Buffer.alloc(4);
    pixel.writeUInt32BE(background(bytes, frame.transparent_index !== null));
    for (let row = y; row < y + h; row++) {
      const start = (row * width + x) * 4;
      canvas.fill(pixel, start, start + w * 4);
    }
  };
  fill(reader.frameInfo(0), 0, 0, width, height);
  for (let i = 0; i < reader.numFrames(); i++) {
    const frame = reader.frameInfo(i);
    const saved = frame.disposal === 3 ? Buffer.from(canvas) : null;
    reader.decodeAndBlitFrameRGBA(i, canvas);
    visit(i, canvas);
    if (saved) saved.copy(canvas);
    if (frame.disposal === 2) fill(frame, frame.x, frame.y, frame.width, frame.height);
  }
}

function thumbnail(canvas, width, height) {
  const dx = Math.ceil(width / 56), dy = Math.ceil(height / 56);
  const sample = new Uint8Array(Math.ceil(width / dx) * Math.ceil(height / dy) * 3);
  let k = 0;
  for (let y = 0; y < height; y += dy) {
    for (let x = 0; x < width; x += dx) {
      const pos = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) sample[k++] = canvas[pos + c];
    }
  }
  return sample;
}

function difference(a, b) {
  let score = 0;
  for (let k = 0; k < a.length; k++) score += (a[k] - b[k]) ** 2;
  return score / a.length;
}

function selectFrames(reader, bytes) {
  const count = reader.numFrames();
  if (count <= 6) return Array.from({ length: count }, (_, i) => i);
  const samples = [];
  walk(reader, bytes, (_, canvas) => samples.push(thumbnail(canvas, reader.width, reader.height)));
  // Keep both endpoints and the middle. Fill remaining slots with the states
  // least like any already selected. A brief caption can vanish between two
  // equal-spaced samples. Prefer longer holds amongst comparable changes.
  const chosen = [0, Math.floor((count - 1) / 2), count - 1];
  const closest = samples.map(sample => Math.min(...chosen.map(i => difference(sample, samples[i]))));
  while (chosen.length < 6) {
    let best = -1, score = -1;
    for (let i = 0; i < count; i++) {
      if (chosen.includes(i)) continue;
      const distance = Math.min(...chosen.map(n => Math.abs(i - n)));
      const value = closest[i] * (1 + Math.min(0.5, reader.frameInfo(i).delay / 50)) + distance / count;
      if (value > score) { score = value; best = i; }
    }
    chosen.push(best);
    if (chosen.length < 6) {
      for (let i = 0; i < count; i++) closest[i] = Math.min(closest[i], difference(samples[i], samples[best]));
    }
  }
  return chosen.sort((a, b) => a - b);
}

// Tesseract reads across the gutters of a grid. Stack the same frames in
// one column for OCR only. Isolate light captions on busy dark backgrounds
// when highlights are sparse, keeping ordinary light-background art intact.
function ocrStrip(rows, width, height, pixels) {
  let highlights = 0;
  for (const value of rows) if (value >= 220) highlights++;
  const fraction = highlights / pixels;
  if (fraction >= 0.005 && fraction < 0.35) {
    for (let y = 0; y < height; y++) {
      const start = y * (width + 1) + 1;
      for (let i = start; i < start + width; i++) rows[i] = rows[i] >= 220 ? 0 : 255;
    }
  }
  return encodePngRows(width, height, rows, 0).toString('base64');
}

// Box-filter downscaled patches after compositing. Every source pixel
// contributes, so a thin subtitle stroke cannot fall between samples.
function fit(canvas, width, height, w, h) {
  if (w === width && h === height) return canvas;
  const output = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const top = Math.floor(y * height / h), bottom = Math.floor((y + 1) * height / h);
    for (let x = 0; x < w; x++) {
      const left = Math.floor(x * width / w), right = Math.floor((x + 1) * width / w);
      let red = 0, green = 0, blue = 0;
      for (let row = top; row < bottom; row++) {
        let pos = (row * width + left) * 4;
        for (let col = left; col < right; col++, pos += 4) {
          red += canvas[pos]; green += canvas[pos + 1]; blue += canvas[pos + 2];
        }
      }
      const n = (right - left) * (bottom - top), dest = (y * w + x) * 4;
      output[dest] = Math.round(red / n);
      output[dest + 1] = Math.round(green / n);
      output[dest + 2] = Math.round(blue / n);
      output[dest + 3] = 255;
    }
  }
  return output;
}

async function preview(bytes) {
  const reader = new GifReader(bytes);
  const { width, height } = reader;
  const count = reader.numFrames();
  if (!count) throw new Error('GIF 缺少画面');
  if (count > 512 || width * height * count > 48_000_000) return { limited: true };
  for (let i = 0; i < count; i++) {
    const f = reader.frameInfo(i);
    if (!f.width || !f.height || f.x + f.width > width || f.y + f.height > height
      || f.palette_offset == null || bytes[f.data_offset] > 8) throw new Error('GIF 帧数据无效');
  }
  if (count === 1) return { count };
  const frames = selectFrames(reader, bytes);
  const cols = frames.length <= 2 ? (width >= height ? 1 : 2)
    : frames.length <= 4 || width >= height ? 2 : 3;
  const rows = Math.ceil(frames.length / cols);
  const gap = 4;
  const scale = Math.min(1, (1300 - gap * (cols - 1)) / (cols * width),
    (1300 - gap * (rows - 1)) / (rows * height));
  const w = Math.max(1, Math.floor(width * scale)), h = Math.max(1, Math.floor(height * scale));
  // The decoder has already composited opaque pixels. Direct row copies
  // avoid two costly per-pixel alpha blends and a second full RGBA canvas.
  const sheetWidth = (w + gap) * cols - gap, sheetHeight = (h + gap) * rows - gap;
  const stride = sheetWidth * 4 + 1;
  const sheet = Buffer.alloc(stride * sheetHeight);
  const gray = Buffer.from([101, 101, 101, 255]);
  for (let y = 0; y < sheetHeight; y++) sheet.fill(gray, y * stride + 1, (y + 1) * stride);
  const stripWidth = w + 20, stripHeight = (h + 24) * frames.length;
  const strip = Buffer.alloc((stripWidth + 1) * stripHeight, 64);
  for (let y = 0; y < stripHeight; y++) strip[y * (stripWidth + 1)] = 0;
  walk(reader, bytes, (index, canvas) => {
    const slot = frames.indexOf(index);
    if (slot < 0) return;
    const data = fit(canvas, width, height, w, h);
    const x = slot % cols * (w + gap), y = Math.floor(slot / cols) * (h + gap);
    for (let row = 0; row < h; row++) {
      const src = row * w * 4;
      data.copy(sheet, (y + row) * stride + 1 + x * 4, src, src + w * 4);
      const dst = (slot * (h + 24) + 12 + row) * (stripWidth + 1) + 11;
      for (let k = 0, i = src; k < w; k++, i += 4) {
        strip[dst + k] = Math.round((data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000);
      }
    }
  });
  let output = encodePngRows(sheetWidth, sheetHeight, sheet, 6);
  let mime = 'image/png';
  if (output.length > 1_500_000) {
    const { Jimp } = await import('jimp');
    const data = Buffer.alloc(sheetWidth * sheetHeight * 4);
    for (let y = 0; y < sheetHeight; y++) sheet.copy(data, y * (stride - 1), y * stride + 1, (y + 1) * stride);
    mime = 'image/jpeg';
    output = await new Jimp({ width: sheetWidth, height: sheetHeight, data }).getBuffer(mime, { quality: 90 });
  }
  return { count, frames: frames.map(i => i + 1), mime, base64: output.toString('base64'),
    ocr: ocrStrip(strip, stripWidth, stripHeight, w * h * frames.length) };
}

parentPort.postMessage(await preview(Buffer.from(workerData)));
