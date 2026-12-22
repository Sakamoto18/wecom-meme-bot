import { createBilibiliCardRecovery } from './bilibili-card-recovery.js';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, stat, unlink, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { normalizeMediaUrl } from './media-link-extractor.js';
import { resolveSharedUrl } from './share-resolver.js';
import { warmRemoteMedia } from './media-stream-proxy.js';
import { isRemovedError, removedError } from './media-removed.js';
import {
  MAX_MEDIA_BYTES, MAX_MEDIA_EXTRACTION_MS,
  isMediaExtractionTimeoutError, isMediaTooLargeError,
  mediaExtractionTimeoutError, mediaTooLargeError,
} from './media-limits.js';
import {
  extractBilibiliVideoId, extractBilibiliVideoIdFromToolOutput, resolveBilibiliMedia,
  normalizeBilibiliSource, isBilibiliPartError,
} from './bilibili-provider.js';

// Douyin note pages can expose short MP4 motion assets alongside the static
// gallery images. QQ treats a URL sent as an image as an animated image only
// when it is a GIF, so keep the note as a gallery and transcode those optional
// assets to small GIFs. These limits are deliberately much lower than the
// 500 MiB playable-video limit: a motion preview is a convenience, not a
// second full video download.
const MAX_ANIMATED_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_ANIMATED_GIF_BYTES = 20 * 1024 * 1024;
const MAX_ANIMATED_SECONDS = 4;
const MAX_ANIMATED_FPS = 8;
const MAX_ANIMATED_WIDTH = 480;

function positive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

async function raceExtraction(task, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(mediaExtractionTimeoutError()), timeoutMs);
    timer.unref?.();
    Promise.resolve(task).then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

// 只保留有值的字段，用于把权威来源覆盖到兜底来源上而不抹掉后者已有的内容。
export function pruneEmpty(source) {
  const result = {};
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value) && !value.length) continue;
    result[key] = value;
  }
  return result;
}

export function normalizeDownloadSource(value) {
  const normalized = normalizeMediaUrl(value);
  if (!normalized) return '';
  return normalizeBilibiliSource(normalized);
}

const MEDIA_CACHE_SCHEMA = 'v2';
// Tencent's official URL media endpoint accepts at most 200 MB for video.
// The normal NapCat resolver may keep the broader 500 MiB local limit.
const MAX_OFFICIAL_MEDIA_BYTES = 200_000_000;

function providerName(candidate) {
  return String(candidate?.provider || 'unknown').trim().toLowerCase() || 'unknown';
}

function douyinWorkId(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { return ''; }
  // An opaque redirect has to be resolved first. Its query string is not
  // proof that it points at a particular work.
  if (!/(^|\.)(?:douyin|iesdouyin)\.com$/u.test(url.hostname) || url.hostname === 'v.douyin.com') return '';
  const match = url.pathname.match(/\/(?:note|video)\/(\d+)(?:\/|$)/u);
  if (match) return match[1];
  const modalId = url.searchParams.get('modal_id') || '';
  return /^\d+$/u.test(modalId) ? modalId : '';
}

function douyinPathKind(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { return ''; }
  if (/\/note\/\d+(?:\/|$)/u.test(url.pathname)) return 'gallery';
  if (/\/video\/\d+(?:\/|$)/u.test(url.pathname)) return 'video';
  return '';
}

function mediaCacheKey(provider, source, sourceId = '') {
  const suffix = sourceId ? `work:${sourceId}` : `source:${source}`;
  return `media:${MEDIA_CACHE_SCHEMA}:${provider}:${suffix}`;
}

const SHARE_TRACKING_PARAMS = new Set(['share_source', 'share_medium', 'share_from', 'share_session_id',
  'vd_source', 'spm_id_from', 'utm_source', 'utm_medium', 'utm_campaign']);

// Normalize lookup keys only. Providers still receive the original URL with
// all tokens, signatures and query ordering intact. Never infer the target of
// an opaque short URL from a title, cover or another link's redirect.
function shareCacheSource(provider, source, requestedId) {
  const url = URL.parse(source);
  if (!url || url.username || url.password || url.port) return source;
  const host = url.hostname;
  const douyin = provider === 'douyin' && /(^|\.)(?:douyin|iesdouyin)\.com$/u.test(host);
  const xhs = provider === 'xiaohongshu' && /(^|\.)(?:xiaohongshu\.com|xhslink\.(?:com|cn))$/u.test(host);
  const bili = provider === 'bilibili' && ['b23.tv', 'bili2233.cn'].includes(host);
  if (!douyin && !xhs && !bili) return source;
  if (douyin && requestedId && douyinPathKind(source)) {
    const kind = douyinPathKind(source) === 'video' ? 'video' : 'note';
    return `https://www.douyin.com/${kind}/${requestedId}`;
  }
  if (xhs && ['xiaohongshu.com', 'www.xiaohongshu.com'].includes(host)) {
    const id = url.pathname.match(/^\/(?:explore|discovery\/item|search_result)\/([a-zA-Z0-9]+)\/?$/u)?.[1];
    if (id) { url.hostname = 'www.xiaohongshu.com'; url.pathname = `/explore/${id}`; }
  }
  // Avoid URLSearchParams re-encoding unrelated signature fields.
  url.search = url.search.slice(1).split('&')
    .filter(pair => !SHARE_TRACKING_PARAMS.has(pair.split('=', 1)[0])).join('&');
  return url.href;
}

function bilibiliAliases(value) {
  if (!value?.cid || !Number.isSafeInteger(value.page) || value.page <= 0) return [];
  const ids = [];
  if (/^BV[0-9A-Za-z]{10,}$/u.test(value.bvid)) ids.push(value.bvid);
  if (Number.isSafeInteger(value.aid) && value.aid > 0) ids.push(`av${value.aid}`);
  const part = value.page > 1 ? `?p=${value.page}` : '';
  return ids.map(id => mediaCacheKey('bilibili', `https://www.bilibili.com/video/${id}${part}`));
}

function validateDouyinCachedValue(value, source, requestedId = '') {
  if (!value || !/^\d+$/u.test(String(value.sourceId || ''))) {
    return 'missing sourceId';
  }
  if (requestedId && String(value.sourceId) !== requestedId) {
    return `sourceId mismatch requested=${requestedId} cached=${value.sourceId}`;
  }
  const expectedKind = douyinPathKind(source);
  if (!['gallery', 'video'].includes(value.contentKind)) return 'missing contentKind';
  if (expectedKind && expectedKind !== value.contentKind) {
    return `contentKind mismatch expected=${expectedKind} cached=${value.contentKind}`;
  }
  if (value.contentKind === 'gallery') {
    if (!Array.isArray(value.images) || value.images.length === 0) return 'gallery has no images';
    if (value.url || (Array.isArray(value.mediaItems) && value.mediaItems.length > 0)) {
      return 'gallery contains primary video';
    }
  } else if (!value.url && !(Array.isArray(value.mediaItems) && value.mediaItems.length > 0)) {
    return 'video has no playable media';
  }
  return '';
}

