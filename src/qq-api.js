import { WebMemeConfirmation } from './web-meme-confirmation.js';
import { withReplyPriority, replyPriorityState } from './reply-priority.js';
import { RocoKnowledge } from './roco-knowledge.js';
import { selectMerchantItems } from './roco-merchant-selection.js';
import { timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createMediaRequestReplay } from './media-request-replay.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenAICompatibleChatClient } from './chat-client.js';
import { ActiveReplyDecider } from './active-reply.js';
import { RepeatDetector } from './repeat-detector.js';
import { PeerBotContinuationDecider } from './peer-bot-gate.js';
import { MemeStore } from './meme-store.js';
import { LongtuLibrary } from './longtu-library.js';
import { LongtuSemanticIndex } from './longtu-semantic.js';
import { parseAdminUsers, parseProtectedRoles } from './longtu-management.js';
import {
  DEFAULT_LONGTU_TAG_RELATIONS,
  normalizeLongtuTagRelations,
} from './longtu-tag-relations.js';
import { QqMemoryStore } from './qq-memory-store.js';
import { QqGroupMemory } from './group-memory.js';
import { createSwitchableChatClient } from './chat-provider-switch.js';
import { QqPersonaStore } from './qq-persona-store.js';
import { QqPersonaManager } from './qq-persona-manager.js';
import { QqBotService } from './qq-service.js';
import { QqUsageTracker } from './qq-usage-tracker.js';
import { createCommandCodeQuotaReader } from './commandcode-quota.js';
import { LongtuWebSearch } from './web-search.js';
import { MediaResolver } from './media-resolver.js';
import { proxyRemoteMedia } from './media-stream-proxy.js';
import { MediaUsageTracker } from './media-usage-tracker.js';
import { createXhsProvider } from './xhs-provider.js';
import { createDouyinProvider } from './douyin-provider.js';
import { createBilibiliSessionProvider } from './bilibili-session-provider.js';
import { CultureCache } from './culture-cache.js';
import { MemeKnowledgeStore } from './meme-knowledge.js';
import { MemeCorpusStore } from './meme-corpus.js';
import { VideoLearningStore } from './video-learning-store.js';
import { TiebaStyleStore } from './tieba-style-store.js';
import { TiebaStyleLearner } from './tieba-style-learning.js';
import { createLearningReportRenderer, renderWebLearningResponse } from './learning-report-image.js';
import { VideoLearningCoordinator } from './video-learning.js';
import { JevAtmosphereGate, JevRuntimeState } from './jev-atmosphere-gate.js';
import { JevResponseModeMemory } from './jev-response-mode.js';
import { ReplyTurnPlanner } from './reply-turn-planner.js';

// DeepSeek Vision's inline request limit is 48 MiB. Keep the bridge/API
// aligned with that limit so multi-image payloads are not rejected locally.
const MAX_REQUEST_BYTES = 48 * 1024 * 1024;
const currentFile = fileURLToPath(import.meta.url);
const currentDirectory = path.dirname(currentFile);
const projectRoot = path.resolve(currentDirectory, '..');

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function parsePositiveInteger(value) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseNonnegativeInteger(value, defaultValue = 0) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : defaultValue;
}

function parsePositiveNumber(value) {
  const parsed = Number.parseFloat(value ?? '');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseBoolean(value, defaultValue = false) {
  const normalized = String(value ?? '').trim();
  if (!normalized) return defaultValue;
  return !/^(?:0|false|off|no)$/i.test(normalized);
}

function parseProbability(value, defaultValue) {
  const parsed = Number.parseFloat(value ?? '');
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
    ? parsed
    : defaultValue;
}

function parseIdentifierSet(value) {
  return new Set(String(value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean));
}

function resolveJevConfig() {
  const mainModel = process.env.LLM_MODEL?.trim() || 'deepseek-chat';
  const model = process.env.LONGTU_QQ_JEV_MODEL?.trim() || mainModel;
  const usesDeepSeek = /^deepseek(?:-|$)/i.test(model);
  return {
    model,
    apiKey: process.env.LONGTU_QQ_JEV_API_KEY?.trim()
      || (usesDeepSeek
        ? process.env.LLM_API_KEY?.trim()
        : process.env.TYPESAFE_API_KEY?.trim()),
    baseUrl: process.env.LONGTU_QQ_JEV_BASE_URL?.trim()
      || (usesDeepSeek
        ? process.env.LLM_BASE_URL?.trim()
        : process.env.TYPESAFE_BASE_URL?.trim()),
  };
}

// 按群限定可解析的平台，格式 `群号:平台|平台,群号:平台`。列进来的群只放行
// 列出的平台，比 QQ_MEDIA_EXCLUDED_GROUPS 的整群开关更精确，因此优先生效。
function parseGroupProviderMap(value) {
  const result = new Map();
  for (const entry of String(value ?? '').split(',')) {
    const separator = entry.indexOf(':');
    if (separator <= 0) continue;
    const groupId = entry.slice(0, separator).trim();
    const providers = entry.slice(separator + 1)
      .split('|')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (!groupId || !providers.length) continue;
    result.set(groupId, new Set(providers));
  }
  return result;
}

// 按群登记参考 Bot，格式 `群号:QQ号|QQ号,群号:QQ号`。
function parseGroupUserMap(value) {
  const result = new Map();
  for (const entry of String(value ?? '').split(',')) {
    const separator = entry.indexOf(':');
    if (separator <= 0) continue;
    const groupId = entry.slice(0, separator).trim();
    const userIds = entry.slice(separator + 1)
      .split('|')
      .map((item) => item.trim())
      .filter(Boolean);
    if (!groupId || userIds.length === 0) continue;
    result.set(groupId, [...new Set([...(result.get(groupId) ?? []), ...userIds])]);
  }
  return result;
}

function parseIdentifierNumberMap(value) {
  const result = new Map();
  for (const entry of String(value ?? '').split(',')) {
    const separator = entry.lastIndexOf('=');
    if (separator <= 0) continue;
    const identifier = entry.slice(0, separator).trim();
    const limit = parseNonnegativeInteger(entry.slice(separator + 1), -1);
    if (identifier && limit >= 0) result.set(identifier, limit);
  }
  return result;
}

function parseNonnegativeIntegerList(value) {
  const entries = String(value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return undefined;
  const parsed = entries.map((entry) => parseNonnegativeInteger(entry, -1));
  return parsed.some((entry) => entry < 0) ? undefined : parsed;
}

async function readOptionalConfig(filePath, label) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    console.warn(`无法读取${label} ${filePath}：${error.message}`);
    return '';
  }
}

async function readMemberAliases(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
      throw new Error('根节点必须是对象');
    }
    return Object.fromEntries(Object.entries(parsed).filter(([speakerId, alias]) => (
      /^[a-f0-9]{6}$/.test(speakerId)
      && typeof alias === 'string'
      && alias.trim()
    )));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`无法读取 QQ 群成员标注 ${filePath}：${error.message}`);
    }
    return {};
  }
}

async function readLongtuTagRelations(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    const relations = normalizeLongtuTagRelations(parsed);
    if (relations.length === 0) throw new Error('没有可用的关联词族');
    return relations;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`无法读取图库关联词库 ${filePath}：${error.message}，回退内置词库`);
    }
    return DEFAULT_LONGTU_TAG_RELATIONS;
  }
}

async function readOptionalLongtuTagRelations(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    if (parsed?.override !== true) return null;
    return normalizeLongtuTagRelations(parsed);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`无法读取自定义图库词族 ${filePath}：${error.message}`);
    }
    return null;
  }
}

function sendJson(response, statusCode, body) {
  const serialized = JSON.stringify(body);
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(serialized),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(serialized);
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      throw new HttpError(413, '请求体过大');
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    throw new HttpError(400, '请求体不能为空');
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是有效 JSON');
  }
}

function isAuthorized(request, expectedToken) {
  const authorization = String(request.headers.authorization ?? '');
  const providedToken = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length).trim()
    : '';
  const expected = Buffer.from(expectedToken);
  const provided = Buffer.from(providedToken);
  return expected.length === provided.length
    && expected.length > 0
    && timingSafeEqual(expected, provided);
}

