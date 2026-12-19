import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeMediaUrl } from './media-link-extractor.js';
import { isXhsRemovedCode, looksRemoved, removedError } from './media-removed.js';

const XHS_NON_AUTHOR_LABELS = new Set([
  '我', '首页', '发现', '通知', '消息', '登录', '注册', '搜索', '推荐', '热门',
  '我的', '账号', '用户', '个人中心',
]);

function cleanXhsAuthor(value) {
  const name = String(value || '').trim();
  if (!name || XHS_NON_AUTHOR_LABELS.has(name)
    || name.includes('登录后') || name.includes('登录/注册') || name.includes('个人中心')) {
    return '';
  }
  return name.slice(0, 120);
}

const DEFAULT_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'parser/xhs_resolver.py',
);

export function normalizeXhsProviderData(data = {}) {
  const kind = data.media_type || data.mediaKind || data.type;
  const gallery = ['normal', 'gallery', 'image'].includes(kind);
  const mediaUrl = gallery ? '' : normalizeMediaUrl(data.video_url || data.videoUrl);
  if (kind === 'video' && !mediaUrl) throw new Error('视频笔记没有可用视频流，不能将封面作为图文发送');
  const rawImages = data.images || data.image_list;
  const images = [...new Set((Array.isArray(rawImages) ? rawImages : [])
    .map((item) => normalizeMediaUrl(typeof item === 'string' ? item : item?.url_default || item?.url || item?.original_url))
    .filter(Boolean))].slice(0, 18);
  if (!mediaUrl && !images.length) throw new Error('Spider_XHS Provider 未返回媒体');
  const user = data.user || data.user_info || data.userInfo
    || (typeof data.author === 'object' ? data.author : null) || {};
  const author = cleanXhsAuthor((typeof data.author === 'string' ? data.author : '')
    || data.author_name || data.authorName || user.nickname || user.nickName || user.nick_name || '');
  return { mediaUrl, images: mediaUrl ? [] : images, coverUrl: normalizeMediaUrl(data.cover || data.cover_url || data.coverUrl || images[0] || ''), title: String(data.title || ''),
    size: Number(data.size || data.video_size || data.videoSize || 0) || 0,
    author,
    avatarUrl: author ? normalizeMediaUrl(data.avatarUrl || data.author_avatar
      || user.avatar || user.avatarUrl || user.avatar_url || '') : '',
    tags: (Array.isArray(data.tags) ? data.tags : (data.tagList || data.tag_list || []))
      .map(tag => typeof tag === 'string' ? tag : tag?.name).filter(Boolean),
    description: String(data.description || data.desc || '').replaceAll('[话题]', '').slice(0, 4000) };
}

function runResolver(url, { command, scriptPath, timeoutMs, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [
      scriptPath, '--url', url, '--timeout', String(Math.max(0.1, timeoutMs / 1000)),
    ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('小红书 Provider 解析超时'));
      if (code !== 0) return reject(new Error(`小红书 Provider 异常：${stderr.trim().slice(-300)}`));
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch {
        reject(new Error('小红书 Provider 返回了无效 JSON'));
      }
    });
  });
}

export function createXhsProvider(options = {}) {
  const apiUrl = String(options.apiUrl || '').trim();
  const providerUrl = String(options.providerUrl || '').trim();
  if (!apiUrl && !providerUrl) return null;
  // Browser Provider: 40s queue + 35s resolve + cleanup/transport overhead.
  // The standalone API script retains its shorter default.
  const timeoutMs = Math.max(100, Number(options.timeoutMs ?? (providerUrl ? 85_000 : 6_000)));
  const command = options.command || 'python3';
  const scriptPath = options.scriptPath || DEFAULT_SCRIPT;
  const headersJson = String(options.headersJson || '').trim();
  const userAgent = String(options.userAgent || '').trim();
  const cookie = String(options.cookie || '').trim();
  return async ({ url, platform, retrieval }) => {
    if (platform !== 'xiaohongshu') return null;
    if (providerUrl) {
      const response = await fetch(providerUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, ...(retrieval ? { retrieval: true } : {}) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`Spider_XHS Provider HTTP ${response.status}`);
      const external = await response.json();
      if (external?.status !== 'success') {
        const message = String(external?.msg || 'Spider_XHS Provider 解析失败');
        if (external?.removed === true || isXhsRemovedCode(external?.code) || looksRemoved(message)) {
          throw new Error(removedError('小红书', message.replace(/^.*content_removed:\s*/u, '')));
        }
        throw new Error(message);
      }
      return normalizeXhsProviderData(external.data || external);
    }
    const result = await runResolver(url, {
      command, scriptPath, timeoutMs,
      env: {
        ...process.env,
        XHS_DETAIL_API_URL: apiUrl,
        ...(headersJson ? { XHS_HEADERS_JSON: headersJson } : {}),
        ...(userAgent ? { XHS_USER_AGENT: userAgent } : {}),
        ...(cookie ? { XHS_COOKIE: cookie } : {}),
      },
    });
    if (result?.status !== 'success') {
      const message = String(result?.msg || '小红书 Provider 解析失败');
      if (result?.removed === true || message.includes('content_removed') || looksRemoved(message)) {
        throw new Error(removedError('小红书', message.replace(/^.*content_removed:\s*/u, '')));
      }
      throw new Error(message);
    }
    const mediaUrl = normalizeMediaUrl(result.data?.video_url);
    const images = [...new Set((Array.isArray(result.data?.images) ? result.data.images : [])
      .map(normalizeMediaUrl).filter(Boolean))].slice(0, 18);
    if (!mediaUrl && images.length === 0) throw new Error('小红书 Provider 未返回可发送的视频或图片');
    const normalized = normalizeXhsProviderData(result.data || {});
    return {
      mediaUrl,
      size: Number(result.data?.size || result.data?.video_size || result.data?.videoSize || normalized.size || 0) || 0,
      images,
      coverUrl: normalizeMediaUrl(result.data?.cover),
      title: String(result.data?.title || normalized.title || ''),
      author: normalized.author,
      avatarUrl: normalized.avatarUrl,
      tags: normalized.tags,
      description: String(result.data?.description || '').slice(0, 4000),
      watermarked: result.data?.watermarked === true,
    };
  };
}