function runCommand(command, args, { timeoutMs = 120_000, cwd, label = '命令' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(mediaExtractionTimeoutError());
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 16 * 1024) stderr = stderr.slice(-16 * 1024);
    });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const error = new Error(`${label}执行失败（${String(stderr).trim().slice(-500)}）`);
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function limitedFileTransform(maxBytes = MAX_MEDIA_BYTES) {
  let bytes = 0;
  return new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        callback(maxBytes === MAX_MEDIA_BYTES
          ? mediaTooLargeError(bytes)
          : new Error(`动效源超过 ${Math.round(maxBytes / 1024 / 1024)} MiB`));
        return;
      }
      callback(null, chunk, encoding);
    },
  });
}

function contentLength(response) {
  const direct = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const range = response.headers.get('content-range')?.match(/\/([0-9]+)$/u);
  return range ? Number(range[1]) : 0;
}

async function probeRemoteSize(value, timeoutMs = 8_000) {
  const known = Number(value?.size || 0);
  if (known > 0) return known;
  const url = String(value?.mediaUrl || '').trim();
  if (!url) return 0;
  const headers = value.requestHeaders || {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    try {
      const head = await fetch(url, { method: 'HEAD', headers, signal: controller.signal });
      const size = head.ok ? contentLength(head) : 0;
      await head.body?.cancel().catch(() => {});
      if (size > 0) return size;
    } catch { /* Some signed CDNs reject HEAD; use a one-byte range below. */ }
    const ranged = await fetch(url, {
      headers: { ...headers, Range: 'bytes=0-0' }, signal: controller.signal,
    });
    const size = ranged.ok ? contentLength(ranged) : 0;
    await ranged.body?.cancel().catch(() => {});
    return size;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

async function cleanupYtDlpOutputs(outputDirectory, basename) {
  const entries = await readdir(outputDirectory).catch(() => []);
  await Promise.all(entries
    .filter((entry) => entry.startsWith(`${basename}.`))
    .map((entry) => unlink(path.join(outputDirectory, entry)).catch(() => {})));
}

async function probeBilibiliShortLink(url, { command, timeoutMs }) {
  try {
    const output = await runCommand(command, [
      '--skip-download', '--no-playlist', '--no-warnings',
      '--print', 'id', '--print', 'webpage_url', url,
    ], { timeoutMs });
    return extractBilibiliVideoIdFromToolOutput(`${output.stdout}\n${output.stderr}`);
  } catch (error) {
    if (isBilibiliPartError(error)) throw error;
    return extractBilibiliVideoIdFromToolOutput(`${error.stdout || ''}\n${error.stderr || ''}`);
  }
}

function parsePrintedJson(stdout) {
  for (const line of String(stdout || '').split(/\r?\n/gu).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* yt-dlp may print progress text around the JSON line */ }
  }
  return {};
}

export async function runYtDlp(url, {
  command = 'yt-dlp',
  timeoutMs = 120_000,
  outputDirectory,
  cookiesFile = '',
  cookie = '',
} = {}) {
  await mkdir(outputDirectory, { recursive: true });
  const basename = `${Date.now()}-${randomBytes(8).toString('hex')}`;
  const outputTemplate = path.join(outputDirectory, `${basename}.%(ext)s`);
  const args = [
    '--no-playlist', '--no-warnings', '--no-progress',
    '--format', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b',
    '--merge-output-format', 'mp4', '--recode-video', 'mp4',
    '--print', 'after_move:filepath', '--print-json',
    '--output', outputTemplate,
  ];
  let normalizedCookiesFile = '';
  if (cookiesFile) {
    let rawCookies = await readFile(cookiesFile, 'utf8');
    if (/^\s*[\[{]/u.test(rawCookies)) {
      const parsed = JSON.parse(rawCookies);
      const entries = Array.isArray(parsed) ? parsed : (parsed.cookies || []);
      const lines = ['# Netscape HTTP Cookie File'];
      for (const item of entries) {
        const domain = String(item.domain || item.host || '.douyin.com');
        const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
        const pathValue = String(item.path || '/');
        const secure = item.secure ? 'TRUE' : 'FALSE';
        const expiry = Number(item.expirationDate || item.expires || 0) || 0;
        const name = String(item.name || '');
        const value = String(item.value || '');
        if (name) lines.push([domain, includeSubdomains, pathValue, secure, expiry, name, value].join('\t'));
      }
      rawCookies = `${lines.join('\n')}\n`;
    }
    // yt-dlp writes the cookie jar on exit. Never hand it a read-only secret
    // mount or share one writable jar between concurrent downloads.
    normalizedCookiesFile = path.join(outputDirectory, `.${basename}.cookies.txt`);
    await writeFile(normalizedCookiesFile, rawCookies, { mode: 0o600, flag: 'wx' });
  }
  if (normalizedCookiesFile) args.push('--cookies', normalizedCookiesFile);
  if (cookie) args.push('--add-header', `Cookie: ${cookie}`);
  args.push(url);
  let stdout;
  let succeeded = false;
  try {
    ({ stdout } = await runCommand(command, args, { timeoutMs, cwd: outputDirectory }));
    const info = parsePrintedJson(stdout);
    const printedPath = String(stdout).split(/\r?\n/gu)
      .map((line) => line.trim())
      .reverse()
      .find((line) => line.startsWith(outputDirectory) && line.endsWith('.mp4'));
    const filePath = printedPath || path.join(outputDirectory, `${basename}.mp4`);
    const fileInfo = await stat(filePath).catch(() => null);
    if (!fileInfo?.isFile() || fileInfo.size <= 0) {
      throw new Error('yt-dlp 未生成可发送的 MP4 文件');
    }
    if (fileInfo.size > MAX_MEDIA_BYTES) {
      throw mediaTooLargeError(fileInfo.size);
    }
    succeeded = true;
    return {
      filePath,
      title: String(info.title || '').slice(0, 200),
      duration: positive(info.duration),
      extractor: String(info.extractor_key || info.extractor || '').slice(0, 80),
      downloadBytes: fileInfo.size,
      outputBytes: fileInfo.size,
    };
  } finally {
    if (normalizedCookiesFile) await unlink(normalizedCookiesFile).catch(() => {});
    if (!succeeded) await cleanupYtDlpOutputs(outputDirectory, basename);
  }
}

async function extractHtmlVideo(url, timeoutMs, outputDirectory) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(mediaExtractionTimeoutError()), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; QQMediaResolver/1.0)' },
    });
    if (!response.ok) throw new Error(`页面返回 HTTP ${response.status}`);
    const html = (await response.text()).slice(0, 2 * 1024 * 1024);
    const matches = [
      ...html.matchAll(/<meta[^>]+(?:property|name)=["'](?:og:video|twitter:player:stream)["'][^>]+content=["']([^"']+)["']/giu),
      ...html.matchAll(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:video|twitter:player:stream)["']/giu),
      ...html.matchAll(/"(?:video_url|videoUrl|play_url|playUrl|contentUrl)"\s*:\s*"(https?:\\?\/\\?\/[^"\\]+)/giu),
    ];
    for (const match of matches) {
      const candidate = normalizeMediaUrl(String(match[1]).replaceAll('\\/', '/'));
      if (!candidate) continue;
      const declaredSize = await probeRemoteSize({ mediaUrl: candidate }, 2_000);
      if (declaredSize > MAX_MEDIA_BYTES) throw mediaTooLargeError(declaredSize);
      const mediaResponse = await fetch(candidate, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; QQMediaResolver/1.0)' },
      });
      if (!mediaResponse.ok || !mediaResponse.body) continue;
      await mkdir(outputDirectory, { recursive: true });
      const filePath = path.join(outputDirectory, `${Date.now()}-${randomBytes(8).toString('hex')}.mp4`);
      try {
        await pipeline(mediaResponse.body, limitedFileTransform(), createWriteStream(filePath));
      } catch (error) {
        await unlink(filePath).catch(() => {});
        throw error;
      }
      const fileInfo = await stat(filePath).catch(() => null);
      if (fileInfo?.isFile() && fileInfo.size > 0 && fileInfo.size <= MAX_MEDIA_BYTES) {
        return { filePath, title: '', duration: 0, extractor: 'html-meta', downloadBytes: fileInfo.size, outputBytes: fileInfo.size };
      }
      await unlink(filePath).catch(() => {});
    }
    throw new Error('页面未发现可下载的视频地址');
  } finally {
    clearTimeout(timer);
  }
}