export function createQqApiServer(options) {
  const renderLearningReport = options.renderLearningReport ?? createLearningReportRenderer(
    process.env.BILIBILI_PROVIDER_URL || process.env.DOUYIN_PROVIDER_URL,
  );
  const { service, apiToken } = options;
  const replayMediaRequest = createMediaRequestReplay();
  const health = options.health ?? (() => ({ ok: true }));
  const usageTracker = options.usageTracker;
  const mediaUsageTracker = options.mediaUsageTracker;
  const mediaResolver = options.mediaResolver;
  const videoLearningStore = options.videoLearningStore;
  const adminUsers = options.adminUsers ?? new Set();
  const usageReportUsers = options.usageReportUsers ?? adminUsers;
  const exaKeyStatus = options.exaKeyStatus ?? (() => null);
  const videoLearningReport = options.videoLearningReport ?? (() => null);
  const commandCodeQuota = options.commandCodeQuota ?? (async () => null);

  let activeMessages = 0;
  const server = createServer(async (request, response) => {
    let handlingMessage = false;
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/healthz') {
        sendJson(response, 200, await health());
        return;
      }

      if (request.method === 'GET' && url.pathname === '/v1/qq/operations') {
        if (!isAuthorized(request, apiToken)) {
          sendJson(response, 401, { ok: false, error: '认证失败' }); return;
        }
        sendJson(response, 200, { ok: true, activeMessages, ...replyPriorityState() });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/v1/qq/tieba-style') {
        if (!isAuthorized(request, apiToken)) {
          sendJson(response, 401, { ok:false, error:'认证失败' }); return;
        }
        const store = options.tiebaStyleStore;
        sendJson(response, 200, { enabled:Boolean(store), status:store?.status(),
          vocabulary:store?.vocabulary(), examples:store?.candidates(20) });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/v1/qq/usage') {
        if (!isAuthorized(request, apiToken)) {
          sendJson(response, 401, { ok: false, error: '认证失败' });
          return;
        }
        if (!usageTracker) {
          sendJson(response, 503, { ok: false, error: '用量统计尚未启用' });
          return;
        }
        const startAt = Number(url.searchParams.get('start_at'));
        const endAt = Number(url.searchParams.get('end_at'));
        const limit = Number(url.searchParams.get('limit'));
        const report = usageTracker.getReport({
          allGroups: url.searchParams.get('all_groups') === 'true',
          startAt: Number.isFinite(startAt) && startAt > 0 ? startAt : undefined,
          endAt: Number.isFinite(endAt) && endAt > 0 ? endAt : undefined,
          limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
          exaKeyStatus: exaKeyStatus(),
        });
        report.videoLearningCatchup = videoLearningReport(report.startAt, report.endAt);
        try { report.commandCodeQuota = await commandCodeQuota(); }
        catch { report.commandCodeQuota = { enabled: true, status: 'unavailable', windows: [] }; }
        sendJson(response, 200, {
          ok: true,
          admin_user_ids: [...adminUsers],
          report_user_ids: [...usageReportUsers],
          report,
        });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/qq/media-usage') {
        if (!isAuthorized(request, apiToken)) {
          sendJson(response, 401, { ok: false, error: '认证失败' });
          return;
        }
        sendJson(response, 200, {
          ok: true,
          report: mediaUsageTracker?.getReport({
            startAt: Number(url.searchParams.get('start_at')) || 0,
            endAt: Number(url.searchParams.get('end_at')) || Date.now(),
          }) ?? { totals: {}, byProvider: [] },
        });
        return;
      }

      if (url.pathname === '/v1/qq/learning/deliveries') {
        if (!isAuthorized(request, apiToken)) {
          sendJson(response, 401, { ok: false, error: '认证失败' });
          return;
        }
        if (!videoLearningStore) {
          sendJson(response, 503, { ok: false, error: '视频学习存储尚未启用' });
          return;
        }
        if (request.method !== 'GET') {
          sendJson(response, 405, { ok: false, error: '只允许 GET' });
          return;
        }
        const limit = Number(url.searchParams.get('limit'));
        const leaseMs = Number(url.searchParams.get('lease_ms'));
        const claimed = videoLearningStore.claimDeliveries(
          Number.isInteger(limit) && limit > 0 ? limit : 10,
          Number.isInteger(leaseMs) && leaseMs > 0 ? Math.max(leaseMs, 600_000) : 600_000,
        );
        const deliveries = [];
        for (const delivery of claimed) {
          try {
            if (delivery.payload.reportImage) {
              delivery.payload.imageFile = await renderLearningReport(delivery.payload.reportText || delivery.payload.text, delivery.payload.reportItems || []);
            }
            deliveries.push(delivery);
          } catch (error) {
            // Keep a failed receipt so the durable report retry can regenerate it.
            videoLearningStore.completeDelivery(delivery.deliveryId, { sent: false, error: error.message });
          }
        }
        sendJson(response, 200, { ok: true, deliveries });
        return;
      }

      if (url.pathname === '/v1/qq/learning/receipts') {
        if (!isAuthorized(request, apiToken)) {
          sendJson(response, 401, { ok: false, error: '认证失败' });
          return;
        }
        if (!videoLearningStore) {
          sendJson(response, 503, { ok: false, error: '视频学习存储尚未启用' });
          return;
        }
        if (request.method !== 'POST') {
          sendJson(response, 405, { ok: false, error: '只允许 POST' });
          return;
        }
        const payload = await readJsonBody(request);
        const deliveryId = String(payload.delivery_id ?? payload.deliveryId ?? '').trim();
        if (!deliveryId) {
          sendJson(response, 400, { ok: false, error: '缺少 delivery_id' });
          return;
        }
        const delivery = videoLearningStore.completeDelivery(deliveryId, {
          sent: payload.sent !== false,
          error: payload.error,
        });
        if (!delivery) {
          sendJson(response, 404, { ok: false, error: '投递记录不存在' });
          return;
        }
        sendJson(response, 200, { ok: true, delivery });
        return;
      }

      const mediaMatch = ['GET', 'HEAD'].includes(request.method)
        ? url.pathname.match(/^\/v1\/qq\/media\/([A-Za-z0-9_-]+)$/u)
        : null;
      if (mediaMatch) {
        const requireComplete = url.searchParams.get('complete') === '1';
        const mediaFile = await mediaResolver?.getMediaFile(mediaMatch[1], { requireComplete });
        if (!mediaFile) {
          sendJson(response, requireComplete ? 503 : 404, {
            ok: false,
            error: requireComplete ? 'MEDIA_NOT_READY' : 'MEDIA_EXPIRED',
            message: requireComplete ? '视频尚未完成完整下载，请稍后重试' : '视频已过期或不存在',
          });
          return;
        }
        if (mediaFile.officialTooLarge) {
          sendJson(response, 413, {
            ok: false, error: 'MEDIA_TOO_LARGE', message: '官方 QQ 视频超过 200 MB 上限',
          });
          return;
        }
        if (mediaFile.remote) {
          if (request.method === 'HEAD') {
            response.writeHead(mediaFile.size > 0 ? 200 : 204, {
              'Content-Type': mediaFile.mediaType || 'video/mp4',
              ...(mediaFile.size > 0 ? { 'Content-Length': String(mediaFile.size) } : {}),
              'Cache-Control': 'private, max-age=600',
              'Accept-Ranges': 'bytes',
              'X-Content-Type-Options': 'nosniff',
            });
            response.end();
            return;
          }
          await proxyRemoteMedia(request, response, mediaFile);
          return;
        }
        const size = Number(mediaFile.size) || 0;
        if (size <= 0) {
          sendJson(response, 503, { ok: false, error: 'MEDIA_EMPTY', message: '视频文件为空' });
          return;
        }
        const range = String(request.headers.range || '').match(/^bytes=(\d*)-(\d*)$/u);
        let start = 0;
        let end = Math.max(0, size - 1);
        let status = 200;
        if (range && size > 0) {
          const requestedStart = range[1] ? Number(range[1]) : NaN;
          const requestedEnd = range[2] ? Number(range[2]) : NaN;
          if (Number.isFinite(requestedStart)) start = requestedStart;
          else if (Number.isFinite(requestedEnd)) {
            start = Math.max(0, size - requestedEnd);
            end = size - 1;
          }
          if (Number.isFinite(requestedStart) && Number.isFinite(requestedEnd)) end = requestedEnd;
          if (start < 0 || start >= size || end < start) {
            response.writeHead(416, { 'Content-Range': `bytes */${size}` });
            response.end();
            return;
          }
          end = Math.min(end, size - 1);
          status = 206;
        }
        const headers = {
          'Content-Type': mediaFile.mediaType || 'video/mp4',
          'Content-Length': String(Math.max(0, end - start + 1)),
          'Cache-Control': 'private, max-age=600',
          'Content-Disposition': 'inline',
          'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff',
          ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
        };
        response.writeHead(status, headers);
        if (request.method === 'HEAD') {
          response.end();
          return;
        }
        createReadStream(mediaFile.filePath, { start, end })
          .on('error', () => response.destroy())
          .pipe(response);
        return;
      }

      if (url.pathname === '/v1/qq/learning-report-receipt') {
        if (request.method !== 'POST') { sendJson(response, 405, { ok: false });return; }
        if (!isAuthorized(request, apiToken)) { sendJson(response, 401, { ok: false });return; }
        const body = await readJsonBody(request);
        const ok = service.webMemeLearning && new WebMemeConfirmation(service.webMemeLearning)
          .bindDelivery(body.token, body.message_id);
        sendJson(response, ok ? 200 : 409, { ok: Boolean(ok) });return;
      }

      if (url.pathname === '/v1/qq/merchant/select') {
        if (request.method !== 'POST') { sendJson(response, 405, { ok: false }); return; }
        if (!isAuthorized(request, apiToken)) { sendJson(response, 401, { ok: false }); return; }
        const body = await readJsonBody(request);
        const selected = await selectMerchantItems(service.chatClient, body.items);
        sendJson(response, 200, { ok: true, selected });
        return;
      }

      if (url.pathname !== '/v1/qq/message') {
        sendJson(response, 404, { ok: false, error: '接口不存在' });
        return;
      }
      if (request.method !== 'POST') {
        sendJson(response, 405, { ok: false, error: '只允许 POST' });
        return;
      }
      if (!isAuthorized(request, apiToken)) {
        sendJson(response, 401, { ok: false, error: '认证失败' });
        return;
      }

      activeMessages++; handlingMessage = true;
      const payload = await readJsonBody(request);
      const rawResult = await replayMediaRequest(
        request.headers['x-longtu-media-request'], payload,
        () => withReplyPriority(payload.observe_only !== true, () => service.handleMessage(payload)),
      );
      const result = await renderWebLearningResponse(rawResult, renderLearningReport);
      if (result.mode === 'web-meme-learning-report' && service.webMemeLearning) {
        try {
          const confirmation = new WebMemeConfirmation(service.webMemeLearning);
          const scope = {
            chatType: payload.message_type === 'private' ? 'private' : 'group',
            groupId: String(payload.group_id || ''), userId: String(payload.user_id || ''), botUserId: String(payload.bot_user_id || ''),
          };
          const text = rawResult.messages?.find(row => row.type === 'text')?.text;
          const image = result.messages?.find(row => row.type === 'image')?.base64;
          confirmation.rememberReportImage(scope, text, image);
          if (image) result.learning_delivery_token = confirmation.issueDelivery(scope, text);
        } catch (error) { console.warn('学习报告引用索引保存失败：', error?.name); }
      }
      sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      console.error('QQ API 原始异常：', error?.stack || error);
      const statusCode = error.statusCode
        ?? (error instanceof TypeError ? 400 : 500);
      if (statusCode >= 500) {
        console.error('QQ API 处理消息失败：', error);
      }
      sendJson(response, statusCode, {
        ok: false,
        error: statusCode >= 500 ? 'QQ Bot 服务暂时不可用' : error.message,
      });
    } finally { if (handlingMessage) activeMessages--; }
  });

  server.on('clientError', (_error, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  return server;
}

export async function createQqRuntime() {
  const longtuIndexPath = path.join(projectRoot, 'data/longtu-index.json');
  const longtuExclusionsPath = path.join(projectRoot, 'data/longtu-exclusions.json');
  const crazyThursdayEntriesPath = path.resolve(
    projectRoot,
    process.env.QQ_CRAZY_THURSDAY_ENTRIES_FILE?.trim()
      || 'data/crazy-thursday-entries.json',
  );
  const bundledLongtuDirectory = path.join(projectRoot, 'memes', 'longtu');
  const longtuTextAliasesPath = path.join(projectRoot, 'config/longtu-text-aliases.json');
  const libraryDatabasePath = path.resolve(
    projectRoot,
    process.env.LONGTU_LIBRARY_DATABASE_FILE?.trim()
      || 'data/longtu-library.sqlite',
  );
  const libraryAssetsDirectory = path.resolve(
    projectRoot,
    process.env.LONGTU_LIBRARY_ASSETS_DIR?.trim()
      || 'data/longtu-library/assets',
  );
  const longtuLibrary = new LongtuLibrary({
    databaseFilePath: libraryDatabasePath,
    assetsDirectory: libraryAssetsDirectory,
    seedAliasesFilePath: longtuTextAliasesPath,
  });
  await longtuLibrary.load();
  const configuredLongtuLimit = parsePositiveInteger(process.env.LONGTU_LIMIT);
  const configuredLongtuMaxScore = Number.parseFloat(process.env.LONGTU_MAX_SCORE ?? '');
  const memeStore = new MemeStore([bundledLongtuDirectory], {
    longtuIndexPath,
    longtuExclusionsPath,
    trustedLongtuDirectory: bundledLongtuDirectory,
    longtuLimit: configuredLongtuLimit,
    longtuMaxScore: Number.isFinite(configuredLongtuMaxScore)
      && configuredLongtuMaxScore >= 0
      ? configuredLongtuMaxScore
      : undefined,
    longtuLibrary,
  });

  const conversationFile = process.env.QQ_CONVERSATION_MEMORY_FILE?.trim()
    || 'data/qq-conversation-memory.json';
  const memoryDatabaseFile = process.env.QQ_MEMORY_DATABASE_FILE?.trim()
    || 'data/qq-memory.sqlite';
  const rawMessageRetentionDays = parsePositiveNumber(
    process.env.QQ_MEMORY_RAW_RETENTION_DAYS,
  );
  const maintenanceHours = parsePositiveNumber(
    process.env.QQ_MEMORY_MAINTENANCE_HOURS,
  );
  const conversationStore = new QqMemoryStore({
    maxMessages: parsePositiveInteger(process.env.CONVERSATION_MEMORY_MESSAGES),
    maxCharacters: parsePositiveInteger(process.env.CONVERSATION_MEMORY_CHARACTERS),
    maxConversations: parsePositiveInteger(process.env.CONVERSATION_MEMORY_CONVERSATIONS),
    maxStoredMessages: parsePositiveInteger(process.env.QQ_MEMORY_MAX_STORED_MESSAGES),
    maxTotalStoredMessages: parsePositiveInteger(
      process.env.QQ_MEMORY_MAX_TOTAL_STORED_MESSAGES,
    ),
    minStoredMessagesPerConversation: parsePositiveInteger(
      process.env.QQ_MEMORY_MIN_MESSAGES_PER_CONVERSATION,
    ),
    rawMessageRetentionMs: rawMessageRetentionDays
      ? rawMessageRetentionDays * 24 * 60 * 60 * 1000
      : undefined,
    maintenanceIntervalMs: maintenanceHours
      ? maintenanceHours * 60 * 60 * 1000
      : undefined,
    summaryTriggerMessages: parsePositiveInteger(
      process.env.QQ_MEMORY_SUMMARY_TRIGGER_MESSAGES,
    ),
    summaryKeepMessages: parsePositiveInteger(process.env.QQ_MEMORY_SUMMARY_KEEP_MESSAGES),
    privateSummaryTriggerMessages: parsePositiveInteger(
      process.env.QQ_PRIVATE_SUMMARY_TRIGGER_MESSAGES,
    ),
    privateSummaryKeepMessages: parsePositiveInteger(
      process.env.QQ_PRIVATE_SUMMARY_KEEP_MESSAGES,
    ),
    maxSummaryCharacters: parsePositiveInteger(
      process.env.QQ_MEMORY_SUMMARY_MAX_CHARACTERS,
    ),
    memberSummaryTriggerMessages: parsePositiveInteger(
      process.env.QQ_MEMBER_MEMORY_SUMMARY_TRIGGER_MESSAGES,
    ),
    memberSummaryKeepMessages: parsePositiveInteger(
      process.env.QQ_MEMBER_MEMORY_SUMMARY_KEEP_MESSAGES,
    ),
    maxMemberMemoryCharacters: parsePositiveInteger(
      process.env.QQ_MEMBER_MEMORY_MAX_CHARACTERS,
    ),
    maxMemberObservations: parsePositiveInteger(
      process.env.QQ_MEMBER_MEMORY_MAX_OBSERVATIONS,
    ),
    ttlMs: parsePositiveNumber(process.env.CONVERSATION_MEMORY_HOURS)
      ? parsePositiveNumber(process.env.CONVERSATION_MEMORY_HOURS) * 60 * 60 * 1000
      : undefined,
    databaseFilePath: path.resolve(projectRoot, memoryDatabaseFile),
    legacyFilePath: path.resolve(projectRoot, conversationFile),
    onPersistError: (error) => {
      console.warn(error.message);
    },
  });

  const personaStore = new QqPersonaStore({
    databaseFilePath: path.resolve(
      projectRoot,
      process.env.QQ_PERSONA_DATABASE_FILE?.trim() || 'data/qq-persona.sqlite',
    ),
    maxRules: parsePositiveInteger(process.env.QQ_PERSONA_MAX_RULES) ?? 20,
    maxPhrases: parsePositiveInteger(process.env.QQ_PERSONA_MAX_PHRASES) ?? 12,
    maxAvoidPatterns: parsePositiveInteger(process.env.QQ_PERSONA_MAX_AVOID_PATTERNS) ?? 12,
    maxExamples: parsePositiveInteger(process.env.QQ_PERSONA_MAX_EXAMPLES) ?? 8,
    maxContextCharacters: parsePositiveInteger(process.env.QQ_PERSONA_MAX_CONTEXT_CHARACTERS) ?? 1_200,
  });
  await personaStore.load();

  const jevConfig = resolveJevConfig();

  const usageTracker = new QqUsageTracker({
    costControl: { monthlyTargetCny: parsePositiveNumber(process.env.QQ_MONTHLY_COST_TARGET_CNY) ?? 0 },
    databaseFilePath: path.resolve(
      projectRoot,
      process.env.QQ_USAGE_DATABASE_FILE?.trim() || 'data/qq-usage.sqlite',
    ),
    maxGroupLlmCallsPerHour: parseNonnegativeInteger(
      process.env.QQ_USAGE_GROUP_MAX_LLM_CALLS_PER_HOUR,
      120,
    ),
    maxLargeGroupLlmCallsPerHour: parseNonnegativeInteger(
      process.env.QQ_USAGE_LARGE_GROUP_MAX_LLM_CALLS_PER_HOUR,
      60,
    ),
    maxGroupLlmTokensPerDay: parseNonnegativeInteger(
      process.env.QQ_USAGE_GROUP_MAX_LLM_TOKENS_PER_DAY,
      2_000_000,
    ),
    maxLargeGroupLlmTokensPerDay: parseNonnegativeInteger(
      process.env.QQ_USAGE_LARGE_GROUP_MAX_LLM_TOKENS_PER_DAY,
      800_000,
    ),
    groupLlmLimits: parseIdentifierNumberMap(
      process.env.QQ_USAGE_GROUP_LLM_LIMITS,
    ),
    groupLlmTokenLimits: parseIdentifierNumberMap(
      process.env.QQ_USAGE_GROUP_LLM_DAILY_TOKEN_LIMITS,
    ),
    cachedTokenWeightPercent: parseNonnegativeInteger(
      process.env.QQ_USAGE_CACHED_TOKEN_WEIGHT_PERCENT,
      10,
    ),
    passiveTokenBudgetPercent: parseNonnegativeInteger(
      process.env.QQ_USAGE_PASSIVE_TOKEN_BUDGET_PERCENT,
      70,
    ),
    peakPassiveTokenBudgetPercent: parseNonnegativeInteger(
      process.env.QQ_USAGE_PEAK_PASSIVE_TOKEN_BUDGET_PERCENT,
      40,
    ),
    largeGroupSecondaryReviewPercent: parseNonnegativeInteger(
      process.env.QQ_USAGE_LARGE_GROUP_SECONDARY_REVIEW_PERCENT,
      20,
    ),
    adaptiveLimitsEnabled: parseBoolean(
      process.env.QQ_USAGE_ADAPTIVE_LIMITS_ENABLED,
      true,
    ),
    activityLookbackDays: parsePositiveInteger(
      process.env.QQ_USAGE_ACTIVITY_LOOKBACK_DAYS,
    ) ?? 7,
    activityMessageThresholds: parseNonnegativeIntegerList(
      process.env.QQ_USAGE_ACTIVITY_MESSAGE_THRESHOLDS,
    ),
    activityUserThresholds: parseNonnegativeIntegerList(
      process.env.QQ_USAGE_ACTIVITY_USER_THRESHOLDS,
    ),
    activityLimitPercentages: parseNonnegativeIntegerList(
      process.env.QQ_USAGE_ACTIVITY_LIMIT_PERCENTAGES,
    ),
    maxGroupSearchCallsPerDay: parseNonnegativeInteger(
      process.env.QQ_USAGE_GROUP_MAX_SEARCH_CALLS_PER_DAY,
      200,
    ),
    maxLargeGroupSearchCallsPerDay: parseNonnegativeInteger(
      process.env.QQ_USAGE_LARGE_GROUP_MAX_SEARCH_CALLS_PER_DAY,
      100,
    ),
    maxImageSearchCallsPerWindow: parseNonnegativeInteger(
      process.env.QQ_USAGE_IMAGE_SEARCH_CALLS_PER_MINUTE,
      4,
    ),
    groupSearchLimits: parseIdentifierNumberMap(
      process.env.QQ_USAGE_GROUP_SEARCH_DAILY_LIMITS,
    ),
    searchUsdToCny: parsePositiveNumber(process.env.QQ_USAGE_USD_TO_CNY) ?? 7.2,
    exaKeyLabels: String(process.env.WEB_SEARCH_EXA_KEY_LABELS ?? '')
      .split(',').map((label) => label.trim()),
    exaKeyMonthlyUsd: String(process.env.WEB_SEARCH_EXA_KEY_MONTHLY_USD ?? '')
      .split(',').map((value) => value.trim()).map((value) => (value ? Number(value) : NaN)),
    exaKeyBonusUsd: String(process.env.WEB_SEARCH_EXA_KEY_BONUS_USD ?? '')
      .split(',').map((value) => value.trim()).map((value) => (value ? Number(value) : NaN)),
    exaKeyBonusSince: process.env.WEB_SEARCH_EXA_KEY_BONUS_SINCE?.trim() ?? '',
    jevPricing: {
      model: jevConfig.model,
      region: process.env.LONGTU_QQ_JEV_PRICING_REGION?.trim() || '华北2（北京）',
      thresholdTokens: parsePositiveInteger(
        process.env.LONGTU_QQ_JEV_LONG_CONTEXT_THRESHOLD_TOKENS,
      ),
      short: {
        input: parsePositiveNumber(
          process.env.LONGTU_QQ_JEV_INPUT_PRICE_CNY_PER_MILLION,
        ),
        cachedInput: parsePositiveNumber(
          process.env.LONGTU_QQ_JEV_CACHED_INPUT_PRICE_CNY_PER_MILLION,
        ),
        output: parsePositiveNumber(
          process.env.LONGTU_QQ_JEV_OUTPUT_PRICE_CNY_PER_MILLION,
        ),
      },
      long: {
        input: parsePositiveNumber(
          process.env.LONGTU_QQ_JEV_LONG_INPUT_PRICE_CNY_PER_MILLION,
        ),
        cachedInput: parsePositiveNumber(
          process.env.LONGTU_QQ_JEV_LONG_CACHED_INPUT_PRICE_CNY_PER_MILLION,
        ),
        output: parsePositiveNumber(
          process.env.LONGTU_QQ_JEV_LONG_OUTPUT_PRICE_CNY_PER_MILLION,
        ),
      },
    },
  });
  const mediaUsageTracker = new MediaUsageTracker({
    databaseFilePath: path.resolve(
      projectRoot,
      process.env.QQ_MEDIA_USAGE_DATABASE_FILE?.trim() || 'data/qq-media-usage.sqlite',
    ),
  });

  const webSearchEnabled = !/^(?:0|false|off)$/i.test(
    (process.env.WEB_SEARCH_ENABLED ?? process.env.LONGTU_WEB_SEARCH_ENABLED)?.trim() || 'true',
  );
  const webSearch = new LongtuWebSearch({
    enabled: webSearchEnabled,
    provider: process.env.WEB_SEARCH_PROVIDER,
    endpoint: process.env.WEB_SEARCH_ENDPOINT ?? process.env.LONGTU_WEB_SEARCH_ENDPOINT,
    exaApiKey: process.env.WEB_SEARCH_EXA_API_KEY ?? process.env.EXA_API_KEY,
    exaApiKeys: process.env.WEB_SEARCH_EXA_API_KEYS?.trim() || process.env.EXA_API_KEYS,
    exaEndpoint: process.env.WEB_SEARCH_EXA_ENDPOINT,
    exaSearchType: process.env.WEB_SEARCH_EXA_TYPE,
    xhsSearchEnabled: parseBoolean(process.env.XHS_SEARCH_ENABLED, true),
    xhsSearchUrl: process.env.XHS_SEARCH_URL?.trim()
      || (process.env.XHS_PROVIDER_URL?.trim()
        ? new URL('/xhs/search', process.env.XHS_PROVIDER_URL.trim()).href : ''),
    xhsSearchTimeoutMs: parsePositiveInteger(process.env.XHS_SEARCH_TIMEOUT_MS),
    timeoutMs: parsePositiveInteger(
      process.env.WEB_SEARCH_TIMEOUT_MS ?? process.env.LONGTU_WEB_SEARCH_TIMEOUT_MS,
    ),
    cacheTtlMs: parsePositiveInteger(
      process.env.WEB_SEARCH_CACHE_TTL_MS ?? process.env.LONGTU_WEB_SEARCH_CACHE_TTL_MS,
    ),
    currentCacheTtlMs: parsePositiveInteger(
      process.env.WEB_SEARCH_CURRENT_CACHE_TTL_MS,
    ) ?? 5 * 60 * 1000,
    generalCacheTtlMs: parsePositiveInteger(
      process.env.WEB_SEARCH_GENERAL_CACHE_TTL_MS,
    ) ?? 6 * 60 * 60 * 1000,
    memeCacheTtlMs: parsePositiveInteger(
      process.env.WEB_SEARCH_MEME_CACHE_TTL_MS,
    ) ?? 12 * 60 * 60 * 1000,
    longtuCacheTtlMs: parsePositiveInteger(
      process.env.WEB_SEARCH_LONGTU_CACHE_TTL_MS,
    ) ?? 24 * 60 * 60 * 1000,
    maxResults: parsePositiveInteger(process.env.WEB_SEARCH_MAX_RESULTS),
    exaMaxContentCharacters: parsePositiveInteger(
      process.env.WEB_SEARCH_EXA_MAX_CONTENT_CHARACTERS,
    ),
  });
  const cultureCache = new CultureCache({
    databaseFilePath: path.resolve(
      projectRoot,
      process.env.QQ_CULTURE_CACHE_DATABASE_FILE?.trim() || 'data/qq-culture.sqlite',
    ),
    ttlMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_LONGTU_RETRIEVAL_CACHE_TTL_DAYS
        ?? process.env.QQ_CULTURE_CACHE_TTL_DAYS,
    ) ?? 30)
      * 24 * 60 * 60 * 1000,
    maxEntries: parsePositiveInteger(process.env.QQ_CULTURE_CACHE_MAX_ENTRIES) ?? 2_000,
    logger: console,
  });
  const memeKnowledge = new MemeKnowledgeStore({
    databaseFilePath: path.resolve(
      projectRoot,
      process.env.QQ_MEME_KNOWLEDGE_DATABASE_FILE?.trim() || 'data/qq-meme-knowledge.sqlite',
    ),
    ttlMs: (parsePositiveNumber(process.env.QQ_MEME_KNOWLEDGE_TTL_DAYS) ?? 30)
      * 24 * 60 * 60 * 1000,
  });
  // Video-learning records are durable and intentionally separate from the
  // expiring culture cache/meme knowledge lookup.
  const videoLearningStore = new VideoLearningStore({
    databaseFilePath: path.resolve(
      projectRoot,
      process.env.QQ_VIDEO_LEARNING_DATABASE_FILE?.trim() || 'data/qq-video-learning.sqlite',
    ),
  });
  const memeCorpusEnabled = parseBoolean(process.env.QQ_MEME_CORPUS_ENABLED, true);
  const tiebaStyleStore = parseBoolean(process.env.QQ_TIEBA_STYLE_ENABLED, true)
    ? new TiebaStyleStore({ databaseFilePath:path.resolve(projectRoot,
      process.env.QQ_TIEBA_STYLE_DATABASE_FILE?.trim() || 'data/qq-tieba-style.sqlite') }) : null;
  const memeCorpus = memeCorpusEnabled
    ? new MemeCorpusStore({
      databaseFilePath: path.resolve(
        projectRoot,
        process.env.QQ_MEME_CORPUS_DATABASE_FILE?.trim() || 'data/qq-meme-corpus.sqlite',
      ),
      includeSensitive: false,
    })
    : null;

  const promptPath = path.resolve(
    projectRoot,
    process.env.LLM_SYSTEM_PROMPT_FILE?.trim() || 'config/system-prompt.md',
  );
  const knowledgePath = path.resolve(
    projectRoot,
    process.env.LLM_LONGTU_KNOWLEDGE_FILE?.trim() || 'config/longtu-knowledge.md',
  );
  const aliasesPath = path.resolve(
    projectRoot,
    process.env.QQ_MEMBER_ALIASES_FILE?.trim() || 'data/qq-member-aliases.json',
  );
  const longtuTagRelationsPath = path.resolve(
    projectRoot,
    process.env.LONGTU_TAG_RELATIONS_FILE?.trim() || 'config/longtu-tag-relations.json',
  );
  const longtuTagRelationsOverridesPath = path.resolve(
    projectRoot,
    process.env.LONGTU_TAG_RELATIONS_OVERRIDES_FILE?.trim()
      || 'data/longtu-tag-relations.custom.json',
  );
  const [systemPrompt, knowledgeContext, memberAliases, configuredLongtuTagRelations,
    customLongtuTagRelations] = await Promise.all([
    readOptionalConfig(promptPath, '角色设定'),
    readOptionalConfig(knowledgePath, '龙图知识'),
    readMemberAliases(aliasesPath),
    readLongtuTagRelations(longtuTagRelationsPath),
    readOptionalLongtuTagRelations(longtuTagRelationsOverridesPath),
  ]);
  // An administrator-managed file is a complete snapshot. This makes
  // /rel-del durable too: deleted built-in groups are not reintroduced on
  // every restart by merging the read-only defaults back in.
  const longtuTagRelations = customLongtuTagRelations ?? configuredLongtuTagRelations;

  const chatClient = createSwitchableChatClient({ env: process.env, tracker: usageTracker, systemPrompt });
  // A cheap, text-only tactical planner runs before each real generation
  // turn. It restores attack/search/meme routing without re-enabling Jev.
  const replyTurnPlanner = parseBoolean(
    process.env.QQ_REPLY_PLANNER_ENABLED,
    true,
  ) ? new ReplyTurnPlanner({
    chatClient,
    timeoutMs: parsePositiveInteger(process.env.QQ_REPLY_PLANNER_TIMEOUT_MS) ?? 8_000,
    maxTokens: parsePositiveInteger(process.env.QQ_REPLY_PLANNER_MAX_TOKENS) ?? 600,
    logger: console,
  }) : null;
  const groupTopicGroups = parseIdentifierSet(
    process.env.QQ_TOPIC_MEMORY_GROUPS,
  );
  const groupStyleGroups = parseIdentifierSet(
    process.env.QQ_GROUP_STYLE_GROUPS,
  );
  const groupMemory = new QqGroupMemory({
    costControl: usageTracker.costControl,
    databaseFilePath: path.resolve(
      projectRoot,
      process.env.QQ_GROUP_MEMORY_DATABASE_FILE?.trim() || 'data/qq-group-memory.sqlite',
    ),
    enabledGroups: parseBoolean(process.env.QQ_TOPIC_MEMORY_ENABLED, false)
      ? groupTopicGroups
      : [],
    styleGroups: parseBoolean(process.env.QQ_GROUP_STYLE_ENABLED, false)
      ? (groupStyleGroups.size ? groupStyleGroups : groupTopicGroups)
      : [],
    // 默认只在 239375116 群把 3791754277 当作语感参考 Bot；配置显式覆盖后
    // 完全按运维给出的映射执行。
    referenceBotsByGroup: parseGroupUserMap(
      process.env.QQ_GROUP_REFERENCE_BOTS?.trim() || '239375116:3791754277',
    ),
    chatClient,
    contextMessages: parsePositiveInteger(
      process.env.QQ_TOPIC_CONTEXT_MESSAGES,
    ) ?? 50,
    contextCharacters: parsePositiveInteger(
      process.env.QQ_TOPIC_CONTEXT_CHARACTERS,
    ) ?? 20_000,
    directContextMessages: parsePositiveInteger(
      process.env.QQ_TOPIC_DIRECT_CONTEXT_MESSAGES,
    ) ?? 12,
    directContextCharacters: parsePositiveInteger(
      process.env.QQ_TOPIC_DIRECT_CONTEXT_CHARACTERS,
    ) ?? 6_000,
    styleRefreshHours: parsePositiveNumber(
      process.env.QQ_GROUP_STYLE_REFRESH_HOURS,
    ) ?? 6,
    logger: console,
  });
  const jevEnabled = parseBoolean(process.env.LONGTU_QQ_JEV_ENABLED, false);
  // Jev used to inject semantic points and culture routing into the final
  // reply.  It must be completely absent from the production graph when
  // either switch is off: merely passing `jevOutputEnabled=false` used to
  // leave the gate and its usage callback alive, which made an old runtime
  // mode look like a live dependency and made shutdowns hard to audit.
  const jevOutputEnabled = parseBoolean(
    process.env.LONGTU_QQ_JEV_OUTPUT_ENABLED,
    false,
  );
  const jevActive = jevEnabled && jevOutputEnabled;
  const roleplayImmersion = parseBoolean(
    process.env.LLM_ROLEPLAY_IMMERSION_ENABLED,
    true,
  );
  let jevRuntime = null;
  let jevGate = null;
  let jevResponseModeMemory = null;
  if (jevActive) {
    jevRuntime = new JevRuntimeState({
      filePath: path.resolve(
        projectRoot,
        process.env.LONGTU_QQ_JEV_STATE_FILE?.trim() || 'data/qq-jev-runtime.json',
      ),
      defaultMode: process.env.LONGTU_QQ_JEV_MODE?.trim() || 'auto',
      cooldownMs: (parsePositiveNumber(process.env.LONGTU_QQ_JEV_CIRCUIT_COOLDOWN_SECONDS) ?? 3600) * 1000,
      failureThreshold: parsePositiveInteger(
        process.env.LONGTU_QQ_JEV_CIRCUIT_FAILURE_THRESHOLD,
      ) ?? 6,
      logger: console,
    });
    await jevRuntime.load();
    jevGate = new JevAtmosphereGate({
      apiKey: jevConfig.apiKey,
      baseUrl: jevConfig.baseUrl,
      model: jevConfig.model,
      protocol: process.env.LONGTU_QQ_JEV_PROTOCOL?.trim() || 'chat',
      chatMaxTokens: parsePositiveInteger(process.env.LONGTU_QQ_JEV_CHAT_MAX_TOKENS) ?? 1_800,
      timeoutMs: parsePositiveInteger(
        process.env.LONGTU_QQ_JEV_SEMANTIC_TIMEOUT_MS
          ?? process.env.LONGTU_QQ_JEV_TIMEOUT_MS,
      ) ?? 30_000,
      allowThreshold: parseProbability(process.env.LONGTU_QQ_JEV_ALLOW_THRESHOLD, 0.72),
      skipThreshold: parseProbability(process.env.LONGTU_QQ_JEV_SKIP_THRESHOLD, 0.28),
      runtime: jevRuntime,
      logger: console,
      onUsage: (event) => usageTracker.recordJevUsage(event),
    });
    jevResponseModeMemory = new JevResponseModeMemory({
      ttlTurns: parsePositiveInteger(process.env.LONGTU_QQ_JEV_MODE_TTL_TURNS) ?? 2,
      ttlMs: (parsePositiveNumber(process.env.LONGTU_QQ_JEV_MODE_TTL_SECONDS) ?? 900) * 1000,
      logger: console,
    });
  }
  console.log(
    `QQ Jev 决策模型：${jevConfig.model}（输出路由：${jevActive ? '开启' : '关闭'}）`,
  );
  const activeReplyDecider = new ActiveReplyDecider({
    chatClient,
    jevGate,
    jevOutputEnabled,
    jevResponseModeMemory,
    jevSemanticEnabled: parseBoolean(
      process.env.LONGTU_QQ_JEV_SEMANTIC_ENABLED,
      true,
    ),
    jevRawImageMode: process.env.LONGTU_QQ_JEV_RAW_IMAGE_MODE?.trim() || 'high_value',
    jevRawImageMaxImages: parsePositiveInteger(
      process.env.LONGTU_QQ_JEV_RAW_IMAGE_MAX_IMAGES,
    ) ?? 1,
    jevRawImageMaxBytes: parsePositiveInteger(
      process.env.LONGTU_QQ_JEV_RAW_IMAGE_MAX_BYTES,
    ) ?? (8 * 1024 * 1024),
    enabled: parseBoolean(process.env.LONGTU_QQ_ACTIVE_REPLY_ENABLED, true),
    candidateProbability: parseProbability(
      process.env.LONGTU_QQ_ACTIVE_REPLY_PROBABILITY,
      0.3,
    ),
    questionProbability: parseProbability(
      process.env.LONGTU_QQ_ACTIVE_REPLY_QUESTION_PROBABILITY,
      0.6,
    ),
    cooldownMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_ACTIVE_REPLY_COOLDOWN_SECONDS,
    ) ?? 120) * 1000,
    maxRepliesPerHour: parsePositiveInteger(
      process.env.LONGTU_QQ_ACTIVE_REPLY_MAX_PER_HOUR,
    ) ?? 6,
    contextMessages: parsePositiveInteger(
      process.env.LONGTU_QQ_ACTIVE_REPLY_CONTEXT_MESSAGES,
    ) ?? 12,
    timeoutMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_ACTIVE_REPLY_DECISION_TIMEOUT_SECONDS,
    ) ?? 15) * 1000,
    allowedGroups: parseIdentifierSet(
      process.env.LONGTU_QQ_ACTIVE_REPLY_GROUPS,
    ),
    botNames: parseIdentifierSet(
      process.env.LONGTU_QQ_ACTIVE_REPLY_NAMES || '龙玉涛',
    ),
    busyWindowMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_ACTIVE_REPLY_BUSY_WINDOW_SECONDS,
    ) ?? 20) * 1000,
    busyMessageCount: parsePositiveInteger(
      process.env.LONGTU_QQ_ACTIVE_REPLY_BUSY_MESSAGE_COUNT,
    ) ?? 4,
    busySenderCount: parsePositiveInteger(
      process.env.LONGTU_QQ_ACTIVE_REPLY_BUSY_SENDER_COUNT,
    ) ?? 2,
    disengageAfterMessages: parsePositiveInteger(
      process.env.LONGTU_QQ_ACTIVE_REPLY_DISENGAGE_AFTER_MESSAGES,
    ) ?? 3,
    disengageMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_ACTIVE_REPLY_DISENGAGE_SECONDS,
    ) ?? 600) * 1000,
    engagementWindowMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_ENGAGEMENT_WINDOW_SECONDS,
    ) ?? 100) * 1000,
    engagementReplyCooldownMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_ENGAGEMENT_REPLY_COOLDOWN_SECONDS,
    ) ?? 18) * 1000,
    engagementMentionCooldownMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_ENGAGEMENT_MENTION_COOLDOWN_SECONDS,
    ) ?? 5) * 1000,
    engagementReplyProbability: parseProbability(
      process.env.LONGTU_QQ_ENGAGEMENT_REPLY_PROBABILITY,
      0.6,
    ),
    engagementMaxReplies: parsePositiveInteger(
      process.env.LONGTU_QQ_ENGAGEMENT_MAX_REPLIES,
    ) ?? 3,
    semanticValueGateEnabled: parseBoolean(
      process.env.LONGTU_QQ_ACTIVE_REPLY_SEMANTIC_GATE_ENABLED,
      true,
    ),
    logger: console,
  });
  const repeatDetector = new RepeatDetector({
    enabled: parseBoolean(process.env.LONGTU_QQ_REPEAT_ENABLED, true),
    maxTextCharacters: parsePositiveInteger(
      process.env.LONGTU_QQ_REPEAT_MAX_TEXT_CHARACTERS,
    ) ?? 500,
    maxGroups: parsePositiveInteger(
      process.env.LONGTU_QQ_REPEAT_MAX_GROUPS,
    ) ?? 1_000,
    logger: console,
  });
  const peerBotContinuationDecider = new PeerBotContinuationDecider({
    chatClient,
    enabled: parseBoolean(
      process.env.LONGTU_QQ_PEER_BOT_CONTEXT_GATE_ENABLED,
      true,
    ),
    contextMessages: parsePositiveInteger(
      process.env.LONGTU_QQ_PEER_BOT_CONTEXT_MESSAGES,
    ) ?? 12,
    timeoutMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_PEER_BOT_DECISION_TIMEOUT_SECONDS,
    ) ?? 10) * 1000,
    logger: console,
  });
  const adminUsers = parseAdminUsers(process.env.LONGTU_QQ_ADMIN_USERS);
  const configuredUsageReportUsers = parseAdminUsers(
    process.env.LONGTU_QQ_USAGE_REPORT_USERS,
  );
  const usageReportUsers = configuredUsageReportUsers.size > 0
    ? configuredUsageReportUsers
    : new Set(adminUsers);
  const xhsProvider = createXhsProvider({
    command: process.env.XHS_PYTHON_COMMAND,
    providerUrl: process.env.XHS_PROVIDER_URL,
    apiUrl: process.env.XHS_DETAIL_API_URL,
    headersJson: process.env.XHS_HEADERS_JSON,
    userAgent: process.env.XHS_USER_AGENT,
    cookie: process.env.XHS_COOKIE,
    timeoutMs: (parsePositiveNumber(process.env.XHS_PROVIDER_TIMEOUT_SECONDS)
      ?? (process.env.XHS_PROVIDER_URL?.trim() ? 85 : 6)) * 1000,
  });
  const douyinProvider = createDouyinProvider({ providerUrl: process.env.DOUYIN_PROVIDER_URL });
  const bilibiliSessionProvider = createBilibiliSessionProvider({
    providerUrl: process.env.BILIBILI_PROVIDER_URL || process.env.DOUYIN_PROVIDER_URL,
    timeoutMs: (parsePositiveNumber(process.env.QQ_BILIBILI_SESSION_TIMEOUT_MS) ?? 8000),
  });
  const mediaProvider = async ({ url, platform }) => {
    if (platform === 'xiaohongshu') return xhsProvider?.({ url, platform });
    if (platform === 'douyin') return douyinProvider?.({ url, platform });
    return null;
  };
  const mediaResolver = new MediaResolver({
    enabled: parseBoolean(process.env.QQ_MEDIA_EXTRACT_ENABLED, false),
    command: process.env.QQ_MEDIA_YTDLP_COMMAND?.trim() || 'yt-dlp',
    ffmpegCommand: process.env.QQ_MEDIA_FFMPEG_COMMAND?.trim() || 'ffmpeg',
    cookiesFile: process.env.QQ_MEDIA_YTDLP_COOKIES_FILE?.trim() || '',
    cookie: process.env.QQ_MEDIA_YTDLP_COOKIE?.trim() || '',
    bilibiliCookie: process.env.QQ_BILIBILI_COOKIE?.trim() || '',
    bilibiliCookieProvider: bilibiliSessionProvider,
    aiSummaryTimeoutMs: (parsePositiveNumber(
      process.env.QQ_BILIBILI_AI_SUMMARY_TIMEOUT_SECONDS,
    ) ?? 1.5) * 1000,
    timeoutMs: (parsePositiveNumber(
      process.env.QQ_MEDIA_DOWNLOAD_TIMEOUT_SECONDS
        ?? process.env.QQ_MEDIA_RESOLVE_TIMEOUT_SECONDS,
    ) ?? 120) * 1000,
    cacheTtlMs: (parsePositiveNumber(process.env.QQ_MEDIA_RESOLVE_CACHE_TTL_SECONDS) ?? 10 * 60) * 1000,
    cacheDirectory: process.env.QQ_MEDIA_CACHE_DIRECTORY?.trim() || '/tmp/longtu-media-cache',
    maxCacheBytes: (parsePositiveNumber(process.env.QQ_MEDIA_CACHE_MAX_MIB) ?? 512) * 1024 * 1024,
    publicBaseUrl: process.env.QQ_MEDIA_PUBLIC_BASE_URL?.trim() || 'http://qq-bot:8787',
    officialPublicBaseUrl: process.env.QQ_OFFICIAL_MEDIA_PUBLIC_BASE_URL?.trim() || '',
    maxConcurrent: parsePositiveInteger(process.env.QQ_MEDIA_MAX_CONCURRENT) ?? 2,
    startDelayMinMs: parseNonnegativeInteger(process.env.QQ_MEDIA_START_DELAY_MIN_SECONDS, 1) * 1000,
    startDelayMaxMs: parseNonnegativeInteger(process.env.QQ_MEDIA_START_DELAY_MAX_SECONDS, 10) * 1000,
    providerResolver: mediaProvider,
    logger: console,
  });
  const service = new QqBotService({
    rocoKnowledge: new RocoKnowledge({ databaseFilePath: path.resolve(projectRoot,
      process.env.QQ_ROCO_KNOWLEDGE_FILE?.trim() || 'data/roco-world.sqlite') }),
    chatClient,
    replyTurnPlanner,
    // 使用公开文案库只提取结构样本，默认指向一个可审计的 GitHub 原始文件；
    // 设置为空即可关闭外网检索，不影响模型和本地兜底。
    crazyThursdayStyleSourceUrl: process.env.QQ_CRAZY_THURSDAY_STYLE_URL?.trim()
      || 'https://cdn.jsdmirror.com/gh/vikiboss/v50@main/static/v50.json',
    conversationStore,
    crazyThursdayEntriesFilePath: crazyThursdayEntriesPath,
    crazyThursdayMergeLocalEntries: true,
    memeStore,
    webSearch: usageTracker.wrapWebSearch(webSearch),
    webSearchEnabled,
    cultureCache,
    memeKnowledge,
    videoLearningStore,
    memeCorpus,
    tiebaStyleStore,
    groupMemory,
    longtuRetrievalEnabled: parseBoolean(
      process.env.LONGTU_QQ_LONGTU_RETRIEVAL_ENABLED,
      true,
    ),
    longtuTiebaSearchEnabled: parseBoolean(
      process.env.LONGTU_QQ_LONGTU_TIEBA_SEARCH_ENABLED,
      true,
    ),
    longtuRetrievalMaxQueries: parsePositiveInteger(
      process.env.LONGTU_QQ_LONGTU_RETRIEVAL_MAX_QUERIES,
    ) ?? 2,
    knowledgeContext,
    memberAliases,
    longtuLibrary,
    longtuTagRelations,
    persistLongtuTagRelations: async (groups) => {
      await mkdir(path.dirname(longtuTagRelationsOverridesPath), { recursive: true });
      await writeFile(
        `${longtuTagRelationsOverridesPath}.tmp`,
        `${JSON.stringify({ version: 1, override: true, groups }, null, 2)}\n`,
        'utf8',
      );
      await rename(`${longtuTagRelationsOverridesPath}.tmp`, longtuTagRelationsOverridesPath);
    },
    adminUsers,
    personaManager: new QqPersonaManager({
      store: personaStore,
      enabled: parseBoolean(process.env.QQ_PERSONA_MEMORY_ENABLED, true),
      adminUsers,
      globalUsers: parseIdentifierSet(process.env.QQ_PERSONA_GLOBAL_USERS),
      defaultScope: process.env.QQ_PERSONA_DEFAULT_SCOPE,
      pendingTtlMs: (parsePositiveNumber(process.env.QQ_PERSONA_TRAINING_SESSION_MINUTES) ?? 30) * 60 * 1000,
    }),
    protectedRoles: parseProtectedRoles(process.env.LONGTU_QQ_PROTECTED_ROLES),
    botNames: parseIdentifierSet(
      process.env.LONGTU_QQ_ACTIVE_REPLY_NAMES || '龙玉涛',
    ),
    // 本地 OCR 默认开启：镜像内已带 tesseract，缺失时会自动退回纯视觉识别。
    imageOcrEnabled: process.env.QQ_IMAGE_OCR_ENABLED?.trim() !== 'false',
    imageOcrCommand: process.env.QQ_IMAGE_OCR_COMMAND?.trim() || 'tesseract',
    imageOcrLanguages: process.env.QQ_IMAGE_OCR_LANGUAGES?.trim() || 'chi_sim+eng',
    imageOcrTimeoutMs: parseNonnegativeInteger(
      process.env.QQ_IMAGE_OCR_TIMEOUT_MS,
      20_000,
    ),
    passiveImageEnabled: process.env.QQ_PASSIVE_IMAGE_ENABLED?.trim() !== 'false',
    passiveImageVisualEnabled: process.env.QQ_PASSIVE_IMAGE_VISUAL_ENABLED?.trim() !== 'false',
    passiveImageCooldownMs: parseNonnegativeInteger(process.env.QQ_PASSIVE_IMAGE_COOLDOWN_SECONDS, 60) * 1000,
    activeReplyDecider,
    jevGate,
    jevOutputEnabled,
    roleplayImmersion,
    jevResponseModeMemory,
    jevResponseRoutingEnabled: parseBoolean(
      process.env.LONGTU_QQ_JEV_RESPONSE_ROUTING_ENABLED,
      true,
    ),
    jevCultureDefault: parseBoolean(
      process.env.LONGTU_QQ_JEV_CULTURE_DEFAULT,
      true,
    ),
    jevCultureMinScore: parseProbability(
      process.env.LONGTU_QQ_JEV_CULTURE_MIN_SCORE,
      0.45,
    ),
    repeatDetector,
    peerBotContinuationDecider,
    peerBotUsers: parseIdentifierSet(process.env.LONGTU_QQ_PEER_BOT_USERS),
    peerBotMaxConsecutiveReplies: parsePositiveInteger(
      process.env.LONGTU_QQ_PEER_BOT_MAX_CONSECUTIVE_REPLIES,
    ) ?? 2,
    peerBotLoopWindowMs: (parsePositiveNumber(
      process.env.LONGTU_QQ_PEER_BOT_LOOP_WINDOW_SECONDS,
    ) ?? 300) * 1000,
    usageTracker,
    mediaUsageTracker,
    mediaResolver,
    mediaExcludedGroups: parseIdentifierSet(
      process.env.QQ_MEDIA_EXCLUDED_GROUPS,
    ),
    mediaGroupAllowedProviders: parseGroupProviderMap(
      process.env.QQ_MEDIA_GROUP_ALLOWED_PROVIDERS,
    ),
    passiveSearchDisabledGroups: parseIdentifierSet(
      process.env.QQ_USAGE_PASSIVE_SEARCH_DISABLED_GROUPS,
    ),
    largeGroupIds: parseIdentifierSet(process.env.QQ_USAGE_LARGE_GROUPS),
    largeGroupExcludedIds: parseIdentifierSet(
      process.env.QQ_USAGE_LARGE_GROUP_EXCLUDES,
    ),
    largeGroupMemberLimitThreshold: parseNonnegativeInteger(
      process.env.QQ_USAGE_LARGE_GROUP_MEMBER_LIMIT_THRESHOLD
        ?? process.env.QQ_USAGE_LARGE_GROUP_MEMBER_THRESHOLD,
      120,
    ),
    groupPassiveDecisionCooldownMs: (parsePositiveNumber(
      process.env.QQ_USAGE_GROUP_PASSIVE_DECISION_COOLDOWN_SECONDS
        ?? process.env.QQ_USAGE_LARGE_GROUP_PASSIVE_DECISION_COOLDOWN_SECONDS,
    ) ?? 180) * 1000,
    discussionDecisionCooldownMs: (parseNonnegativeInteger(
      process.env.QQ_USAGE_DISCUSSION_DECISION_COOLDOWN_SECONDS, 15,
    )) * 1000,
    peakDiscussionDecisionCooldownMs: (parseNonnegativeInteger(
      process.env.QQ_USAGE_PEAK_DISCUSSION_DECISION_COOLDOWN_SECONDS, 30,
    )) * 1000,
    peakGroupPassiveDecisionMultiplier: parsePositiveNumber(
      process.env.QQ_USAGE_PEAK_GROUP_PASSIVE_DECISION_MULTIPLIER,
    ) ?? 2,
    peakLargeGroupPassiveDecisionMultiplier: parsePositiveNumber(
      process.env.QQ_USAGE_PEAK_LARGE_GROUP_PASSIVE_DECISION_MULTIPLIER,
    ) ?? 3,
    largeGroupHistoryMessages: parsePositiveInteger(
      process.env.QQ_USAGE_LARGE_GROUP_HISTORY_MESSAGES,
    ) ?? 12,
    largeGroupHistoryCharacters: parsePositiveInteger(
      process.env.QQ_USAGE_LARGE_GROUP_HISTORY_CHARACTERS,
    ) ?? 5_000,
    groupHistoryMessages: parsePositiveInteger(
      process.env.QQ_USAGE_GROUP_HISTORY_MESSAGES,
    ) ?? 40,
    groupHistoryCharacters: parsePositiveInteger(
      process.env.QQ_USAGE_GROUP_HISTORY_CHARACTERS,
    ) ?? 12_000,
    peakGroupHistoryMessages: parsePositiveInteger(
      process.env.QQ_USAGE_PEAK_GROUP_HISTORY_MESSAGES,
    ) ?? 8,
    peakGroupHistoryCharacters: parsePositiveInteger(
      process.env.QQ_USAGE_PEAK_GROUP_HISTORY_CHARACTERS,
    ) ?? 3_000,
    observationHistoryMessages: parsePositiveInteger(
      process.env.QQ_USAGE_OBSERVATION_HISTORY_MESSAGES,
    ) ?? 8,
    observationHistoryCharacters: parsePositiveInteger(
      process.env.QQ_USAGE_OBSERVATION_HISTORY_CHARACTERS,
    ) ?? 3_500,
    peakObservationHistoryMessages: parsePositiveInteger(
      process.env.QQ_USAGE_PEAK_OBSERVATION_HISTORY_MESSAGES,
    ) ?? 5,
    peakObservationHistoryCharacters: parsePositiveInteger(
      process.env.QQ_USAGE_PEAK_OBSERVATION_HISTORY_CHARACTERS,
    ) ?? 2_200,
    largeGroupObservationHistoryMessages: parsePositiveInteger(
      process.env.QQ_USAGE_LARGE_GROUP_OBSERVATION_HISTORY_MESSAGES,
    ) ?? 6,
    largeGroupObservationHistoryCharacters: parsePositiveInteger(
      process.env.QQ_USAGE_LARGE_GROUP_OBSERVATION_HISTORY_CHARACTERS,
    ) ?? 2_500,
    peakLargeGroupObservationHistoryMessages: parsePositiveInteger(
      process.env.QQ_USAGE_PEAK_LARGE_GROUP_OBSERVATION_HISTORY_MESSAGES,
    ) ?? 4,
    peakLargeGroupObservationHistoryCharacters: parsePositiveInteger(
      process.env.QQ_USAGE_PEAK_LARGE_GROUP_OBSERVATION_HISTORY_CHARACTERS,
    ) ?? 1_400,
    peakLargeGroupHistoryMessages: parsePositiveInteger(
      process.env.QQ_USAGE_PEAK_LARGE_GROUP_HISTORY_MESSAGES,
    ) ?? 6,
    peakLargeGroupHistoryCharacters: parsePositiveInteger(
      process.env.QQ_USAGE_PEAK_LARGE_GROUP_HISTORY_CHARACTERS,
    ) ?? 2_500,
    groupBackgroundSummariesEnabled: parseBoolean(
      process.env.QQ_USAGE_GROUP_BACKGROUND_SUMMARIES_ENABLED
        ?? process.env.QQ_USAGE_LARGE_GROUP_BACKGROUND_SUMMARIES_ENABLED,
      false,
    ),
  });
  const videoLearning = parseBoolean(process.env.QQ_VIDEO_LEARNING_ENABLED, true)
    ? new VideoLearningCoordinator({
      costControl: usageTracker.costControl,
      webSearch: webSearchEnabled ? usageTracker.wrapWebSearch(webSearch) : null,
      limits: {
        dailyTasks: parsePositiveInteger(process.env.QQ_VIDEO_LEARNING_DAILY_TASKS) ?? 20,
        dailyMaterialSeconds: parsePositiveInteger(process.env.QQ_VIDEO_LEARNING_DAILY_SECONDS) ?? 4800,
      },
      curriculum: {
        mid: process.env.QQ_VIDEO_CURRICULUM_MID,
        recipients: parseIdentifierSet(process.env.QQ_VIDEO_CURRICULUM_REPORT_USERS),
        dailyVideos: parsePositiveInteger(process.env.QQ_VIDEO_CURRICULUM_DAILY_VIDEOS) ?? 10,
        dailySeconds: parsePositiveInteger(process.env.QQ_VIDEO_CURRICULUM_DAILY_SECONDS) ?? 3000,
        hour: parseNonnegativeInteger(process.env.QQ_VIDEO_CURRICULUM_HOUR, 3),
      },
      store: videoLearningStore,
      chatClient,
      memeKnowledge,
      memeCorpus,
      groupMemory,
      cookieProvider: bilibiliSessionProvider,
      comments: {
        enabled: parseBoolean(process.env.QQ_VIDEO_COMMENT_ENABLED, true),
        catchupEnabled: parseBoolean(process.env.QQ_VIDEO_COMMENT_CATCHUP_ENABLED, true),
        maxVideos: parsePositiveNumber(process.env.QQ_VIDEO_COMMENT_MAX_VIDEOS) ?? 2,
        retentionMs: (parsePositiveNumber(process.env.QQ_VIDEO_COMMENT_RETENTION_DAYS) ?? 30) * 86_400_000,
        eventTtlMs: (parsePositiveNumber(process.env.QQ_VIDEO_CURRENT_EVENT_TTL_DAYS) ?? 7) * 86_400_000,
        batchSize: parsePositiveNumber(process.env.QQ_VIDEO_COMMENT_ANALYSIS_BATCH) ?? 40,
        limits: {
          timeoutMs: parsePositiveNumber(process.env.QQ_VIDEO_COMMENT_TIMEOUT_MS) ?? 10_000,
          intervalMs: parsePositiveNumber(process.env.QQ_VIDEO_COMMENT_REQUEST_INTERVAL_MS) ?? 1_000,
          onDemand: {
            maxComments: parsePositiveNumber(process.env.QQ_VIDEO_COMMENT_MAX_PER_VIDEO) ?? 60,
            hotPages: 2,
            newPages: 1,
            repliesPerRoot: parsePositiveNumber(process.env.QQ_VIDEO_COMMENT_MAX_REPLIES) ?? 3,
            replyRoots: 5,
          },
          catchup: {
            maxComments: parsePositiveNumber(process.env.QQ_VIDEO_COMMENT_CATCHUP_MAX) ?? 20,
            hotPages: 1,
            newPages: 0,
            repliesPerRoot: 0,
            replyRoots: 0,
          },
        },
      },
      browserProviderUrl: process.env.BILIBILI_PROVIDER_URL?.trim() || process.env.DOUYIN_PROVIDER_URL?.trim(),
      personaPrompt: () => service.personaManager?.priorityContextFor?.({}) ?? '',
    })
    : null;
  service.videoLearning = videoLearning;
  const tiebaStyleLearner = tiebaStyleStore ? new TiebaStyleLearner({ store:tiebaStyleStore, chatClient, costControl:usageTracker.costControl,
    providerUrl:process.env.QQ_TIEBA_PROVIDER_URL?.trim() || 'http://127.0.0.1:9001',
    intervalMs:Math.max(300_000,parsePositiveInteger(process.env.QQ_TIEBA_INTERVAL_MS) || 1200_000),
    pagesPerForum:Math.min(20,parsePositiveInteger(process.env.QQ_TIEBA_PAGES_PER_FORUM) || 6),
  }) : null;
  if (parseBoolean(process.env.LONGTU_SEMANTIC_ENABLED, true) && chatClient.isConfigured) {
    service.longtuSemanticIndex = new LongtuSemanticIndex({
      library: longtuLibrary, memeStore, chatClient,
      getRelations: () => service.longtuTagRelations,
      addFamily: (name, terms) => service.runGroupExclusive('longtu-relations', async () => {
        const groups = service.longtuTagRelations ?? [];
        const existing = groups.find(group => group.id === name
          || group.poolTerms.some(term => terms.includes(term)));
        if (existing) return existing.id;
        if (groups.length >= 128) return '';
        const group = normalizeLongtuTagRelations([{ id: name, terms }])[0];
        if (!group) return '';
        const next = [...groups, group];
        await service.persistLongtuTagRelations(next);
        service.longtuTagRelations = next;
        return group.id;
      }),
    });
  }

  return {
    service,
    videoLearning,
    tiebaStyleStore,
    tiebaStyleLearner,
    chatClient,
    conversationStore,
    personaStore,
    groupMemory,
    memeStore,
    longtuLibrary,
    memberAliases,
    webSearch,
    cultureCache,
    memeKnowledge,
    videoLearningStore,
    memeCorpus,
    usageTracker,
    mediaUsageTracker,
    mediaResolver,
    adminUsers,
    usageReportUsers,
    webSearchEnabled,
    activeReplyEnabled: activeReplyDecider.enabled && chatClient.isConfigured,
    jevGate,
    repeatEnabled: repeatDetector.enabled,
    peerBotContextGateEnabled: peerBotContinuationDecider.enabled
      && chatClient.isConfigured,
  };
}