async function downloadDirectMedia(
  value,
  timeoutMs,
  outputDirectory,
  maxBytes = MAX_MEDIA_BYTES,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(mediaExtractionTimeoutError()), timeoutMs);
  const signal = value.signal
    ? AbortSignal.any([controller.signal, value.signal])
    : controller.signal;
  let filePath = '';
  try {
    const response = await fetch(value.mediaUrl, {
      signal,
      headers: value.requestHeaders || {},
    });
    if (!response.ok || !response.body) throw new Error(`视频流返回 HTTP ${response.status}`);
    const declaredSize = Number(response.headers.get('content-length') || 0);
    if (declaredSize > maxBytes) {
      if (maxBytes === MAX_MEDIA_BYTES) throw mediaTooLargeError(declaredSize);
      throw new Error(`动效源超过 ${Math.round(maxBytes / 1024 / 1024)} MiB`);
    }
    await mkdir(outputDirectory, { recursive: true });
    filePath = path.join(outputDirectory, `${Date.now()}-${randomBytes(8).toString('hex')}.mp4`);
    await pipeline(response.body, limitedFileTransform(maxBytes), createWriteStream(filePath));
    const info = await stat(filePath);
    if (!info?.isFile() || info.size <= 0 || info.size > maxBytes) {
      if (info?.size > maxBytes) {
        if (maxBytes === MAX_MEDIA_BYTES) throw mediaTooLargeError(info.size);
        throw new Error(`动效源超过 ${Math.round(maxBytes / 1024 / 1024)} MiB`);
      }
      throw new Error('下载的视频文件为空');
    }
    return {
      filePath, title: value.title || '', duration: positive(value.duration),
      extractor: 'bilibili-public-api', downloadBytes: info.size, outputBytes: info.size,
    };
  } catch (error) {
    if (filePath) await unlink(filePath).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function convertAnimatedMediaToGif(value, {
  timeoutMs,
  outputDirectory,
  ffmpegCommand = 'ffmpeg',
} = {}) {
  const mediaUrl = normalizeMediaUrl(value?.mediaUrl || value?.url || '');
  if (!mediaUrl) return null;
  const declaredSize = positive(value?.size);
  if (declaredSize > MAX_ANIMATED_SOURCE_BYTES) {
    throw new Error(`动效源超过 ${Math.round(MAX_ANIMATED_SOURCE_BYTES / 1024 / 1024)} MiB`);
  }
  const startedAt = Date.now();
  const budget = Math.max(1_000, Number(timeoutMs) || 1_000);
  const remainingTimeout = () => Math.max(1_000, budget - (Date.now() - startedAt));
  const downloaded = await downloadDirectMedia({
    mediaUrl,
    requestHeaders: value?.requestHeaders || {},
  }, remainingTimeout(), outputDirectory, MAX_ANIMATED_SOURCE_BYTES);
  const gifPath = path.join(
    outputDirectory,
    `${Date.now()}-${randomBytes(8).toString('hex')}.gif`,
  );
  try {
    // Palette generation keeps the small preview readable while the fixed
    // frame/width limits prevent a long or 4K source from consuming the bot's
    // media slot and disk quota.
    const filter = [
      `[0:v]fps=${MAX_ANIMATED_FPS},scale=${MAX_ANIMATED_WIDTH}:-1:flags=lanczos,split[s0][s1]`,
      `[s0]palettegen=max_colors=128[p]`,
      `[s1][p]paletteuse=dither=sierra2_4a[v]`,
    ].join(';');
    await runCommand(ffmpegCommand, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-t', String(MAX_ANIMATED_SECONDS), '-i', downloaded.filePath,
      '-filter_complex', filter, '-map', '[v]', '-an', '-loop', '0',
      '-f', 'gif', gifPath,
    ], {
      timeoutMs: remainingTimeout(), cwd: outputDirectory, label: '动效 GIF 转码',
    });
    const info = await stat(gifPath).catch(() => null);
    if (!info?.isFile() || info.size <= 0) throw new Error('动效 GIF 为空');
    if (info.size > MAX_ANIMATED_GIF_BYTES) {
      throw new Error(`动效 GIF 超过 ${Math.round(MAX_ANIMATED_GIF_BYTES / 1024 / 1024)} MiB`);
    }
    return { filePath: gifPath, outputBytes: info.size, sourceBytes: downloaded.outputBytes };
  } catch (error) {
    await unlink(gifPath).catch(() => {});
    throw error;
  } finally {
    await unlink(downloaded.filePath).catch(() => {});
  }
}

export class MediaResolver {
  constructor(options = {}) {
    this.enabled = options.enabled === true;
    this.command = options.command || 'yt-dlp';
    this.ffmpegCommand = options.ffmpegCommand || 'ffmpeg';
    this.cookiesFile = String(options.cookiesFile || '').trim();
    this.cookie = String(options.cookie || '').trim();
    this.bilibiliCookie = String(options.bilibiliCookie || '').trim();
    this.bilibiliCookieProvider = typeof options.bilibiliCookieProvider === 'function'
      ? options.bilibiliCookieProvider : null;
    this.aiSummaryTimeoutMs = Math.max(300, Number(options.aiSummaryTimeoutMs ?? 1_500) || 1_500);
    this.timeoutMs = options.timeoutMs ?? 120_000;
    // A configured provider/download timeout must never hold a media slot for
    // longer than the user-facing eight-minute extraction deadline.
    this.timeoutMs = Math.min(Math.max(1_000, Number(this.timeoutMs) || 120_000), MAX_MEDIA_EXTRACTION_MS);
    this.maxExtractionMs = MAX_MEDIA_EXTRACTION_MS;
    this.cacheTtlMs = Math.max(0, Number(options.cacheTtlMs ?? 10 * 60 * 1000));
    this.cardRecovery = createBilibiliCardRecovery({ ttlMs: this.cacheTtlMs });
    // Only verified work identities enter this cache. Shared short links use
    // the configured media TTL too, so another group reuses the completed
    // extraction and optional GIF conversion throughout the same window.
    this.douyinShortLinkCacheTtlMs = Math.max(
      0, Number(options.douyinShortLinkCacheTtlMs ?? this.cacheTtlMs),
    );
    this.cacheDirectory = options.cacheDirectory || path.join(os.tmpdir(), 'longtu-media-cache');
    this.maxCacheBytes = Math.max(0, Number(options.maxCacheBytes ?? 512 * 1024 * 1024));
    this.publicBaseUrl = String(options.publicBaseUrl || 'http://qq-bot:8787').replace(/\/+$/u, '');
    // Separate public origin for QQ Official's server-side URL fetch. NapCat
    // and internal callers keep using publicBaseUrl, which may intentionally
    // remain a loopback/container address.
    this.officialPublicBaseUrl = String(options.officialPublicBaseUrl || '')
      .replace(/\/+$/u, '');
    this.maxConcurrent = Math.max(1, Number(options.maxConcurrent ?? 2));
    // Pacing belongs to cache misses, before acquiring a scarce media slot.
    // Non-QQ callers remain unpaced unless they opt in (NapCat defaults to 2s).
    this.startDelayMaxMs = Math.min(10_000, positive(options.startDelayMaxMs));
    this.startDelayMinMs = Math.min(this.startDelayMaxMs, positive(options.startDelayMinMs));
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.publicResolverEnabled = options.publicResolverEnabled !== false;
    this.providerResolver = typeof options.providerResolver === 'function'
      ? options.providerResolver
      : null;
    this.logger = options.logger || console;
    this.cache = new Map();
    this.mediaFiles = new Map();
    this.inflight = new Map();
    this.verifiedInflight = new Map();
    this.active = 0;
    this.waiters = [];
    this.cacheReady = mkdir(this.cacheDirectory, { recursive: true }).catch(error => {
      // Direct URLs, static galleries and streaming still work without disk.
      this.logger.warn?.(`媒体缓存目录不可用：${error.message}`);
    });
    this.cacheReady.then(() => this.cleanupExpired())
      .catch(() => {});
    const cleanupIntervalMs = Math.max(30_000, Math.min(this.cacheTtlMs || 60_000, 60_000));
    this.cleanupTimer = setInterval(() => {
      this.cleanupExpired().catch((error) => {
        this.logger.warn(`媒体临时缓存清理失败：${error.message}`);
      });
    }, cleanupIntervalMs);
    this.cleanupTimer.unref?.();
  }

  async recoverBilibiliCard(card, chatClient) {
    return this.cardRecovery(card, { chatClient });
  }