export async function startQqApi() {
  const { config: loadEnvironment } = await import('dotenv');
  loadEnvironment({
    path: process.env.QQ_ENV_FILE?.trim() || path.join(projectRoot, '.env.qq'),
    quiet: true,
  });
  const apiToken = process.env.QQ_API_TOKEN?.trim();
  if (!apiToken || apiToken.length < 32 || apiToken.startsWith('请替换')) {
    throw new Error('QQ_API_TOKEN 无效；请在 .env.qq 中设置至少 32 字符的随机令牌');
  }

  const host = process.env.QQ_API_HOST?.trim() || '127.0.0.1';
  const port = parsePositiveInteger(process.env.QQ_API_PORT) ?? 8787;
  if (port > 65_535) {
    throw new Error('QQ_API_PORT 必须在 1-65535 之间');
  }

  const runtime = await createQqRuntime();
  runtime.videoLearning?.start();
  runtime.tiebaStyleLearner?.start();
  const restoredConversationCount = await runtime.conversationStore.load();
  const stats = await runtime.memeStore.getStats();
  const server = createQqApiServer({
    service: runtime.service,
    apiToken,
    usageTracker: runtime.usageTracker,
    commandCodeQuota: createCommandCodeQuotaReader(),
    mediaUsageTracker: runtime.mediaUsageTracker,
    mediaResolver: runtime.mediaResolver,
    videoLearningStore: runtime.videoLearningStore,
    tiebaStyleStore: runtime.tiebaStyleStore,
    adminUsers: runtime.adminUsers,
    usageReportUsers: runtime.usageReportUsers,
    exaKeyStatus: () => runtime.webSearch.exaKeyPool.getStatus(),
    videoLearningReport: (startAt, endAt) => runtime.videoLearning?.catchupReport(startAt, endAt) ?? null,
    health: async () => {
      const currentStats = await runtime.memeStore.getStats();
      let groupMemoryStats;
      try {
        groupMemoryStats = runtime.groupMemory.getStats();
      } catch {
        groupMemoryStats = { ok: false };
      }
      return {
        ok: true,
        platform: 'qq',
        model_configured: runtime.chatClient.isConfigured,
        chat_provider_route: runtime.chatClient.route,
        web_search_enabled: runtime.webSearchEnabled,
        web_search_provider: runtime.webSearch.provider,
        web_search_exa_keys: runtime.webSearch.exaKeyPool.getStatus(),
        culture_cache: runtime.cultureCache.getStats(),
        meme_knowledge: runtime.memeKnowledge.getStats(),
        video_learning: runtime.videoLearningStore.getStats(),
        tieba_style: runtime.tiebaStyleStore?.status() ?? { enabled:false },
        group_memory: groupMemoryStats,
        active_reply_enabled: runtime.activeReplyEnabled,
        repeat_enabled: runtime.repeatEnabled,
        peer_bot_context_gate_enabled: runtime.peerBotContextGateEnabled,
        media_extract_enabled: runtime.mediaResolver?.enabled === true,
        image_count: currentStats.longtuImageCount,
        bundled_image_count: currentStats.longtuImageCount - currentStats.dynamicActive,
        dynamic_image_count: currentStats.dynamicActive,
        ...runtime.conversationStore.getStats(),
        persona_memory_enabled: runtime.service.personaManager?.enabled === true,
        ...runtime.personaStore.getStats(),
      };
    },
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  console.log(`QQ Bot API 已监听 http://${host}:${port}`);
  console.log(`已发现 ${stats.longtuImageCount} 张可用龙图`);
  console.log(`已恢复 ${restoredConversationCount} 个 QQ 会话记忆`);
  console.log(runtime.chatClient.isConfigured
    ? `QQ 普通对话已启用：${runtime.chatClient.model}`
    : 'QQ 普通对话未启用：缺少大模型配置');
  console.log(runtime.webSearchEnabled
    ? `QQ 联网检索已启用：${runtime.webSearch.provider}；已启用事实/文化资格门，普通闲聊不默认搜索`
    : 'QQ 联网检索已关闭');
  console.log('QQ 文化短卡缓存已启用：独立 SQLite + FTS5');
  console.log(runtime.activeReplyEnabled
    ? 'QQ 群主动回复已启用：语义续聊 / 具体帮助 / 可选插话 + 热度与退场判定，回复仍走现有 Node 引擎'
    : 'QQ 群主动回复已关闭');
  console.log(runtime.repeatEnabled
    ? 'QQ 群复读检测已启用：两位不同群友重复相同文字时只主动复读一次'
    : 'QQ 群复读检测已关闭');
  console.log(runtime.peerBotContextGateEnabled
    ? 'QQ peer Bot 续聊阀门已启用：仅直接 @/引用本 Bot 才进入，后续按语境判断并保留硬上限'
    : 'QQ peer Bot 续聊阀门未启用：仅使用硬上限');
  console.log(runtime.groupMemory.enabledGroups.size > 0
    ? `QQ 群话题记忆已启用：${[...runtime.groupMemory.enabledGroups].join(',')}`
    : 'QQ 群话题记忆未启用');
  console.log(runtime.groupMemory.styleGroups.size > 0
    ? `QQ 群级语感卡已启用：${[...runtime.groupMemory.styleGroups].join(',')}`
    : 'QQ 群级语感卡未启用');
  runtime.groupMemory.startStyleRefresh();
  runtime.service.longtuSemanticIndex?.start();

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`收到 ${signal}，正在关闭 QQ Bot API……`);
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await runtime.service.longtuSemanticIndex?.stop();
    await runtime.tiebaStyleLearner?.stop();
    runtime.tiebaStyleStore?.close();
    await runtime.conversationStore.flush();
    runtime.conversationStore.close();
    runtime.personaStore.close();
    runtime.longtuLibrary.close();
    runtime.usageTracker.close();
    runtime.mediaUsageTracker.close();
    runtime.mediaResolver.close();
    runtime.cultureCache.close();
    runtime.memeKnowledge.close();
    runtime.videoLearning?.stop();
    runtime.videoLearningStore.close();
    runtime.groupMemory.close();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  return { server, runtime, shutdown };
}

if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  startQqApi().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