  async acquireSlot() {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.waiters.push(resolve));
    // releaseSlot transfers its existing permit to us. Incrementing only after
    // waking left a gap where a new request could steal the permit.
  }

  releaseSlot() {
    const next = this.waiters.shift();
    if (next) next();
    else this.active = Math.max(0, this.active - 1);
  }

  async waitBeforeResolve(provider) {
    const delayMs = this.startDelayMinMs === this.startDelayMaxMs
      ? this.startDelayMinMs
      : Math.round(this.startDelayMinMs + this.random() * (this.startDelayMaxMs - this.startDelayMinMs));
    if (delayMs <= 0) return;
    this.logger.info?.(`媒体抓取等待：provider=${provider} delay_ms=${delayMs}`);
    await this.sleep(delayMs);
  }

  async cleanupExpired() {
    const now = Date.now();
    for (const [key, item] of this.cache) {
      if (item.expiresAt <= now) this.cache.delete(key);
    }
    for (const [id, item] of this.mediaFiles) {
      if (item.expiresAt > now) continue;
      this.mediaFiles.delete(id);
      if (item.filePath) await unlink(item.filePath).catch(() => {});
    }
    const protectedPaths = new Set([...this.mediaFiles.values()].map(item => item.filePath).filter(Boolean));
    const entries = await readdir(this.cacheDirectory).catch(() => []);
    const files = [];
    for (const entry of entries) {
      const filePath = path.join(this.cacheDirectory, entry);
      const info = await stat(filePath).catch(() => null);
      if (!info?.isFile()) continue;
      if (now - info.mtimeMs > this.cacheTtlMs && !protectedPaths.has(filePath)) {
        await unlink(filePath).catch(() => {});
      } else {
        files.push({ filePath, size: info.size, mtimeMs: info.mtimeMs });
      }
    }
    if (this.maxCacheBytes > 0) {
      let totalBytes = files.reduce((sum, item) => sum + item.size, 0);
      for (const item of files.sort((left, right) => left.mtimeMs - right.mtimeMs)) {
        if (totalBytes <= this.maxCacheBytes) break;
        if (protectedPaths.has(item.filePath)) continue;
        await unlink(item.filePath).catch(() => {});
        totalBytes -= item.size;
      }
    }
  }

  close() {
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
    for (const item of this.mediaFiles.values()) item.prefetchController?.abort();
  }

  registerMedia(value) {
    const id = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + this.cacheTtlMs;
    this.mediaFiles.set(id, {
      filePath: value.filePath,
      expiresAt,
      size: value.outputBytes || 0,
      mediaType: value.mediaType || value.contentType || 'video/mp4',
    });
    const officialUrl = this.officialPublicBaseUrl.startsWith('https://')
      ? `${this.officialPublicBaseUrl}/v1/qq/media/${id}?complete=1`
      : '';
    return {
      ...value,
      mediaId: id,
      url: `${this.publicBaseUrl}/v1/qq/media/${id}`,
      ...(officialUrl ? { officialUrl } : {}),
    };
  }

  async prepareAnimatedGalleryImages(provided, images, timeoutMs) {
    const animatedItems = Array.isArray(provided?.animatedItems)
      ? provided.animatedItems : [];
    if (!animatedItems.length || !Array.isArray(images) || !images.length) return images;
    const byIndex = new Map(animatedItems.map((item, index) => [
      Number.isInteger(item.imageIndex) ? item.imageIndex : index, item,
    ]));
    const replacements = await Promise.all(images.map(async (image, index) => {
      const item = byIndex.get(index);
      if (!item) return image;
      try {
        const converted = await convertAnimatedMediaToGif(item, {
          timeoutMs: Math.min(Math.max(1_000, Number(timeoutMs) || 1_000), 30_000),
          outputDirectory: this.cacheDirectory,
          ffmpegCommand: this.ffmpegCommand,
        });
        if (!converted) return image;
        const registered = this.registerMedia({
          filePath: converted.filePath,
          outputBytes: converted.outputBytes,
          mediaType: 'image/gif',
          extractor: 'douyin-animated-gallery',
          downloadBytes: converted.sourceBytes,
          direct: true,
        });
        return registered.url;
      } catch (error) {
        // An animated preview is optional. Keep the original static image so
        // the gallery can still be sent when a CDN or ffmpeg is unavailable.
        this.logger.warn?.(`抖音图文动效转换失败，回退静态图：index=${index + 1} error=${error.message}`);
        return image;
      }
    }));
    return replacements;
  }

  registerRemoteMedia(value) {
    if (positive(value.size) > MAX_MEDIA_BYTES) throw mediaTooLargeError(value.size);
    const id = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + this.cacheTtlMs;
    const item = {
      remoteUrl: value.mediaUrl,
      backupUrls: value.backupMediaUrls || [],
      requestHeaders: value.requestHeaders || {},
      expiresAt,
      size: positive(value.size),
      prefetchError: null,
    };
    this.mediaFiles.set(id, item);
    // Download in the background while the share card is rendered. The proxy
    // will await this promise and stream the completed local file to NapCat.
    const downloadStarted = Date.now();
    item.prefetchController = new AbortController();
    item.prefetchPromise = downloadDirectMedia({
      mediaUrl: value.mediaUrl, requestHeaders: value.requestHeaders || {},
      signal: item.prefetchController.signal,
    }, this.timeoutMs, this.cacheDirectory)
      .then((downloaded) => {
        item.filePath = downloaded.filePath;
        item.size = downloaded.outputBytes;
        item.remoteUrl = '';
        item.backupUrls = [];
        // The public URL is consumed only after the complete-file prefetch.
        // Start a fresh TTL window then so a slow 100–200 MB download cannot
        // expire while it is still being prepared for QQ Official.
        item.expiresAt = Math.max(item.expiresAt, Date.now() + this.cacheTtlMs);
        item.prefetchError = null;
        this.logger.info(`视频后台预下载完成：bytes=${item.size} download_ms=${Date.now() - downloadStarted}`);
        return item;
      })
      .catch((error) => {
        item.prefetchError = error;
        this.logger.warn(`视频后台预下载失败，回退流式代理：download_ms=${Date.now() - downloadStarted} reason=${error.name}`);
        return item;
      });
    // Start DNS/TLS/CDN negotiation immediately; card rendering can overlap
    // with this warm-up before QQ requests the proxy URL.
    // The proxy races all signed CDN candidates on the first request. Avoid a
    // separate warm request here: it consumes a connection and can compete
    // with NapCat's first range request instead of reducing latency.
    const officialUrl = this.officialPublicBaseUrl.startsWith('https://')
      ? `${this.officialPublicBaseUrl}/v1/qq/media/${id}?complete=1`
      : '';
    return {
      url: `${this.publicBaseUrl}/v1/qq/media/${id}`,
      ...(officialUrl ? { officialUrl } : {}),
      mediaId: id,
      ...(value.sourceId ? { sourceId: value.sourceId, contentKind: value.contentKind } : {}),
      title: value.title || '',
      coverUrl: value.coverUrl || '',
      author: value.author || '',
      avatarUrl: value.avatarUrl || '',
      provider: value.provider || '',
      tags: value.tags || [],
      images: value.images || [],
      publishedAt: positive(value.publishedAt),
      description: value.description || '',
      aiSummary: value.aiSummary || '',
      aiSummarySupported: value.aiSummarySupported === true,
      aiSummaryStatus: value.aiSummaryStatus || '',
      duration: positive(value.duration),
      ...(value.page ? { page: value.page, cid: value.cid } : {}),
      extractor: value.extractor || 'remote-stream-proxy',
      downloadBytes: 0,
      outputBytes: positive(value.size),
      quality: positive(value.quality),
      streamed: true,
    };
  }

  async rejectIfTooLarge(value) {
    try {
      const size = await probeRemoteSize(value, 2_000);
      if (size > MAX_MEDIA_BYTES) throw mediaTooLargeError(size);
      return size;
    } catch (error) {
      if (isMediaTooLargeError(error)) error.mediaMetadata = value;
      throw error;
    }
  }

  async getMediaFile(mediaId, { requireComplete = false } = {}) {
    const normalizedId = String(mediaId || '');
    const item = this.mediaFiles.get(normalizedId);
    if (!item || item.expiresAt <= Date.now()) {
      if (item) {
        this.mediaFiles.delete(normalizedId);
        if (item.filePath) await unlink(item.filePath).catch(() => {});
      }
      return null;
    }
    if (requireComplete && item.prefetchPromise) {
      await item.prefetchPromise;
      if (item.prefetchError) return null;
    }
    if (requireComplete && item.size > MAX_OFFICIAL_MEDIA_BYTES) {
      return { ...item, officialTooLarge: true };
    }
    // The prefetch is an optimization for NapCat. Official URL delivery uses
    // requireComplete above, so its public endpoint never falls back to a
    // live CDN stream or starts QQ's fetch before the local file is complete.
    if (item.prefetchPromise) {
      await Promise.race([
        item.prefetchPromise,
        new Promise((resolve) => setTimeout(resolve, Math.min(500, this.timeoutMs))),
      ]);
    }
    if (item.filePath) {
      const info = await stat(item.filePath).catch(() => null);
      if (info?.isFile()) return { ...item, size: info.size };
    }
    if (item.remoteUrl) return { ...item, remote: true };
    const info = await stat(item.filePath).catch(() => null);
    return info?.isFile() ? { ...item, size: info.size } : null;
  }

  warm(mediaId) {
    const item = this.mediaFiles.get(String(mediaId || ''));
    if (!item?.remoteUrl) return;
    warmRemoteMedia(item, { logger: this.logger }).catch(() => {});
  }

  async resolve(candidate, { skipStartDelay = false, startDelayGroup = {}, cacheOnly = false, retrieval = false } = {}) {
    if (!this.enabled) throw new Error('媒体解析未启用');
    // Share links carry per-user tracking parameters; normalize before cache
    // lookup so the same media is not resolved once per group/share URL.
    const rawKey = String(candidate?.url || '').trim();
    const sourceUrl = normalizeDownloadSource(rawKey) || rawKey;
    if (!sourceUrl) throw new Error('媒体地址为空');
    const provider = providerName(candidate);
    const requestedId = provider === 'douyin' ? douyinWorkId(sourceUrl) : '';
    const sourceCacheKey = mediaCacheKey(provider, shareCacheSource(provider, sourceUrl, requestedId));
    const workCacheKey = requestedId ? mediaCacheKey(provider, '', requestedId) : '';
    const lookupKeys = [workCacheKey, sourceCacheKey].filter(Boolean);
    // Directory sweeping runs at startup and on the cleanup timer. Checking
    // an individual cached result must not stat every file in the directory.
    let expiresBy = Infinity;
    const readCached = (keys = lookupKeys, matches = () => true) => {
      for (const cacheKey of keys) {
        const cached = this.cache.get(cacheKey);
        if (!cached) continue;
        const now = Date.now();
        if (cached.expiresAt <= now || !cached.value || [cached.value, ...(cached.value.mediaItems ?? [])]
          .some(item => item.mediaId && !(this.mediaFiles.get(item.mediaId)?.expiresAt > now))) {
          this.cache.delete(cacheKey);
          continue;
        }
        if (!matches(cached.value)) continue;
        const invalidReason = provider === 'douyin'
          ? validateDouyinCachedValue(cached.value, sourceUrl, requestedId) : '';
        if (invalidReason) {
          this.cache.delete(cacheKey);
          this.logger.warn?.(`媒体解析缓存失效：provider=${provider} reason=${invalidReason}`);
          continue;
        }
        this.logger.info?.(`媒体解析缓存命中：provider=${provider}`
          + ` sourceId=${cached.value?.sourceId || 'unknown'}`
          + ` contentKind=${cached.value?.contentKind || 'unknown'}`);
        expiresBy = cached.expiresAt;
        return cached.value;
      }
      return null;
    };
    // Cache probes never download. The caller may separately revalidate a source.
    if (cacheOnly) return readCached();
    // A verified short link may already be preparing this exact work.
    // Only a typed direct URL can join without another redirect lookup.
    const requestedKind = requestedId && douyinPathKind(sourceUrl);
    const readyWork = () => readCached() || (requestedKind
      && this.verifiedInflight.get(`${workCacheKey}:${requestedKind}`));
    const cached = readyWork();
    if (cached) return cached;
    const paced = !skipStartDelay && this.startDelayMaxMs > 0;
    const fixed = this.startDelayMinMs === this.startDelayMaxMs;
    if (paced && !fixed && !this.inflight.has(sourceCacheKey)) {
      // Explicit jitter callers retain their independent start windows.
      startDelayGroup.wait ??= this.waitBeforeResolve(provider);
      await startDelayGroup.wait;
      const ready = readyWork();
      if (ready) return ready;
    }
    const running = this.inflight.get(sourceCacheKey);
    if (running) {
      this.logger.info?.(`媒体解析共用任务：provider=${provider}`);
      // Official QQ must never wait behind a NapCat pacing timer.
      if (skipStartDelay) running.startNow?.();
      else if (running.delay) startDelayGroup.wait ??= running.delay;
      return running.task;
    }

    const wake = paced && fixed ? Promise.withResolvers() : null;
    if (wake) startDelayGroup.wait ??= this.waitBeforeResolve(provider);
    // Different opaque URLs may only share a media proxy / GIF conversion
    // after the provider has identified the work and its media type or CID.
    let verifiedKey;
    let aliases = [];
    const reuseVerified = (key, keys, matches) => {
      aliases = keys;
      const hit = readCached(keys, matches);
      if (hit) return hit;
      const other = this.verifiedInflight.get(key);
      if (other) return other;
      verifiedKey = key;
      this.verifiedInflight.set(key, task);
      return null;
    };
    const task = (async () => {
      if (wake) {
        await Promise.race([startDelayGroup.wait, wake.promise]);
        const ready = readyWork();
        if (ready) return ready;
      }
      await this.cacheReady;
      await this.acquireSlot();
      const deadline = Date.now() + this.maxExtractionMs;
      const remainingTimeout = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw mediaExtractionTimeoutError();
        return Math.min(this.timeoutMs, remaining);
      };
      try {
        // A short-link job could have published this exact part while we
        // were queued. Check before paying for another provider call.
        const ready = readyWork();
        if (ready) return ready;
        let sourceKey = sourceUrl;
        let publicMetadata = {};
        if (this.providerResolver) {
          try {
            const provided = await raceExtraction(this.providerResolver({
              url: sourceUrl,
              platform: provider,
              ...(retrieval ? { retrieval: true } : {}),
            }), remainingTimeout());
            if (provider === 'douyin' && provided?.sourceId) {
              const reason = validateDouyinCachedValue({ ...provided, url: provided.mediaUrl }, sourceUrl, requestedId);
              if (reason) throw new Error(`抖音作品身份或媒体类型不符：${reason}`);
              const key = mediaCacheKey(provider, '', String(provided.sourceId));
              const shared = reuseVerified(`${key}:${provided.contentKind}`, [key],
                value => String(value.sourceId) === String(provided.sourceId) && value.contentKind === provided.contentKind);
              if (shared) return shared;
            }
            if (Array.isArray(provided?.mediaItems) && provided.mediaItems.length > 1) {
              const registeredItems = [];
              for (const item of provided.mediaItems.slice(0, 4)) {
                const itemUrl = normalizeMediaUrl(item?.mediaUrl || item?.url || item?.videoUrl);
                if (!itemUrl) continue;
                const itemMetadata = {
                  sourceId: provided.sourceId, contentKind: provided.contentKind,
                  mediaUrl: itemUrl,
                  title: item.title || provided.title || '',
                  coverUrl: item.coverUrl || item.cover_url || item.cover
                    || provided.coverUrl || provided.cover || '',
                  author: item.author || provided.author || '',
                  avatarUrl: item.avatarUrl || provided.avatarUrl || '',
                  description: item.description || provided.description || '',
                  tags: item.tags?.length ? item.tags : (provided.tags || []),
                  duration: positive(item.duration || provided.duration),
                  size: positive(item.size),
                  provider,
                  extractor: 'provider-direct-multi',
                  downloadBytes: 0,
                  outputBytes: 0,
                  direct: true,
                };
                await this.rejectIfTooLarge(itemMetadata);
                if (provider === 'douyin') {
                  itemMetadata.requestHeaders = {
                    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
                    Referer: 'https://www.douyin.com/',
                  };
                }
                registeredItems.push(this.registerRemoteMedia(itemMetadata));
              }
              if (registeredItems.length > 1) {
                const coverImages = [...new Set(registeredItems
                  .map((item) => item.coverUrl).filter(Boolean))].slice(0, 18);
                return {
                  sourceId: provided.sourceId, contentKind: provided.contentKind,
                  mediaItems: registeredItems,
                  images: coverImages,
                  title: provided.title || registeredItems[0].title || '',
                  coverUrl: coverImages[0] || provided.coverUrl || '',
                  author: provided.author || registeredItems[0].author || '',
                  avatarUrl: provided.avatarUrl || registeredItems[0].avatarUrl || '',
                  description: provided.description || registeredItems[0].description || '',
                  tags: provided.tags || registeredItems[0].tags || [],
                  extractor: 'provider-direct-multi',
                  downloadBytes: 0,
                  outputBytes: 0,
                  direct: true,
                };
              }
            }
            if (provided?.mediaUrl) {
              let title = provided.title || '';
              let coverUrl = provided.coverUrl || '';
              let cardMetadata = provided;
              if ((!title || !coverUrl) && provider === 'xiaohongshu') {
                try {
                  const fallback = await resolveSharedUrl(sourceUrl, { timeoutMs: Math.min(remainingTimeout(), 5_000) });
                  title ||= fallback.title || '';
                  coverUrl ||= fallback.coverUrl || '';
                  cardMetadata = { ...fallback, ...provided,
                    author: provided.author || fallback.author || '',
                    avatarUrl: provided.avatarUrl || fallback.avatarUrl || '',
                    description: provided.description || fallback.description || '',
                    tags: provided.tags?.length ? provided.tags : (fallback.tags || []),
                  };
                } catch { /* provider video remains usable without card metadata */ }
              }
              const directMedia = {
                sourceId: provided.sourceId, contentKind: provided.contentKind,
                mediaUrl: provided.mediaUrl,
                title, coverUrl: coverUrl || (provided.images && provided.images[0]) || '',
                author: cardMetadata.author || '', avatarUrl: cardMetadata.avatarUrl || '',
                description: cardMetadata.description || '', tags: cardMetadata.tags || [],
                images: cardMetadata.images || [], provider,
                duration: positive(provided.duration),
                size: positive(provided.size),
                extractor: 'provider-direct',
                downloadBytes: 0,
                outputBytes: 0,
                direct: true,
              };
              // QQ/NapCat cannot reliably download signed Douyin CDN URLs
              // directly and often gets HTTP 403. Keep the provider result
              // metadata, but send Douyin through our authenticated stream
              // proxy so the server fetches it with browser-like headers.
              await this.rejectIfTooLarge(directMedia);
              if (provider === 'douyin') {
                directMedia.requestHeaders = {
                  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
                  Referer: 'https://www.douyin.com/',
                };
                return this.registerRemoteMedia(directMedia);
              }
              return { url: provided.mediaUrl, ...directMedia };
            }
            if (provided?.images?.length) {
              const galleryImages = await this.prepareAnimatedGalleryImages(
                provided,
                provided.images,
                remainingTimeout(),
              );
              return {
                sourceId: provided.sourceId, contentKind: provided.contentKind,
                images: galleryImages, title: provided.title || '',
                coverUrl: galleryImages[0] || provided.images[0] || '',
                author: provided.author || '', avatarUrl: provided.avatarUrl || '', tags: provided.tags || [],
                description: provided.description || '', extractor: 'provider-gallery',
                downloadBytes: 0, outputBytes: 0, direct: true,
              };
            }
            // Provider 拿不到可播媒体但取到了页面元数据。留给下面的 yt-dlp
            // 路径补全卡片，否则同一条链接会时而完整、时而只剩一个标题。
            // 已删除的内容不走这里：那种页面也会残留零碎元数据，降级只会用
            // yt-dlp 的报错盖掉真正的原因。
            if (provided?.metadataOnly && isRemovedError(provided.title || '')) {
              throw new Error(removedError(provider || '源站', String(provided.title)));
            }
            if (provided?.metadataOnly) {
              publicMetadata = {
                title: provided.title || '', coverUrl: provided.coverUrl || '',
                author: provided.author || '', avatarUrl: provided.avatarUrl || '',
                description: provided.description || '', tags: provided.tags || [],
              };
              this.logger.info(`媒体 Provider 只返回元数据，转 yt-dlp 取流：cover=${provided.coverUrl ? 'yes' : 'no'} author=${provided.author ? 'yes' : 'no'}`);
            }
          } catch (error) {
            // 源站已明确说内容没了：再降级到 yt-dlp 只会得到一句无关的
            // "Unsupported URL"，把真正的原因盖掉。直接把结论抛出去。
            if (isRemovedError(error)) {
              this.logger.info(`媒体源内容已删除，不再降级：${error.message}`);
              throw error;
            }
            if (isMediaTooLargeError(error) || isMediaExtractionTimeoutError(error)) throw error;
            // A failed Douyin type check must never become a guessed video or enter cache.
            if (provider === 'douyin') throw error;
            this.logger.warn(`媒体 Provider 失败，尝试公开页面解析：${error.message}`);
          }
        }
        if (provider === 'douyin') {
          throw new Error('抖音作品类型未确认，请稍后重试');
        }
        let bilibiliSource = null;
        try {
          bilibiliSource = extractBilibiliVideoId(sourceKey);
        } catch { /* sourceKey is validated later by the generic fallback */ }
        const isBilibili = Boolean(bilibiliSource || provider === 'bilibili');
        if (isBilibili) {
          try {
            const bilibili = await resolveBilibiliMedia(sourceKey, {
              timeoutMs: Math.min(remainingTimeout(), 15_000),
              bilibiliCookie: this.bilibiliCookie,
              bilibiliCookieProvider: this.bilibiliCookieProvider,
              aiSummaryTimeoutMs: Math.min(this.aiSummaryTimeoutMs, remainingTimeout()),
              shortLinkIdResolver: (url) => probeBilibiliShortLink(url, {
                command: this.command, timeoutMs: Math.min(remainingTimeout(), 15_000),
              }),
            });
            if (bilibili?.mediaUrl) {
              const identity = [bilibili.bvid || bilibili.aid, bilibili.page, bilibili.cid, bilibili.quality].join(':');
              const shared = reuseVerified(`bilibili:${identity}`, bilibiliAliases(bilibili),
                value => value.cid === bilibili.cid && value.quality === bilibili.quality);
              if (shared) return shared;
              await this.rejectIfTooLarge(bilibili);
              return this.registerRemoteMedia(bilibili);
            }
          } catch (error) {
            if (isBilibiliPartError(error)) throw error;
            if (isRemovedError(error)) {
              this.logger.info(`B站稿件已不可见，不再降级：${error.message}`);
              throw error;
            }
            if (isMediaTooLargeError(error) || isMediaExtractionTimeoutError(error)) throw error;
            // A short link may already have resolved to ?p=2. Keep that exact
            // part for yt-dlp even when the native playurl API fails.
            sourceKey = error.sourceUrl || sourceKey;
            publicMetadata = error.mediaMetadata || publicMetadata;
            this.logger.warn(`B站公开接口解析失败，转入通用兜底：${error.message}`);
          }
        }
        // Provider 已给出的元数据是权威的（登录态下的真实页面），公开页面
        // 只用来补它缺的字段，不能整份覆盖。
        const providerMetadata = publicMetadata;
        // Generic OG/video metadata does not identify a Bilibili part and can
        // point to P1 even on a P2 URL. Only the part-aware extractor may fall back.
        if (this.publicResolverEnabled && !isBilibili) {
          try {
            publicMetadata = await resolveSharedUrl(sourceUrl, {
              timeoutMs: Math.min(remainingTimeout(), 15_000),
            });
            if (publicMetadata.mediaUrl) {
              await this.rejectIfTooLarge({ mediaUrl: publicMetadata.mediaUrl });
              sourceKey = normalizeDownloadSource(publicMetadata.mediaUrl)
                || publicMetadata.mediaUrl;
            } else if (publicMetadata.canonicalUrl) {
              sourceKey = normalizeDownloadSource(publicMetadata.canonicalUrl)
                || sourceKey;
            }
            if (publicMetadata.platform === 'xiaohongshu' && !publicMetadata.mediaUrl && publicMetadata.images?.length) {
              return {
                images: publicMetadata.images,
                title: publicMetadata.title || '',
                coverUrl: publicMetadata.images[0] || '',
                author: publicMetadata.author || '', avatarUrl: publicMetadata.avatarUrl || '', tags: publicMetadata.tags || [],
                description: publicMetadata.description || '',
                extractor: 'public-metadata-gallery', downloadBytes: 0,
                outputBytes: 0, direct: true,
              };
            }
          } catch (error) {
            if (isRemovedError(error)) {
              this.logger.info(`媒体源内容已删除，不再降级：${error.message}`);
              throw error;
            }
            if (isMediaTooLargeError(error) || isMediaExtractionTimeoutError(error)) throw error;
            if (provider === 'xiaohongshu') {
              throw new Error(`小红书图文解析失败：公开页面不可访问（${error.message}）`);
            }
            // Other platforms may still use yt-dlp as a fallback.
          }
          // 公开页面拿到的字段只填 Provider 没给的那些。
          publicMetadata = { ...publicMetadata, ...pruneEmpty(providerMetadata) };
        }
        // 小红书图文笔记没有视频流时，不应再交给 yt-dlp 当视频处理。
        // 没有 Provider 且公开页面没有图片元数据，就明确失败并等待授权 Provider。
        if (provider === 'xiaohongshu'
          && !publicMetadata.mediaUrl
          && !publicMetadata.images?.length) {
          throw new Error('小红书图文详情不可用：Provider 和公开页面均未返回可用媒体，无法确认笔记状态或账号权限');
        }
        let downloaded;
        try {
          downloaded = await runYtDlp(sourceKey, {
            command: this.command,
            timeoutMs: remainingTimeout(),
            outputDirectory: this.cacheDirectory,
            cookiesFile: this.cookiesFile,
            cookie: this.cookie,
          });
        } catch (ytError) {
          if (isBilibili) throw ytError;
          try {
            if (ytError?.code === 'MEDIA_EXTRACTION_TIMEOUT') throw ytError;
            downloaded = await extractHtmlVideo(sourceKey, remainingTimeout(), this.cacheDirectory);
          } catch (htmlError) {
            throw new Error(`${ytError.message}；网页兜底：${htmlError.message}`);
          }
        }
        if (isBilibili && publicMetadata.page) {
          downloaded = { ...downloaded, ...publicMetadata };
        }
        // Generic direct-file extractors use the MP4 basename as a title.
        // XHS notes can intentionally have no title: retain their source title.
        if (provider === 'xiaohongshu') downloaded.title = publicMetadata.title || '';
        else downloaded.title ||= publicMetadata.title || '';
        downloaded.coverUrl ||= publicMetadata.coverUrl || '';
        downloaded.author ||= publicMetadata.author || '';
        downloaded.avatarUrl ||= publicMetadata.avatarUrl || '';
        downloaded.description ||= publicMetadata.description || '';
        downloaded.tags ||= publicMetadata.tags || [];
        return this.registerMedia(downloaded);
      } finally {
        this.releaseSlot();
      }
    })().then((value) => {
      const sourceTtlMs = provider === 'douyin' && !requestedId
        ? Math.min(this.cacheTtlMs, this.douyinShortLinkCacheTtlMs)
        : this.cacheTtlMs;
      if (this.cacheTtlMs > 0 && (provider !== 'douyin'
        || (value.sourceId && ['gallery', 'video'].includes(value.contentKind)))) {
        const entries = [[sourceCacheKey, sourceTtlMs], ...aliases.map(key => [key, this.cacheTtlMs])];
        const now = Date.now();
        for (const [cacheKey, ttlMs] of entries) {
          if (ttlMs > 0) this.cache.set(cacheKey, { value, expiresAt: Math.min(now + ttlMs, expiresBy) });
        }
        while (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value);
      }
      return value;
    }).finally(() => {
      // Publish success before removing the shared task so a racing waiter
      // always sees either the task or its cache entry, never an empty gap.
      this.inflight.delete(sourceCacheKey);
      if (verifiedKey) this.verifiedInflight.delete(verifiedKey);
    });
    this.inflight.set(sourceCacheKey, { task, startNow: wake?.resolve, delay: wake ? startDelayGroup.wait : null });
    return task;
  }
}
