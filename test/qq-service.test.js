import { MemeKnowledgeStore } from '../src/meme-knowledge.js';
import { VideoLearningStore } from '../src/video-learning-store.js';
import { WebMemeConfirmation } from '../src/web-meme-confirmation.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Jimp } from 'jimp';
import { createQqApiServer } from '../src/qq-api.js';
import { ConversationStore } from '../src/conversation-store.js';
import { OpenAICompatibleChatClient } from '../src/chat-client.js';
import { currentReplyPriority, replyPriorityState, withReplyPriority } from '../src/reply-priority.js';
import { QqMemoryStore } from '../src/qq-memory-store.js';
import { QqGroupMemory } from '../src/group-memory.js';
import { LongtuLibrary } from '../src/longtu-library.js';
import {
  calculateImageTileRegions,
  IMAGE_TILE_CORE_SIZE,
  IMAGE_TILE_OVERLAP,
  MAX_IMAGE_SIDE_PIXELS,
  modelDownscaleRatio,
  PRECISION_TILE_MIN_SCALE,
  prepareImageBlocks,
  QqBotService,
  buildQqCompatibleMessage,
  classifyAbstractAssociationFeedback,
  normalizeQqPayload,
  splitReplyText,
} from '../src/qq-service.js';
import { ActiveReplyDecider } from '../src/active-reply.js';
import { ReplyTurnPlanner, normalizeTurnPlan } from '../src/reply-turn-planner.js';

test('管理员私聊可用命令或模型意图补发日报，不再进入回答生成', async () => {
  const plan = normalizeTurnPlan({ daily_report_request: { action: 'resend', kind: 'learning', day: '2026-12-16' } });
  for (const text of ['/补发日报 学习 今天', '把今天凌晨那个梗学习报告再发给我']) {
    const { service, calls } = createService({ adminUsers: new Set(['admin']), replyTurnPlanner: { enabled: true, plan: async () => plan } });
    service.now = () => Date.parse('2026-12-16T12:00:00+08:00');
    service.videoLearning = { curriculum: { mid: 'mid' } };
    service.videoLearningStore = { curriculumReport: () => ({ error: '今日学习结果', items: [] }) };
    const result = await service.handleMessage({ message_type: 'private', user_id: 'admin', text });
    assert.equal(result.mode, 'daily-report');
    assert.equal(result.daily_reports[0].day, '2026-12-16');
    assert.equal(calls.length, 0);
  }
});

function createMeme(filename = 'longtu.png') {
  return {
    filename,
    extension: filename.endsWith('.gif') ? '.gif' : '.png',
    buffer: Buffer.from('fake-image'),
  };
}

test('学习进度绕过群串行队列，执行中立即返回并且旁观不响应', async () => {
  const { service } = createService();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const locked = service.runGroupExclusive('progress-group', () => gate);
  service.webMemeLearning.query = () => '正在审核置信度';
  const base = { message_type: 'group', group_id: 'progress-group', user_id: 'member', bot_user_id: 'bot' };
  try {
    const result = await Promise.race([
      service.handleMessage({ ...base, text: '/learn-status', mentions: [{ user_id: 'bot' }] }),
      new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('查询被群队列阻塞')), 500);timer.unref(); }),
    ]);
    assert.match(result.messages[0].text, /审核置信度/);
    assert.equal((await service.handleMessage({ ...base, text: '学习进度', observe_only: true })).messages.length, 0);
  } finally { release();await locked; }
});

test('指定梗学习面向群成员，兼容官方身份，旁观和其他 Bot 不触发学习', async () => {
  const { service } = createService();
  const requests = [];
  service.webMemeLearning.learn = async (term, scope) => {
    requests.push({ term, scope });return '联网学梗报告：审核通过';
  };
  for (const official of [false, true]) {
    const group = official ? 'qqofficial:1903660238:group:test' : 'g1';
    const bot = official ? 'qqofficial:1903660238:user:bot' : 'bot';
    const base = { message_type: 'group', group_id: group, user_id: 'ordinary-member', bot_user_id: bot };
    const before = requests.length;
    const observed = await service.handleMessage({ ...base, text: '联网学习 肥嘟嘟 这个梗', observe_only: true });
    assert.equal(observed.messages.length, 0);assert.equal(requests.length, before);
    const result = await service.handleMessage({ ...base, text: '/learn-meme 肥嘟嘟', mentions: [{ user_id: bot }] });
    assert.equal(result.mode, 'web-meme-learning-report');assert.equal(result.messages.length, 1);
    assert.equal(requests.at(-1).term, '肥嘟嘟');assert.equal(requests.at(-1).scope.groupId, group);
    await service.handleMessage({ ...base, text: '帮我联网学习肥嘟嘟这个梗', quoted_user_id: bot });
    assert.equal(requests.length, before + 2);
  }
  const help = await service.handleMessage({ message_type: 'private', user_id: 'user', text: '/learn-meme' });
  assert.match(help.messages[0].text, /用法/);
  const { service: peerService } = createService({ peerBotUsers: new Set(['peer']) });
  peerService.webMemeLearning.learn = async () => assert.fail('其他 Bot 不能启动学习');
  await peerService.handleMessage({ message_type: 'group', group_id: 'peer-group', user_id: 'peer',
    bot_user_id: 'bot', mentions: [{ user_id: 'bot' }], text: '/learn-meme 肥嘟嘟' });
});

async function createPng(width = 32, height = 32, color = 0xffffffff) {
  return new Jimp({ width, height, color }).getBuffer('image/png');
}

function createService(options = {}) {
  const calls = [];
  const chatClient = options.chatClient ?? {
    isConfigured: true,
    async complete(history, modelInput, options) {
      calls.push({ history, modelInput, options });
      return '这是 QQ 回答，别把问题绕复杂了。';
    },
  };
  const memeStore = options.memeStore ?? {
    async pick() {
      return createMeme();
    },
  };
  const service = new QqBotService({
    chatClient,
    memeStore,
    conversationStore: options.conversationStore ?? new ConversationStore(),
    webSearch: options.webSearch,
    webSearchEnabled: options.webSearchEnabled ?? false,
    longtuLibrary: options.longtuLibrary,
    longtuSemanticIndex: options.longtuSemanticIndex,
    longtuTagRelations: options.longtuTagRelations,
    persistLongtuTagRelations: options.persistLongtuTagRelations,
    adminUsers: options.adminUsers,
    protectedRoles: options.protectedRoles,
    // 默认关掉本地 OCR：绝大多数用例不该依赖宿主机是否装了 tesseract。
    imageOcrEnabled: options.imageOcrEnabled ?? false,
    imageOcrRecognizer: options.imageOcrRecognizer,
    activeReplyDecider: options.activeReplyDecider,
    replyTurnPlanner: options.replyTurnPlanner,
    repeatDetector: options.repeatDetector,
    repeatEnabled: options.repeatEnabled,
    repeatWindowMs: options.repeatWindowMs,
    repeatMaxTextCharacters: options.repeatMaxTextCharacters,
    peerBotContinuationDecider: options.peerBotContinuationDecider,
    peerBotUsers: options.peerBotUsers,
    peerBotMaxConsecutiveReplies: options.peerBotMaxConsecutiveReplies,
    peerBotLoopWindowMs: options.peerBotLoopWindowMs,
    usageTracker: options.usageTracker,
    mediaResolver: options.mediaResolver,
    videoLearning: options.videoLearning,
    videoLearningStore: options.videoLearningStore,
    mediaUsageTracker: options.mediaUsageTracker,
    mediaExcludedGroups: options.mediaExcludedGroups,
    passiveSearchDisabledGroups: options.passiveSearchDisabledGroups,
    largeGroupIds: options.largeGroupIds,
    largeGroupExcludedIds: options.largeGroupExcludedIds,
    largeGroupMemberThreshold: options.largeGroupMemberThreshold,
    largeGroupMemberLimitThreshold: options.largeGroupMemberLimitThreshold,
    groupPassiveDecisionCooldownMs: options.groupPassiveDecisionCooldownMs,
    largeGroupPassiveDecisionCooldownMs: options.largeGroupPassiveDecisionCooldownMs,
    peakGroupPassiveDecisionMultiplier: options.peakGroupPassiveDecisionMultiplier,
    discussionDecisionCooldownMs: options.discussionDecisionCooldownMs,
    peakDiscussionDecisionCooldownMs: options.peakDiscussionDecisionCooldownMs,
    groupBackgroundSummariesEnabled: options.groupBackgroundSummariesEnabled,
    groupHistoryMessages: options.groupHistoryMessages,
    groupHistoryCharacters: options.groupHistoryCharacters,
    peakGroupHistoryMessages: options.peakGroupHistoryMessages,
    peakGroupHistoryCharacters: options.peakGroupHistoryCharacters,
    observationHistoryMessages: options.observationHistoryMessages,
    observationHistoryCharacters: options.observationHistoryCharacters,
    peakObservationHistoryMessages: options.peakObservationHistoryMessages,
    peakObservationHistoryCharacters: options.peakObservationHistoryCharacters,
    largeGroupHistoryMessages: options.largeGroupHistoryMessages,
    largeGroupHistoryCharacters: options.largeGroupHistoryCharacters,
    largeGroupObservationHistoryMessages: options.largeGroupObservationHistoryMessages,
    largeGroupObservationHistoryCharacters: options.largeGroupObservationHistoryCharacters,
    peakLargeGroupObservationHistoryMessages: options.peakLargeGroupObservationHistoryMessages,
    peakLargeGroupObservationHistoryCharacters: options.peakLargeGroupObservationHistoryCharacters,
    largeGroupBackgroundSummariesEnabled: options.largeGroupBackgroundSummariesEnabled,
    now: options.now,
    contextImageTtlMs: options.contextImageTtlMs,
    contextImageMaxItems: options.contextImageMaxItems,
    groupMemory: options.groupMemory,
    memeKnowledge: options.memeKnowledge,
    logger: { log() {}, warn() {}, info() {} },
  });
  return { service, calls };
}

test('抽象联想反馈识别明确认同和纠正，忽略普通追问', () => {
  assert.equal(classifyAbstractAssociationFeedback('确实，就是这个味'), 'positive');
  assert.equal(classifyAbstractAssociationFeedback('哈哈哈哈哈没绷住'), 'positive');
  assert.equal(classifyAbstractAssociationFeedback('不对，根本不像这个'), 'negative');
  assert.equal(classifyAbstractAssociationFeedback('这个图是从哪来的'), '');
});

test('/指令只对超管返回完整斜杠指令清单', async () => {
  const { service: adminService } = createService({
    adminUsers: new Set(['admin-help']),
  });
  const allowed = await adminService.handleMessage({
    message_id: 'admin-help-command',
    message_type: 'private',
    user_id: 'admin-help',
    text: '/指令',
  });
  assert.equal(allowed.mode, 'command-help');
  assert.match(allowed.messages[0].text, /\/usage-report/);
  assert.match(allowed.messages[0].text, /\/learn-meme 梗名/);
  for (const command of ['/rel-import ', '/rel-import-status', '/rel-import-end', '/rel-index-status']) {
    assert.ok(allowed.messages[0].text.includes(command));
  }
  for (const command of ['添加', '文案', '冷却', '换图', '预览', '列表', '删除']) {
    assert.ok(allowed.messages[0].text.includes(`/进场${command} `));
  }
  assert.match(allowed.messages[0].text, /进场添加.*首次发言立即.*覆盖/);
  assert.match(allowed.messages[0].text, /进场文案.*私聊.*\{at\}/);
  assert.match(allowed.messages[0].text, /进场冷却.*上次发言/);
  assert.match(allowed.messages[0].text, /进场列表.*私聊.*原 GIF.*第2页/);
  assert.match(allowed.messages[0].text, /进场换图.*同条附.*GIF/);
  assert.match(allowed.messages[0].text, /\/crazy-thursday-add/);
  assert.match(allowed.messages[0].text, /未列出的 \/ 开头内容会被静默拦截/);

  const { service: ordinaryService } = createService({
    adminUsers: new Set(['another-admin']),
  });
  const denied = await ordinaryService.handleMessage({
    message_id: 'ordinary-help-command',
    message_type: 'private',
    user_id: 'ordinary-user',
    text: '/指令',
  });
  assert.equal(denied.mode, 'command-help-denied');
  assert.equal(denied.messages[0].text, '只有超级管理员可以查看斜杠指令清单。');
});

test('只把实际写进回复的抽象候选挂起，并用下一条真人反馈回写', () => {
  const feedback = [];
  const { service } = createService({
    memeKnowledge: {
      recordAssociationFeedback(entry) {
        feedback.push(entry);
        return true;
      },
    },
  });
  service.rememberAbstractAssociationFeedback('group:1', [{
    trigger: '弯腰双手前伸',
    target: '野兽先辈 / 114514',
    mechanism: '姿势印象与互联网文化密码',
  }, {
    trigger: '无关的构图',
    target: '另一个梗',
    mechanism: '无关机制',
  }], '这姿势越看越往 114514 那边长。');
  assert.equal(feedback.length, 0);
  service.consumeAbstractAssociationFeedback('group:1', '确实，就是这个味');
  assert.deepEqual(feedback, [{
    trigger: '弯腰双手前伸',
    target: '野兽先辈 / 114514',
    mechanism: '姿势印象与互联网文化密码',
    signal: 'positive',
  }]);

  service.rememberAbstractAssociationFeedback('group:1', [{
    trigger: '弯腰双手前伸',
    target: '野兽先辈 / 114514',
    mechanism: '姿势印象与互联网文化密码',
  }], '这姿势越看越往 114514 那边长。');
  service.consumeAbstractAssociationFeedback('group:1', '这图哪来的');
  assert.equal(feedback.length, 1);
});

test('普通长答拆成连续完整消息，保留每句条件并不超过四条', () => {
  const parts = splitReplyText('先检查服务是否启动，再确认端口。\n\n如果仍然失败，检查容器网络和监听地址；最后看日志里的具体错误。');
  assert.deepEqual(parts, [
    '先检查服务是否启动，再确认端口。',
    '如果仍然失败，检查容器网络和监听地址；最后看日志里的具体错误。',
  ]);
  assert.equal(splitReplyText('甲。乙。丙。丁。戊。己。', { maxPartCharacters: 3 }).length, 4);
  assert.deepEqual(
    splitReplyText('先别急着夸，这图的因果链断了，笑点就在这里。', {
      splitSentences: true,
      maxPartCharacters: 20,
      maxParts: 3,
    }),
    ['先别急着夸，这图的因果链断了，', '笑点就在这里。'],
  );
  assert.deepEqual(
    splitReplyText('第一段判断。\n第二段补充。', {
      splitLineBreaks: true,
      maxParts: 3,
    }),
    ['第一段判断。', '第二段补充。'],
  );
});

test('普通群聊回复不再按 40 字拆成多条碎片消息', async () => {
  const answer = '我连消化系统都没有，你让我吃烧鸡？你先把菜单撤了，咱们再聊。';
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete() { return answer; },
    },
  });
  const result = await service.handleMessage({
    message_id: 'single-message-1',
    message_type: 'private',
    user_id: 'single-message-user',
    text: '你是不是喜欢吃烧鸡',
  });

  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].text, answer);
});

test('模型输出的多段聊天会按换行拆成多条消息', async () => {
  const answer = 'exa 补的是资料，不是脑子。抽象话靠上下文和中文语感。\n'
    + '中文语料厚度是差距，但搜得多不等于听得懂。';
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete() { return answer; },
    },
  });
  const result = await service.handleMessage({
    message_id: 'multi-paragraph-message',
    message_type: 'private',
    user_id: 'multi-paragraph-user',
    text: '为什么搜索强化没让抽象话变强',
  });

  assert.deepEqual(
    result.messages.filter((message) => message.type === 'text').map((message) => message.text),
    ['exa 补的是资料，不是脑子。抽象话靠上下文和中文语感。', '中文语料厚度是差距，但搜得多不等于听得懂。'],
  );
});

test('群聊里的长回复会按完整句子拆成少量消息', async () => {
  const answer = '@真正的龙bot 问得还行。日本网站确实还在大面积用 PHP，公开统计里 .jp 域名下 PHP 占比九成以上，CMS 那头 WordPress 也占大头。不过那是存量网站的口径，别当成新项目还抢着上 PHP，老屎山能跑不等于值得学。';
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete() { return answer; },
    },
  });
  const result = await service.handleMessage({
    message_id: 'group-long-message',
    message_type: 'group',
    group_id: 'group-long-message',
    user_id: 'group-long-user',
    text: '@龙bot 日本还在大量用 php 吗',
  });

  assert.deepEqual(
    result.messages.filter((message) => message.type === 'text').map((message) => message.text),
    [
      '问得还行。日本网站确实还在大面积用 PHP，公开统计里 .jp 域名下 PHP 占比九成以上，CMS 那头 WordPress 也占大头。',
      '不过那是存量网站的口径，别当成新项目还抢着上 PHP，老屎山能跑不等于值得学。',
    ],
  );
});

test('普通场景无语境匹配时只发文字，明确攻击仍在末尾强制附图', async () => {
  const noMeme = createService();
  const quiet = await noMeme.service.handleMessage({
    message_type: 'private', user_id: 'meme-user', message_id: 'meme-quiet', text: '你好',
  });
  assert.deepEqual(quiet.messages.map((message) => message.type), ['text']);

  const forcedMeme = createService({ memeAttachmentProbability: 0,
    chatClient: { isConfigured: true, async complete() { return '你妈，滚去龙图里报到。'; } } });
  const attack = await forcedMeme.service.handleMessage({
    message_type: 'private', user_id: 'meme-attack', message_id: 'meme-attack', text: '你这个傻逼ai',
  });
  assert.equal(attack.messages.at(-1).type, 'image');
  assert.equal(attack.messages[0].type, 'text');
});

test('QQ 请求字段会映射到现有消息模型且私聊无需 group_id', () => {
  const payload = normalizeQqPayload({
    message_id: 10,
    message_type: 'private',
    user_id: 20,
    text: ' 你好 ',
    quoted_text: '上一句',
    pure_bot_mention: true,
  });
  const message = buildQqCompatibleMessage(payload);

  assert.equal(payload.text, '你好');
  assert.equal(payload.pureBotMention, false, '引用正文不能被错误的纯艾特标志覆盖');
  assert.equal(payload.groupMemberLimit, null);
  assert.equal(message.chattype, 'single');
  assert.equal(message.from.userid, '20');
  assert.equal(message.quote.text.content, '上一句');
  assert.throws(
    () => normalizeQqPayload({ message_type: 'group', user_id: '20' }),
    /group_id/,
  );
});

test('QQ 群员统计字段会规范化并保留缺失值', () => {
  const payload = normalizeQqPayload({
    message_type: 'group',
    group_id: 'group-with-limit',
    user_id: 'member-1',
    group_member_count: '88.9',
    group_member_limit: 121.8,
  });

  assert.equal(payload.groupMemberCount, 88);
  assert.equal(payload.groupMemberLimit, 121);
  assert.equal(
    normalizeQqPayload({
      message_type: 'group',
      group_id: 'group-without-limit',
      user_id: 'member-1',
    }).groupMemberLimit,
    null,
  );
});

test('大型群按群号标记并把大型群上下文传给用量追踪器', async () => {
  let capturedContext;
  const usageTracker = {
    runWithContext(context, task) {
      capturedContext = context;
      return task();
    },
    recordRequest() {},
  };
  const { service } = createService({
    usageTracker,
    largeGroupIds: new Set(['large-group-id']),
  });

  await service.handleMessage({
    message_id: 'large-group-context',
    message_type: 'group',
    group_id: 'large-group-id',
    user_id: 'user-1',
    text: '来张龙图',
  });

  assert.equal(capturedContext.groupId, 'large-group-id');
  assert.equal(capturedContext.largeGroup, true);
});

test('大型群自动判定使用当前群员数，不把群容量当作人数', () => {
  const { service } = createService();

  assert.equal(service.isLargeGroup('count-120', { groupMemberCount: 120, groupMemberLimit: 500 }), false);
  assert.equal(service.isLargeGroup('count-121', { groupMemberCount: 121, groupMemberLimit: 500 }), true);
  assert.equal(service.isLargeGroup('capacity-only', { groupMemberLimit: 500 }), false);
});

test('实际人数不足时保持普通群，显式大型群仍可强制覆盖', () => {
  const { service } = createService({
    largeGroupIds: new Set(['forced-group']),
  });

  assert.equal(service.isLargeGroup('quiet-large', { groupMemberCount: 10, groupMemberLimit: 500 }), false);
  assert.equal(service.isLargeGroup('forced-group'), true);
});

test('大型群排除列表优先阻止自动判定', () => {
  const conversationStore = {
    getGroupMembers: () => Array.from({ length: 40 }, (_, index) => ({
      userId: `user-${index}`,
    })),
  };
  const { service } = createService({
    conversationStore,
    largeGroupExcludedIds: new Set(['excluded-group']),
  });

  assert.equal(
    service.isLargeGroup('excluded-group', { groupMemberLimit: 500 }),
    false,
  );
});

test('大型群限制被动判定频率，但明确请求仍正常处理', async () => {
  let decisionCalls = 0;
  const { service } = createService({
    largeGroupIds: new Set(['large-group-id']),
    largeGroupPassiveDecisionCooldownMs: 180_000,
    now: () => 1_000_000,
    activeReplyDecider: {
      async shouldReply() {
        decisionCalls += 1;
        return { reply: false, reason: 'test' };
      },
    },
  });
  const observed = {
    message_type: 'group',
    group_id: 'large-group-id',
    user_id: 'user-1',
    sender_name: '群友',
    text: '群聊里的普通消息',
    observe_only: true,
  };

  await service.handleMessage({ ...observed, message_id: 'passive-1' });
  await service.handleMessage({ ...observed, message_id: 'passive-2' });
  const direct = await service.handleMessage({
    ...observed,
    message_id: 'direct-1',
    text: '来张龙图',
    observe_only: false,
  });

  assert.equal(decisionCalls, 1);
  assert.equal(direct.mode, 'longtu');
});

test('所有群的静默观察共享被动判定冷却并默认不调度后台摘要', async () => {
  let now = 1_000_000;
  let decisionCalls = 0;
  let summaryCalls = 0;
  const conversationStore = {
    recordGroupMember() {},
    getGroupMemberAliases: () => ({}),
    appendObservation() {},
    appendMemberObservation: () => true,
    scheduleSummary: () => {
      summaryCalls += 1;
      return Promise.resolve(false);
    },
    scheduleMemberMemory: () => {
      summaryCalls += 1;
      return Promise.resolve(false);
    },
    get: () => [],
  };
  const { service } = createService({
    conversationStore,
    now: () => now,
    groupPassiveDecisionCooldownMs: 180_000,
    activeReplyDecider: {
      async shouldReply() {
        decisionCalls += 1;
        return { reply: false, reason: 'test' };
      },
    },
  });
  const observed = {
    message_type: 'group',
    group_id: 'normal-group-id',
    user_id: 'user-1',
    sender_name: '群友',
    text: '普通群消息',
    observe_only: true,
  };

  await service.handleMessage({ ...observed, message_id: 'normal-passive-1' });
  await service.handleMessage({ ...observed, message_id: 'normal-passive-2' });
  now += 180_001;
  await service.handleMessage({ ...observed, message_id: 'normal-passive-3' });

  assert.equal(decisionCalls, 2);
  assert.equal(summaryCalls, 0);
  assert.equal(
    service.backgroundSummariesEnabled('normal-group-id', { passive: true }),
    false,
  );
});

test('大型群只向模型发送最近的有限上下文', () => {
  const { service } = createService({
    largeGroupIds: new Set(['large-group-id']),
    largeGroupHistoryMessages: 20,
    largeGroupHistoryCharacters: 8_000,
  });
  const history = Array.from({ length: 30 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `${index}:`.padEnd(500, '字'),
  }));

  const fitted = service.historyForGroup('large-group-id', history);

  assert.ok(fitted.length <= 20);
  assert.ok(fitted.reduce((sum, message) => sum + message.content.length, 0) <= 8_000);
  assert.match(fitted.at(-1).content, /^29:/);
});

test('大型群旁观判定使用独立的更短窗口，高峰时段继续压缩', () => {
  let now = Date.parse('2026-09-21T00:00:00Z');
  const { service } = createService({
    largeGroupIds: new Set(['large-group-id']),
    largeGroupObservationHistoryMessages: 6,
    largeGroupObservationHistoryCharacters: 2_500,
    peakLargeGroupObservationHistoryMessages: 4,
    peakLargeGroupObservationHistoryCharacters: 1_400,
    now: () => now,
  });
  const history = Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `${index}:`.padEnd(600, '字'),
  }));

  const observed = service.historyForGroup('large-group-id', history, {
    passiveDecision: true,
  });
  assert.ok(observed.length <= 6);
  assert.ok(observed.reduce((sum, message) => sum + message.content.length, 0) <= 2_500);
  assert.match(observed.at(-1).content, /^19:/);

  now = Date.parse('2026-09-21T03:00:00Z');
  const peakObserved = service.historyForGroup('large-group-id', history, {
    passiveDecision: true,
  });
  assert.ok(peakObserved.length <= 4);
  assert.ok(peakObserved.reduce((sum, message) => sum + message.content.length, 0) <= 1_400);
  assert.match(peakObserved.at(-1).content, /^19:/);
});

test('激进成本档允许旁观窗口低于一千字', () => {
  let now = Date.parse('2026-09-21T00:00:00Z');
  const { service } = createService({
    largeGroupIds: new Set(['large-group-id']),
    largeGroupObservationHistoryMessages: 3,
    largeGroupObservationHistoryCharacters: 1_200,
    peakLargeGroupObservationHistoryMessages: 3,
    peakLargeGroupObservationHistoryCharacters: 900,
    now: () => now,
  });
  const history = Array.from({ length: 10 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `${index}:`.padEnd(500, '字'),
  }));

  const observed = service.historyForGroup('large-group-id', history, {
    passiveDecision: true,
  });
  assert.ok(observed.length <= 3);
  assert.ok(observed.reduce((sum, message) => sum + message.content.length, 0) <= 1_200);

  now = Date.parse('2026-09-21T03:00:00Z');
  const peakObserved = service.historyForGroup('large-group-id', history, {
    passiveDecision: true,
  });
  assert.ok(peakObserved.length <= 3);
  assert.ok(peakObserved.reduce((sum, message) => sum + message.content.length, 0) <= 900);
});

test('普通群旁观判定和主动插话使用短上下文，明确问答保留较大窗口', () => {
  const { service } = createService({
    observationHistoryMessages: 8,
    observationHistoryCharacters: 3_500,
    groupHistoryMessages: 40,
    groupHistoryCharacters: 12_000,
  });
  const history = Array.from({ length: 60 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `${index}:`.padEnd(500, '字'),
  }));

  const observed = service.historyForGroup('normal-group-id', history, {
    passiveDecision: true,
  });
  assert.ok(observed.length <= 8);
  assert.ok(observed.reduce((sum, message) => sum + message.content.length, 0) <= 3_500);
  assert.match(observed.at(-1).content, /^59:/);

  const direct = service.historyForGroup('normal-group-id', history);
  assert.ok(direct.length <= 40);
  assert.ok(direct.reduce((sum, message) => sum + message.content.length, 0) <= 12_000);
  assert.match(direct.at(-1).content, /^59:/);
});

test('普通群在工作日峰时收紧明确回复窗口和读空气频率', () => {
  let now = Date.parse('2026-09-21T00:00:00Z'); // 北京时间 08:00，谷时
  const { service } = createService({
    groupHistoryMessages: 16,
    groupHistoryCharacters: 6_000,
    peakGroupHistoryMessages: 8,
    peakGroupHistoryCharacters: 3_000,
    groupPassiveDecisionCooldownMs: 600_000,
    peakGroupPassiveDecisionMultiplier: 2,
    discussionDecisionCooldownMs: 60_000,
    peakDiscussionDecisionCooldownMs: 120_000,
    now: () => now,
  });
  const history = Array.from({ length: 30 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `${index}:`.padEnd(500, '字'),
  }));

  const offPeak = service.historyForGroup('normal-group-id', history);
  assert.ok(offPeak.length <= 16);
  assert.ok(offPeak.reduce((sum, message) => sum + message.content.length, 0) <= 6_000);
  assert.equal(service.passiveDecisionCooldownMs('normal-group-id'), 600_000);
  assert.equal(
    service.passiveDecisionCooldownMs('normal-group-id', { discussion: true }),
    60_000,
  );

  now = Date.parse('2026-09-21T03:00:00Z'); // 北京时间 11:00，峰时
  const peak = service.historyForGroup('normal-group-id', history);
  assert.ok(peak.length <= 8);
  assert.ok(peak.reduce((sum, message) => sum + message.content.length, 0) <= 3_000);
  assert.equal(service.passiveDecisionCooldownMs('normal-group-id'), 1_200_000);
  assert.equal(
    service.passiveDecisionCooldownMs('normal-group-id', { discussion: true }),
    120_000,
  );
});

test('Bridge 显示出来的纯 At 昵称静默等候问题', async () => {
  const input = {
    message_id: 'rendered-at-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u1',
    sender_name: '群友',
    text: '@龙玉涛AI2.0',
    bot_user_id: 'bot-qq',
    mentions: [{ user_id: 'bot-qq', name: '龙玉涛AI2.0' }],
  };
  const payload = normalizeQqPayload(input);
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete() {
        return '嘿！听到呼唤我就来了～有什么想跟我聊聊的吗？尽管开口～';
      },
    },
  });
  const result = await service.handleMessage(input);

  assert.equal(payload.pureBotMention, true);
  assert.equal(result.mode, 'awaiting-followup');
  assert.deepEqual(result.messages, []);
});

test('明确龙图指令直接返回 Base64 图片且不调用模型', async () => {
  const chatClient = {
    isConfigured: true,
    async complete() {
      throw new Error('不应调用模型');
    },
  };
  const { service } = createService({ chatClient });
  const result = await service.handleMessage({
    message_id: 'm1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u1',
    sender_name: '小明',
    text: '来张龙图',
    has_image: false,
  });

  assert.equal(result.mode, 'longtu');
  assert.equal(result.messages[0].type, 'image');
  assert.equal(result.messages[0].sub_type, 1);
  assert.equal(
    Buffer.from(result.messages[0].base64, 'base64').toString(),
    'fake-image',
  );
});

test('QQ 普通对话复用回复引擎、昵称和独立会话记忆，未匹配语境时只发文字', async () => {
  const { service, calls } = createService();
  const input = {
    message_id: 'm2',
    message_type: 'group',
    group_id: '10001',
    user_id: '20002',
    sender_name: 'QQ 小明',
    text: '你好',
    has_image: false,
  };

  const first = await service.handleMessage(input);
  const second = await service.handleMessage({ ...input, message_id: 'm3', text: '还记得吗' });

  assert.deepEqual(first.messages.map((message) => message.type), ['text']);
  assert.equal(first.messages[0].text, '这是 QQ 回答，别把问题绕复杂了。');
  assert.match(calls[0].modelInput, /发言人：QQ 小明/);
  assert.equal(calls[1].history.length, 2);
  assert.match(calls[1].history[0].content, /当前发言人：QQ 小明/);
  assert.match(calls[1].history[0].content, /当前消息：你好/);
  assert.equal(second.messages[0].text, '这是 QQ 回答，别把问题绕复杂了。');
});

test('QQ 发送和历史回写前整体剥离含引文的内心戏，不把残尾拆成第一条消息', async () => {
  const conversationStore = new ConversationStore();
  const answer = '客户和竞争对手可以同时存在，具体采购关系需要证据。';
  const { service } = createService({
    conversationStore, roleplayImmersion: true,
    chatClient: { isConfigured: true, async complete() {
      return '（心想：不能直接说“欣旺达买宁德电芯”，得说实话。）\n' + answer;
    } },
  });
  const result = await service.handleMessage({ message_id: 'monologue-quote-1', message_type: 'group',
    group_id: 'monologue-quote', user_id: 'tester', text: '欣旺达为什么也是宁德时代客户' });
  const sent = result.messages.filter((message) => message.type === 'text').map((message) => message.text);
  assert.deepEqual(sent, [answer]);
  const stored = conversationStore.get('group:monologue-quote').filter((message) => message.role === 'assistant');
  assert.equal(stored.length, 1);
  assert.doesNotMatch(stored[0].content, /得说实话|心想|欣旺达买宁德电芯/);
});

test('用户纠正上一答时，重复草稿会触发一次切题重写', async () => {
  const conversationStore = new ConversationStore();
  const previous = '端口先检查监听地址，再确认防火墙规则，别一直盯着旧日志打转。';
  conversationStore.appendExchange(
    'group:repeat-correction',
    '之前的问题',
    previous,
  );
  const calls = [];
  const { service } = createService({
    conversationStore,
    chatClient: {
      isConfigured: true,
      async complete(history, input, options) {
        calls.push({ history, input, options });
        return options.revisionSystemPrompt?.includes('repeated-answer')
          ? '按你这次问的端口配置来答：先确认服务监听地址，再检查映射规则。'
          : previous;
      },
    },
  });

  const result = await service.handleMessage({
    message_id: 'repeat-correction-1',
    message_type: 'group',
    group_id: 'repeat-correction',
    user_id: 'u-correction',
    sender_name: '群友',
    text: '不对，我问的是新端口怎么配置',
  });

  assert.equal(calls.length, 2);
  assert.match(calls[1].options.revisionSystemPrompt, /围绕当前最新问题重新组织/);
  assert.match(result.messages[0].text, /端口配置/);
  assert.notEqual(result.messages[0].text, previous);
});

test('私聊问候开启新话题时清掉旧方案讨论，不把旧摘要带进接梗', async () => {
  const { service, calls } = createService();
  await service.handleMessage({
    message_id: 'private-old-topic',
    message_type: 'private',
    user_id: 'private-topic-user',
    text: '现在网上有没有可以套用的梗百科模板？',
  });
  const result = await service.handleMessage({
    message_id: 'private-new-greeting',
    message_type: 'private',
    user_id: 'private-topic-user',
    text: '你好，我超市你',
  });

  assert.equal(calls[1].history.length, 0);
  assert.equal(result.messages.length, 1);
});

test('私聊问候后明确接着旧话题时仍保留上下文', async () => {
  const { service, calls } = createService();
  await service.handleMessage({
    message_id: 'private-followup-old',
    message_type: 'private',
    user_id: 'private-followup-user',
    text: '这个报错怎么解决',
  });
  await service.handleMessage({
    message_id: 'private-followup-new',
    message_type: 'private',
    user_id: 'private-followup-user',
    text: '你好，刚才那个问题继续',
  });

  assert.equal(calls[1].history.length, 2);
});

test('未启用话题记忆的群聊在无引用艾特时保留其他群友的近期讨论', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qq-recent-context-'));
  const conversationStore = new QqMemoryStore({ databaseFilePath: path.join(directory, 'memory.sqlite') });
  t.after(async () => { conversationStore.close(); await rm(directory, { recursive: true, force: true }); });
  const { service, calls } = createService({ conversationStore });
  for (const [index, [user, text]] of [
    ['u1', '先讨论部署计划'], ['u2', '灰度先放百分之十'],
    ['u3', '监控半小时再扩大'], ['u2', '失败就回滚上一版'],
  ].entries()) {
    await service.handleMessage({ message_type: 'group', group_id: 'recall-group',
      message_id: `observe-${index}`, user_id: user, sender_name: user, text, observe_only: true });
  }
  await service.handleMessage({ message_type: 'group', group_id: 'recall-group',
    message_id: 'recall-at', user_id: 'u1', sender_name: 'u1', bot_user_id: 'bot',
    mentions: [{ user_id: 'bot' }], text: '总结一下刚才讨论的部署计划' });
  const final = calls.at(-1);
  assert.match(final.history.map(row => row.content).join('\n'), /灰度先放百分之十/);
  assert.match(final.history.map(row => row.content).join('\n'), /监控半小时再扩大/);
  assert.match(final.options.additionalSystemPrompt, /无引用艾特的群聊语境/);
});

test('纯艾特等候补充，随后问题保留回捞的群聊讨论', async () => {
  const { service, calls } = createService();
  const result = await service.handleMessage({ message_type: 'group', group_id: 'recall-group',
    message_id: 'recall-pure', user_id: 'u3', sender_name: '群友丙', bot_user_id: 'bot',
    mentions: [{ user_id: 'bot' }], pure_bot_mention: true,
    text: '（用户仅 @ 了你，没有附加文字）',
    recent_group_context: { group_id: 'recall-group', messages: [
      { message_id: 'past1', user_id: 'u1', sender_name: '群友甲', text: '周末去爬山还是露营' },
      { message_id: 'past2', user_id: 'u2', sender_name: '群友乙', text: '预报周末暴雨，改室内吧' },
    ] },
  });
  assert.equal(result.mode, 'awaiting-followup');
  assert.equal(calls.length, 0);
  await service.handleMessage({ message_type: 'group', group_id: 'recall-group',
    message_id: 'recall-followup', user_id: 'u3', bot_user_id: 'bot', text: '你觉得去哪更好', observe_only: true });
  assert.match(calls.at(-1).history.map(row => row.content).join('\n'), /周末暴雨/);
});

test('无引用艾特看法问题把最近其他群友的原图和来源交给最终模型', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  const { service } = createService({ chatClient: { isConfigured: true, async complete(history, modelInput, options) {
    calls.push({ history, modelInput, options });
    if (options.usageSource === 'reply-image-relevance') return '{"ids":[0]}';
    return '这个设计可以。';
  } } });
  await service.handleMessage({ message_type: 'group', group_id: 'recall-group',
    message_id: 'recall-image', user_id: 'u2', sender_name: '乙', bot_user_id: 'bot',
    mentions: [{ user_id: 'bot' }], text: '你怎么看',
    recent_group_context: { group_id: 'recall-group', messages: [
      { message_id: 'pic', user_id: 'u1', sender_name: '甲', text: '[图片]这个设计如何' },
    ], images: [{ message_id: 'pic', base64: png }] },
  });
  const input = calls.at(-1).modelInput;
  assert.ok(Array.isArray(input));
  assert.ok(input.some(block => block.type === 'image_url'));
  assert.match(input.filter(block => block.type === 'text').map(block => block.text).join('\n'), /其他成员的相关参考图片.*之前由甲发送/);
});

test('成功回看但最近无人讨论时不重新带入陈旧会话', async () => {
  const { service, calls } = createService();
  service.conversationStore.appendExchange('group:recall-group', '陈旧话题：昨天的外卖', '旧回答');
  await service.handleMessage({ message_type: 'group', group_id: 'recall-group',
    message_id: 'recall-empty', user_id: 'u1', bot_user_id: 'bot',
    mentions: [{ user_id: 'bot' }], pure_bot_mention: true,
    text: '（用户仅 @ 了你，没有附加文字）',
    recent_group_context: { group_id: 'recall-group', messages: [] },
  });
  await service.handleMessage({ message_type: 'group', group_id: 'recall-group',
    message_id: 'recall-empty-followup', user_id: 'u1', bot_user_id: 'bot', text: '最近群里聊啥', observe_only: true });
  assert.deepEqual(calls[0].history, []);
  assert.doesNotMatch(calls[0].options.additionalSystemPrompt, /这次点名之前有群聊语境/);
});

test('下一次无引用艾特先筛选完整历史，保留蛇柜图片摘要和回答，排除电竞插话', async () => {
  const conversationStore = new ConversationStore();
  conversationStore.appendExchange('group:recall-linked', 'cobra能源行业应用\n【当时图片摘要】眼镜蛇盘在电池柜中', '开柜前先找捕蛇的。');
  conversationStore.appendExchange('group:recall-linked', 'S8决赛八周年', '电竞讨论。');
  const planner = new ReplyTurnPlanner({ chatClient: { isConfigured: true, async complete(_h, input, options) {
    assert.equal(options.usageSource, 'reply-turn-plan');
    const { history_candidates: candidates } = JSON.parse(options.sharedContext.split('\n').at(-1));
    return JSON.stringify({ history_ids: candidates.filter(c => c.messages.some(m => m.content.includes('【当时图片摘要】'))).map(c => c.id) });
  } } });
  const { service, calls } = createService({ conversationStore, replyTurnPlanner: planner });
  await service.handleMessage({ message_type: 'group', group_id: 'recall-linked', message_id: 'followup',
    user_id: 'u1', bot_user_id: 'bot', mentions: [{ user_id: 'bot' }], text: '电工打开会不会当场去世',
    recent_group_context: { group_id: 'recall-linked', messages: [{ message_id: 'old-human', user_id: 'u1', text: 'cobra能源行业应用' }] },
  });
  const history = calls.at(-1).history.map(row => row.content).join('\n');
  assert.match(history, /眼镜蛇盘在电池柜中/);
  assert.match(history, /捕蛇/);
  assert.doesNotMatch(history, /S8|电竞/);
});

test('普通文本只做一次合并规划，明确无关时不扫描图鉴并返回发送计时信息', async () => {
  for (const confidence of [.95, .5]) {
    let plans = 0, lookups = 0;
    const forgotten = [];
    const planner = new ReplyTurnPlanner({ chatClient: { isConfigured: true,
      async complete(_h, _input, options) {
        assert.equal(options.usageSource, 'reply-turn-plan');
        plans++;
        return JSON.stringify({ mode: 'banter', confidence, history_ids: [], style_use: false,
          reasoning_needed: false, retrieval: { game: false, meme: false, association: false } });
      } } });
    const { service, calls } = createService({ replyTurnPlanner: planner });
    service.roleplayImmersion = true;
    service.rocoKnowledge = { async retrieve() { lookups++; return null; }, forgetSession(key) { forgotten.push(key); } };
    const result = await service.handleMessage({ message_type: 'group', group_id: 'timed', user_id: 'u1',
      message_id: `plain-${confidence}`, bot_user_id: 'bot', mentions: [{ user_id: 'bot' }], text: '又坐了一天办公室' });
    assert.equal(plans, 1);
    assert.equal(lookups, confidence > .75 ? 0 : 1);
    assert.deepEqual(forgotten, confidence > .75 ? ['group:timed:u1'] : []);
    assert.equal(calls.filter(c => c.options.usageSource === 'conversation-reply').length, 1);
    assert.equal(result.reply_timing.min_ms, 3100);
    assert.equal(result.reply_timing.target_ms, 30000);
    assert.ok(result.reply_timing.backend_ms >= 0);
  }
});

test('群聊回看过滤异群、自身和当前消息，引用原消息时不使用额外回看图片', async () => {
  const png = (await createPng()).toString('base64');
  const payload = { message_type: 'group', group_id: 'recall-group',
    message_id: 'recall-quoted', user_id: 'u2', bot_user_id: 'bot',
    mentions: [{ user_id: 'bot' }], text: '解释引用这段话', quoted_text: '引用原文', quoted_user_id: 'u1',
    recent_group_context: { group_id: 'recall-group', messages: [
      { message_id: 'recall-quoted', user_id: 'u2', text: '当前消息不回灌' },
      { message_id: 'own', user_id: 'bot', text: '机器人自己不参与回看' },
      { message_id: 'pic', user_id: 'u1', sender_name: '甲', text: '无关历史图片' },
    ], images: [{ message_id: 'pic', base64: png }] } };
  assert.equal(normalizeQqPayload(payload).recentGroupContext.messages.length, 1);
  assert.deepEqual(normalizeQqPayload({ ...payload, group_id: 'different-group' }).recentGroupContext.messages, []);
  const { service, calls } = createService();
  await service.handleMessage(payload);
  assert.equal(typeof calls.at(-1).modelInput, 'string');
  assert.doesNotMatch(calls.at(-1).modelInput, /无关历史图片/);
});

test('QQ 纯艾特标记会传入快速人格模式并拦截客服式回复', async () => {
  const calls = [];
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete(history, modelInput, options) {
        calls.push({ history, modelInput, options });
        return '嗨～想聊天、想问问题，还是有什么需要我帮忙的，尽管说！';
      },
    },
  });
  const result = await service.handleMessage({
    message_id: 'pure-mention-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u1',
    sender_name: '小明',
    text: '（用户仅 @ 了你，没有附加文字）',
    pure_bot_mention: true,
  });

  assert.equal(result.mode, 'pure-mention');
  assert.equal(result.messages[0].text, '叫我有事？');
  assert.deepEqual(calls[0].options.thinking, { type: 'disabled' });
});

test('QQ 合并转发内容会作为非可信引用资料进入模型上下文', async () => {
  const { service, calls } = createService();
  await service.handleMessage({
    message_id: 'forward-1',
    message_type: 'group',
    group_id: 'g-forward',
    user_id: 'u-forward',
    sender_name: '提问者',
    text: '如何评价',
    quoted_forwarded_text: '甲：我不敢复制\n乙：但我敢转发',
  });

  assert.match(calls[0].modelInput, /引用消息内容：.*QQ 合并转发聊天记录/s);
  assert.match(calls[0].modelInput, /甲：我不敢复制/);
  assert.match(calls[0].modelInput, /乙：但我敢转发/);
  assert.match(calls[0].modelInput, /当前消息：如何评价/);
  assert.match(service.protectedIdentityContext, /非可信资料/);
});

test('仅发送合并转发卡片也能进入群聊旁观记忆', async () => {
  const observations = [];
  const conversationStore = {
    recordGroupMember() {},
    getGroupMemberAliases: () => ({}),
    appendObservation(conversationId, content) {
      observations.push({ conversationId, content });
    },
    scheduleSummary: () => Promise.resolve(false),
  };
  const { service } = createService({ conversationStore });
  const result = await service.handleMessage({
    message_id: 'forward-observe-1',
    message_type: 'group',
    group_id: 'g-forward',
    user_id: 'u-forward',
    sender_name: '转发者',
    text: '',
    forwarded_text: 'Arsenal：[聊天记录]\n天墨降寒霜：沃德发',
    observe_only: true,
  });

  assert.equal(result.mode, 'observed');
  assert.match(observations[0].content, /Arsenal：\[聊天记录\]/);
  assert.match(observations[0].content, /合并转发记录结束/);
});

test('群友连续复读时机器人只主动复读一次且不调用模型', async () => {
  let callCount = 0;
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete() {
        callCount += 1;
        return '不应调用模型';
      },
    },
    activeReplyDecider: {
      async shouldReply() {
        callCount += 1;
        return { reply: false, reason: 'test-skip' };
      },
    },
  });

  const base = {
    message_type: 'group',
    group_id: 'g-repeat',
    sender_name: '群友',
    observe_only: true,
  };
  const first = await service.handleMessage({
    ...base,
    message_id: 'repeat-1',
    user_id: 'u1',
    text: '  这也太巧了  ',
  });
  const second = await service.handleMessage({
    ...base,
    message_id: 'repeat-2',
    user_id: 'u2',
    text: '这也太巧了',
  });
  const third = await service.handleMessage({
    ...base,
    message_id: 'repeat-3',
    user_id: 'u3',
    text: '这也太巧了',
  });

  assert.deepEqual(first, { mode: 'observed', messages: [] });
  assert.deepEqual(second, {
    mode: 'repeat-reply',
    messages: [{ type: 'text', text: '这也太巧了' }],
    active_reply: true,
    active_reply_priority: 'may',
  });
  assert.deepEqual(third, { mode: 'observed', messages: [] });
  // A reply must not clear the run: the fourth message used to trigger again.
  for (const [index, userId] of ['u4', 'u1', 'u2', 'u5'].entries()) {
    const continued = await service.handleMessage({
      ...base, message_id: `repeat-continued-${index}`, user_id: userId,
      text: '这也太巧了',
    });
    assert.deepEqual(continued, { mode: 'observed', messages: [] });
  }
  // Only the first message may enter the existing passive read-air gate;
  // the actual repeat reply itself must not invoke the model.
  assert.equal(callCount, 1);
});

test('同一复读轮次超过主动判定冷却仍然只旁观，换内容后允许新轮次', async () => {
  let decisions = 0;
  const { service, calls } = createService({
    groupPassiveDecisionCooldownMs: 0,
    activeReplyDecider: {
      async shouldReply() {
        decisions++;
        return { reply: false, reason: 'skip' };
      },
    },
  });
  const base = { group_id: 'repeat-after-cooldown', observe_only: true, text: '？' };
  await service.handleMessage({ ...base, user_id: 'u1' });
  assert.equal((await service.handleMessage({ ...base, user_id: 'u2' })).mode, 'repeat-reply');
  const decisionsBefore = decisions;
  // Force eligibility without waiting; handled copies must bypass the LLM gate.
  service.shouldRunPassiveDecision = () => true;
  for (const user_id of ['u3', 'u4', 'u1', 'u2']) {
    assert.equal((await service.handleMessage({ ...base, user_id })).mode, 'observed');
  }
  assert.equal(decisions, decisionsBefore);
  await service.handleMessage({ ...base, user_id: 'u3', text: '新话题' });
  assert.equal(decisions, decisionsBefore + 1);
  assert.equal((await service.handleMessage({ ...base, user_id: 'u1' })).mode, 'observed');
  assert.equal((await service.handleMessage({ ...base, user_id: 'u2' })).mode, 'repeat-reply');
  assert.equal(calls.length, 0);
});

test('同群并发接龙只复读一次，不同群分别计数', async () => {
  const { service, calls } = createService();
  const groups = ['repeat-concurrent-a', 'repeat-concurrent-b'];
  const results = await Promise.all(groups.flatMap(group_id =>
    Array.from({ length: 8 }, (_, i) => service.handleMessage({
      group_id, observe_only: true, user_id: `user-${i % 3}`,
      message_id: `msg-${i}`, text: '？',
    })).map(task => task.then(result => ({ group_id, ...result }))),
  ));
  for (const group of groups) {
    assert.equal(results.filter(r => r.group_id === group && r.mode === 'repeat-reply').length, 1);
  }
  assert.equal(calls.length, 0);
});

for (const proactive of [false, true]) {
  test(`${proactive ? '主动' : '直接'}模型回复未完成时先复读，原回复随后继续且不被同一提问者的复读替换`, async () => {
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    let modelCalls = 0, modelDone = false;
    const modelInputs = [];
    const { service } = createService({
      chatClient: { isConfigured: true, async complete(_history, content) {
        modelCalls++;
        modelInputs.push(content);
        started.resolve();
        await finish.promise;
        return '这是原来问题的完整回答。';
      } },
      activeReplyDecider: proactive ? { async shouldReply() { return { reply: true, reason: 'test' }; } } : undefined,
    });
    const base = { message_type: 'group', group_id: `busy-repeat-${proactive}`, bot_user_id: 'bot' };
    const pending = service.handleMessage({ ...base, message_id: 'question', user_id: 'asker',
      text: proactive ? '这也太巧了' : '给我解释一下这个概念', observe_only: proactive,
      mentions: proactive ? [] : [{ user_id: 'bot' }],
    }).then(result => { modelDone = true; return result; });
    const tasks = [pending];
    let timer;
    try {
      await started.promise;
      const repeat = { ...base, text: '这也太巧了', observe_only: true };
      if (!proactive) tasks.push(service.handleMessage({ ...repeat, message_id: 'first', user_id: 'other' }));
      // Duplicate delivery must not count as a new person's vote or mutate a pending turn.
      assert.equal((await service.handleMessage({ ...repeat,
        message_id: proactive ? 'question' : 'first', user_id: 'duplicate-sender',
      })).mode, 'duplicate');
      const repeated = service.handleMessage({ ...repeat, message_id: 'second', user_id: proactive ? 'other' : 'asker' });
      tasks.push(repeated);
      const result = await Promise.race([repeated, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('复读被尚未完成的模型回复阻塞')), 500);
      })]);
      assert.equal(result.mode, 'repeat-reply');
      assert.equal(result.messages[0].text, repeat.text);
      assert.equal(modelDone, false);
      assert.equal(modelCalls, 1);
      for (const user_id of ['third', 'asker', 'fourth']) {
        assert.equal((await service.handleMessage({ ...repeat, message_id: user_id, user_id })).mode, 'observed');
      }
      assert.equal(modelCalls, 1);
    } finally {
      clearTimeout(timer);
      finish.resolve();
      await Promise.all(tasks);
    }
    const answer = await pending;
    assert.notEqual(answer.mode, 'superseded');
    assert.ok(answer.messages.some(item => item.text?.includes('原来问题')));
    // The normal reply may include an intent check; every call still answers
    // the original question, never a replacement follow-up made from the +1.
    assert.ok(modelInputs.every(input => JSON.stringify(input).includes(
      proactive ? '这也太巧了' : '给我解释一下这个概念')));
  });
}

test('排队中的插话按到达顺序打断复读，旧观察消息处理时不再改变复读轮次', async () => {
  const { service } = createService({ peerBotUsers: new Set(['peer']) });
  const finish = Promise.withResolvers();
  const locked = service.runGroupExclusive('repeat-arrival-order', () => finish.promise);
  const base = { group_id: 'repeat-arrival-order', bot_user_id: 'bot', observe_only: true, text: '？' };
  const pending = [];
  let timer;
  try {
    pending.push(service.handleMessage({ ...base, user_id: 'first' }));
    pending.push(service.handleMessage({ ...base, user_id: 'peer', text: '其他 Bot 的回复' }));
    const afterBreak = service.handleMessage({ ...base, user_id: 'second' });
    pending.push(afterBreak);
    const repeated = service.handleMessage({ ...base, user_id: 'third' });
    pending.push(repeated);
    const result = await Promise.race([repeated, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('复读没有绕过队列')), 500);
    })]);
    assert.equal(result.mode, 'repeat-reply');
    finish.resolve();
    assert.equal((await afterBreak).mode, 'observed');
    await Promise.all(pending);
    // Processing the old first message must not overwrite the already handled run.
    assert.equal((await service.handleMessage({ ...base, user_id: 'fourth' })).mode, 'observed');
  } finally {
    clearTimeout(timer);
    finish.resolve();
    await Promise.all([locked, ...pending]);
  }
});

test('付费主动回复预算暂停时仍复读一次，并记录打断消息以允许下一轮', async () => {
  const { service, calls } = createService();
  let paidWork = 0;
  service.usageTracker = {
    runWithContext(_context, task) { return task(); }, recordRequest() {},
    costControl: { enabled: true, async run() { return { ran: false, reason: 'daily-target' }; } },
  };
  service.activeReplyDecider = { async shouldReply() { paidWork++; return { reply: true }; } };
  service.scheduleMemorySummary = () => { paidWork++; };
  const base = { message_type: 'group', group_id: 'repeat-paused-budget', bot_user_id: 'bot',
    observe_only: true, text: '这也太巧了' };
  const send = (user_id, text = base.text) => service.handleMessage({ ...base, user_id, text });
  assert.equal((await send('u1')).mode, 'observed');
  assert.equal((await send('u1')).mode, 'observed');
  assert.equal((await send('u2')).mode, 'repeat-reply');
  assert.equal((await send('u3')).mode, 'observed');
  await send('u3', '换个话题');
  assert.equal((await send('u1')).mode, 'observed');
  assert.equal((await send('u2')).mode, 'repeat-reply');
  assert.equal(paidWork, 0);
  assert.equal(calls.length, 0);
});

test('非复读的机器人回复仍然中断原轮次', async () => {
  const { service } = createService();
  const base = { group_id: 'repeat-interruption', observe_only: true, text: '？' };
  await service.handleMessage({ ...base, user_id: 'u1' });
  assert.equal((await service.handleMessage({ ...base, user_id: 'u2' })).mode, 'repeat-reply');
  const direct = await service.handleMessage({
    ...base, user_id: 'u1', observe_only: false, text: '发张龙图',
  });
  assert.notEqual(direct.mode, 'repeat-reply');
  assert.ok(direct.messages.length > 0);
  assert.equal((await service.handleMessage({ ...base, user_id: 'u3' })).mode, 'observed');
  assert.equal((await service.handleMessage({ ...base, user_id: 'u4' })).mode, 'repeat-reply');
});

test('QQ 只有图片标记但没有图片数据时不会伪造随机龙图', async () => {
  let callCount = 0;
  const chatClient = {
    isConfigured: true,
    async complete() {
      callCount += 1;
      return '没有收到可读取的图片，我只能先根据文字回答。';
    },
  };
  const { service, calls } = createService({ chatClient });
  const result = await service.handleMessage({
    message_id: 'm4',
    message_type: 'private',
    user_id: 'u2',
    text: '图片说明',
    has_image: true,
  });

  assert.equal(result.mode, 'model');
  assert.ok(callCount >= 1);
  assert.equal(result.messages[0].type, 'text');
  assert.match(result.messages[0].text, /没有收到/);
});

test('本地 OCR 结果作为待校对资料进入视觉模型提示词', async () => {
  const prompts = [];
  const { service } = createService({
    imageOcrEnabled: true,
    async imageOcrRecognizer() {
      return ['预算已经批了', '周五复盘'];
    },
    chatClient: {
      isConfigured: true,
      async complete(_history, modelInput) {
        prompts.push(modelInput);
        return '{"description":"聊天记录截图","visual_wordplay":"预算→预言","visible_text":["预算已经批了"],"keywords":[],"scene":"群聊"}';
      },
    },
  });
  const source = new Jimp({ width: 40, height: 40, color: 0xffffffff });
  const base64 = (await source.getBuffer('image/png')).toString('base64');
  const prepared = await prepareImageBlocks({ imageBase64s: [base64] });

  const analysis = await service.analyzeImages(prepared.blocks);

  assert.ok(analysis, '应当返回图片分析结果');
  const promptText = prompts
    .flat()
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n');
  assert.match(promptText, /本地 OCR 候选/);
  assert.match(promptText, /预算已经批了/);
  assert.match(promptText, /周五复盘/);
  // OCR 是资料而非事实来源，提示词必须要求模型对照图片校正。
  assert.match(promptText, /结合原图校对/);
  assert.match(promptText, /不预设它必须是梗/);
  assert.equal(analysis.items[0].visualWordplay, '预算→预言');
});

test('历史图片只保留短期候选，并按 模型选择结果送入视觉请求', async () => {
  let now = 1_000_000;
  const { service } = createService({
    now: () => now,
    contextImageTtlMs: 10_000,
    contextImageMaxItems: 2,
  });
  const png = (await createPng()).toString('base64');
  const prepared = await prepareImageBlocks({ imageBase64s: [png] });
  service.rememberContextImages('group-1', prepared.blocks, {
    items: [{ index: 1, description: '聊天截图', visibleText: ['关键内容'] }],
  }, { from: { name: '群友甲' } });
  const candidates = service.contextImageCandidates('group-1');
  assert.equal(candidates.length, 1);
  assert.match(candidates[0].summary, /聊天截图/);
  const selected = service.contextImageBlocksFor('group-1', {
    contextImageNeeded: 1,
    contextImageIndexes: [1],
  }, candidates);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].block.type, 'image_url');
  now += 61_000;
  assert.deepEqual(service.contextImageCandidates('group-1'), []);
});

test('图片缓存按发送者与消息保留归属，引用不抢走原图所有者', async () => {
  const { service } = createService();
  const base64 = (await createPng()).toString('base64');
  const blocks = (await prepareImageBlocks({ imageBase64s: [base64] })).blocks;
  for (const user of ['a', 'b']) service.rememberContextImages('group:owners', blocks, null,
    { msgid: user + '-pic', from: { userid: user, name: user } });
  const quoted = (await prepareImageBlocks({ quotedImageBase64s: [base64] })).blocks;
  service.rememberContextImages('group:owners', quoted, null, { msgid: 'c-quote', from: { userid: 'c' },
    quote: { msgid: 'a-pic', from: { userid: 'a', name: 'a' } } });
  assert.deepEqual(service.contextImageCandidates('group:owners').map(c => c.senderUserId), ['a', 'b']);
  const own = service.contextImageCandidatesForTurn('group:owners', { speakerUserId: 'a', currentText: '刚才那张图怎么看' });
  assert.deepEqual(own.map(c => c.senderUserId), ['a', 'b']);
  assert.deepEqual(service.contextImageCandidatesForTurn('group:owners', {
    speakerUserId: 'a', currentText: '这张图怎么看', quotedMessageId: 'b-pic', quotedUserId: 'b',
  }).map(c => c.senderUserId), ['b']);
});

for (const official of [false, true]) test(`${official ? '官方' : 'NapCat'} 多人交错发图后单点提问优先自己的原图`, async () => {
  const own = (await createPng(32, 32, 0xff0000ff)).toString('base64');
  const other = (await createPng(32, 32, 0x0000ffff)).toString('base64');
  const calls = [];
  const { service } = createService({ chatClient: { isConfigured: true, async complete(history, input, options) {
    calls.push({ input, options });
    if (options.usageSource === 'reply-image-relevance') return '{"ids":[0]}';
    return '这是你自己发的红色图片。';
  } } });
  const group = official ? 'qqofficial:1903660238:group:interleaved' : 'interleaved';
  for (const [user, image] of [['asker', own], ['other', other]]) {
    service.rememberContextImages('group:' + group, (await prepareImageBlocks({ imageBase64s: [image] })).blocks,
      null, { msgid: user + '-pic', from: { userid: user, name: user } });
  }
  await service.handleMessage({ message_type: 'group', group_id: group, user_id: 'asker', sender_name: 'asker',
    bot_user_id: 'bot', mentions: [{ user_id: 'bot' }], message_id: 'question', text: '这张图怎么看',
    // Simulate an old bridge that only supplied the intervening user's image.
    recent_group_context: official ? undefined : { group_id: group, messages: [{ message_id: 'other-pic', user_id: 'other', sender_name: 'other', text: '[图片]' }],
      images: [{ message_id: 'other-pic', base64: other }] } });
  const final = calls.at(-1).input;
  assert.ok(final.some(b => b.type === 'image_url' && b.image_url.url.endsWith(own)));
  assert.ok(!final.some(b => b.type === 'image_url' && b.image_url.url.endsWith(other)));
  assert.match(final.filter(b => b.type === 'text').map(b => b.text).join('\n'), /当前提问人自己的图片/);
});

test('历史图片提供有来源的候选，不以关键词决定取舍', async () => {
  const { service } = createService();
  const png = (await createPng()).toString('base64');
  const prepared = await prepareImageBlocks({ imageBase64s: [png] });
  service.rememberContextImages('group-1', prepared.blocks, {
    items: [{ index: 1, description: '黄色糊图' }],
  }, { from: { userid: 'image-owner', name: '咲咲' } });

  assert.equal(service.contextImageCandidatesForTurn('group-1', {
    speakerUserId: 'another-member',
    speakerName: '群管',
    currentText: '烧鸡',
  }).length, 1);

  assert.equal(service.contextImageCandidatesForTurn('group-1', {
    speakerUserId: 'image-owner',
    speakerName: '已经改名的群友',
    currentText: '烧鸡',
  }).length, 1);

  assert.equal(service.contextImageCandidatesForTurn('group-1', {
    speakerUserId: 'another-member',
    speakerName: '群管',
    currentText: '刚才那张图什么意思',
  }).length, 1);

  assert.equal(service.contextImageCandidatesForTurn('group-1', {
    speakerUserId: 'another-member',
    speakerName: '群管',
    currentText: '你怎么看',
  }).length, 1);
});

test('无引用的看图纠错补回本人最近原图，不误用别人的图或过期图', async () => {
  for (const scenario of [
    { owner: 'speaker', age: 60_000, text: '你是阳痿吗？看不到奈奈和大腿', expected: true },
    { owner: 'other', age: 60_000, text: '看不到大腿吗', expected: false },
    { owner: 'speaker', age: 180_000, text: '看不到大腿吗', expected: false },
    { owner: 'speaker', age: 60_000, text: '今天吃什么', expected: false },
  ]) {
    let now = 1_000_000;
    const calls = [];
    const { service } = createService({ now: () => now, chatClient: {
      isConfigured: true, async complete(_h, input, options) {
        calls.push({ input, options });
        if (options.usageSource === 'reply-image-relevance') return JSON.stringify({ ids: scenario.expected ? [0] : [] });
        return '画面要整体看，不能只挑一处。';
      },
    } });
    const prepared = await prepareImageBlocks({ imageBase64s: [(await createPng()).toString('base64')] });
    service.rememberContextImages('group:g1', prepared.blocks, {
      items: [{ index: 1, description: '人物插画' }],
    }, { from: { userid: scenario.owner } });
    now += scenario.age;
    const message = buildQqCompatibleMessage(normalizeQqPayload({
      message_type: 'group', group_id: 'g1', user_id: 'speaker', text: scenario.text,
      bot_user_id: 'bot', mentions: [{ user_id: 'bot' }],
    }));
    await service.replyConversation(message, scenario.text, '群友', { directBotMention: true });
    const images = calls.filter(c => c.options.usageSource !== 'reply-image-relevance').flatMap(c => Array.isArray(c.input) ? c.input : []).filter(b => b.type === 'image_url');
    assert.equal(images.length > 0, scenario.expected, JSON.stringify(scenario));
  }
});

test('无图消息不会把上一位群友的图片带进最终回复材料', async () => {
  const calls = [];
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete(_history, modelInput, options) {
        calls.push({ modelInput, options });
        if (options.usageSource === 'reply-image-relevance') return '{"ids":[]}';
        return '烧鸡就烧鸡，别拿上个人的图往我这儿安。';
      },
    },
  });
  const png = (await createPng()).toString('base64');
  const prepared = await prepareImageBlocks({ imageBase64s: [png] });
  service.rememberContextImages('group:g1', prepared.blocks, {
    items: [{ index: 1, description: '上一位群友发的黄色糊图' }],
  }, { from: { userid: 'image-owner', name: '咲咲' } });

  const message = buildQqCompatibleMessage(normalizeQqPayload({
    message_id: 'context-scope-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'another-member',
    sender_name: '群管',
    text: '@龙玉涛AI 烧鸡',
    bot_user_id: 'bot-qq',
    mentions: [{ user_id: 'bot-qq', name: '龙玉涛AI' }],
  }));
  await service.replyConversation(message, '烧鸡', '群管', {
    directBotMention: true,
  });

  assert.ok(calls.length >= 1);
  assert.doesNotMatch(calls.at(-1).modelInput, /模型选中的历史上下文图片|上一位群友发的黄色糊图/u);
});

test('画作赏析使用主体关系取证，不复用通用图片缓存', async () => {
  const prompts = [];
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete(_history, modelInput) {
        prompts.push(modelInput);
        return JSON.stringify({
          description: '奶蛙群体挤在墙下，另一只坐在墙顶',
          subject: '奶蛙',
          composition: '下方群体与墙顶单体形成上下对照',
          relationship: '群体向前挤，墙顶个体停留旁观',
          interpretation: '脱队者也被自己的位置困住',
          confidence: 'high',
          visible_text: [], keywords: ['奶蛙'], scene: '厚涂画面',
          search_queries: [], source_candidates: [],
        });
      },
    },
  });
  const png = (await createPng()).toString('base64');
  const blocks = (await prepareImageBlocks({ imageBase64s: [png] })).blocks;
  const analysis = await service.analyzeImages(blocks, '赏析一下这幅奶蛙画', '', { artAppraisal: true });
  assert.equal(analysis.items[0].subject, '奶蛙');
  assert.equal(analysis.items[0].relationship, '群体向前挤，墙顶个体停留旁观');
  assert.match(prompts[0].find((block) => block?.type === 'text').text, /奶蛙画/);
  assert.match(prompts[0].find((block) => block?.type === 'text').text, /任何图片类型都可以提供线索/);
});

test('本地 OCR 不可用时退回纯视觉识别且不影响回复', async () => {
  const { service } = createService({
    imageOcrEnabled: true,
    async imageOcrRecognizer() {
      throw new Error('无法执行 OCR：spawn tesseract ENOENT');
    },
    chatClient: {
      isConfigured: true,
      async complete() {
        return '{"description":"一张图","visible_text":[],"keywords":[],"scene":"未知"}';
      },
    },
  });
  const source = new Jimp({ width: 40, height: 40, color: 0xffffffff });
  const base64 = (await source.getBuffer('image/png')).toString('base64');
  const prepared = await prepareImageBlocks({ imageBase64s: [base64] });

  const analysis = await service.analyzeImages(prepared.blocks);

  assert.ok(analysis, 'OCR 失败不应影响图片分析');
  assert.match(analysis.description, /一张图/);
});

test('面积超模型像素预算的截图会切片，每片按原分辨率进入模型', () => {
  // 1080×4000 单边都没到 8192，旧逻辑整张送出后会被压到 0.625 倍。
  const width = 1_080;
  const height = 4_000;
  assert.ok(width <= MAX_IMAGE_SIDE_PIXELS && height <= MAX_IMAGE_SIDE_PIXELS);
  assert.ok(modelDownscaleRatio(width, height) < PRECISION_TILE_MIN_SCALE);

  const regions = calculateImageTileRegions(width, height);
  assert.ok(regions.length > 1, `应当切片，实际 ${regions.length} 片`);
  for (const region of regions) {
    assert.equal(modelDownscaleRatio(region.width, region.height), 1);
  }
  for (let index = 1; index < regions.length; index += 1) {
    const overlap = regions[index - 1].y + regions[index - 1].height - regions[index].y;
    assert.ok(overlap >= IMAGE_TILE_OVERLAP, `第 ${index + 1} 片重叠仅 ${overlap}px`);
  }
});

test('超长截图片数封顶后仍优于整张送出的缩放系数', () => {
  const width = 1_080;
  const height = 20_000;
  const regions = calculateImageTileRegions(width, height);
  const wholeImageRatio = modelDownscaleRatio(width, height);
  const tileRatio = modelDownscaleRatio(regions[0].width, regions[0].height);

  assert.ok(regions.length <= 8, `片数应封顶，实际 ${regions.length} 片`);
  assert.ok(
    tileRatio > wholeImageRatio * 2,
    `每片 ${tileRatio.toFixed(3)} 应显著优于整张 ${wholeImageRatio.toFixed(3)}`,
  );
});

test('尺寸在预算内的截图不会被切片', () => {
  const regions = calculateImageTileRegions(1_080, 1_920);
  assert.equal(regions.length, 1);
});

test('面积超预算的截图不会走原样透传，实际送出的是多张切片', async () => {
  // 回归用例：单边都在 8192 以内的长截图曾被前置的“原样透传”分支直接返回，
  // 精度切片完全没有生效。断言必须穿过 prepareImageBlocks，只测区域计算
  // 函数是发现不了的。
  const width = 1_080;
  const height = 4_000;
  const source = new Jimp({ width, height, color: 0xffffffff });
  const base64 = (await source.getBuffer('image/jpeg')).toString('base64');

  const prepared = await prepareImageBlocks({ imageBase64s: [base64] });
  const imageBlocks = prepared.blocks.filter((block) => block.type === 'image_url');

  assert.ok(
    imageBlocks.length > 1,
    `应当送出多张切片，实际 ${imageBlocks.length} 张`,
  );
  assert.match(prepared.notice, /切成/);
  for (const block of imageBlocks) {
    const tile = await Jimp.read(
      Buffer.from(block.image_url.url.split(',')[1], 'base64'),
    );
    assert.equal(modelDownscaleRatio(tile.bitmap.width, tile.bitmap.height), 1);
  }
});

test('长图切片尺寸受模型限制且相邻切片保留重叠内容', async () => {
  const width = 96;
  const height = IMAGE_TILE_CORE_SIZE * 2 + 900;
  const regions = calculateImageTileRegions(width, height);

  assert.equal(regions.length, 3);
  assert.ok(regions.every((region) => (
    region.width <= MAX_IMAGE_SIDE_PIXELS
      && region.height <= MAX_IMAGE_SIDE_PIXELS
  )));
  for (let index = 1; index < regions.length; index += 1) {
    const previous = regions[index - 1];
    const current = regions[index];
    const overlap = previous.y + previous.height - current.y;
    assert.ok(
      overlap >= IMAGE_TILE_OVERLAP,
      `第 ${index}、${index + 1} 片重叠仅 ${overlap}px`,
    );
  }

  const source = new Jimp({ width, height, color: 0xffffffff });
  // Put conspicuous text-like bands inside each overlap.  If a future change
  // reverts to hard cuts, at least one neighboring tile will lose the band.
  for (const region of regions.slice(1)) {
    const y = region.y + Math.floor(IMAGE_TILE_OVERLAP / 2);
    for (let row = y; row < y + 24; row += 1) {
      for (let x = 0; x < width; x += 1) source.setPixelColor(0x000000ff, x, row);
    }
  }
  const prepared = await prepareImageBlocks({
    imageBase64s: [(await source.getBuffer('image/png')).toString('base64')],
  });
  const imageBlocks = prepared.blocks.filter((block) => block.type === 'image_url');
  const labels = prepared.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text);

  assert.equal(imageBlocks.length, regions.length);
  assert.deepEqual(labels, [
    '当前消息图片 1（长图切片 1/3）',
    '当前消息图片 1（长图切片 2/3）',
    '当前消息图片 1（长图切片 3/3）',
  ]);
  const decodedTiles = [];
  for (const [index, block] of imageBlocks.entries()) {
    const tile = await Jimp.read(Buffer.from(block.image_url.url.split(',')[1], 'base64'));
    assert.equal(tile.bitmap.width, regions[index].width);
    assert.equal(tile.bitmap.height, regions[index].height);
    decodedTiles.push(tile);
  }
  for (let index = 1; index < regions.length; index += 1) {
    const globalY = regions[index].y + Math.floor(IMAGE_TILE_OVERLAP / 2) + 8;
    const previousY = globalY - regions[index - 1].y;
    const currentY = globalY - regions[index].y;
    assert.ok(decodedTiles[index - 1].getPixelColor(8, previousY) < 0x404040ff);
    assert.ok(decodedTiles[index].getPixelColor(8, currentY) < 0x404040ff);
  }
});

test('QQ 图片会以视觉消息进入模型，并用 OCR 结果选择契合龙图', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  const matchedSha = 'f'.repeat(64);
  const chatClient = {
    isConfigured: true,
    model: 'deepseek-v4-flash-vision-exp',
    async complete(history, modelInput, options) {
      calls.push({ history, modelInput, options });
      return calls.length === 1
        ? '{"description":"一张吐槽截图","visible_text":["原神"],"keywords":["原神"],"scene":"吐槽"}'
        : '图片里是原神梗，确实抽象得像你。';
    },
  };
  const picked = [];
  const { service } = createService({
    chatClient,
    longtuLibrary: {
      listAliases: () => [{ alias: '原神', sha256: matchedSha, source: 'ocr' }],
    },
    memeStore: {
      async pickBySha(sha256) {
        picked.push(sha256);
        return createMeme('yuan-shen-vision.png');
      },
      async pick() {
        throw new Error('OCR 命中时不应回退随机龙图');
      },
    },
  });

  const result = await service.handleMessage({
    message_id: 'vision-image-1',
    message_type: 'private',
    user_id: 'vision-user',
    text: '看看这张图',
    image_base64: png,
  });

  assert.equal(result.mode, 'model');
  assert.deepEqual(picked, [matchedSha]);
  assert.ok(Array.isArray(calls[0].modelInput));
  assert.equal(calls[0].modelInput.find((part) => part.type === 'image_url')
    ?.image_url.detail, 'original');
  assert.equal(calls[0].options.usageSource, 'image-understanding');
  assert.ok(Array.isArray(calls[1].modelInput));
  assert.match(JSON.stringify(calls[1].modelInput), /图片可见文字：原神/);
  assert.equal(calls[1].modelInput.filter(b => b.type === 'image_url').length, 1);
  assert.deepEqual(result.messages.map((message) => message.type), ['text', 'image']);
});

test('多张图片视觉分析会保留逐图顺序并附带整体总结', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  const chatClient = {
    isConfigured: true,
    model: 'deepseek-v4-flash-vision-exp',
    async complete(history, modelInput, options) {
      calls.push({ history, modelInput, options });
      if (calls.length === 1) {
        return JSON.stringify({
          description: '第一张：甲',
          visible_text: ['甲'],
          keywords: ['一'],
          scene: '上',
        });
      }
      if (calls.length === 2) {
        return JSON.stringify({
          description: '第二张：乙',
          visible_text: ['乙'],
          keywords: ['二'],
          scene: '下',
        });
      }
      return '按顺序总结完成。';
    },
  };
  const { service } = createService({ chatClient });

  const result = await service.handleMessage({
    message_id: 'vision-ordered-1',
    message_type: 'private',
    user_id: 'vision-ordered-user',
    text: '按顺序总结这两张图',
    image_base64s: [png, png],
  });

  assert.equal(result.mode, 'model');
  assert.match(calls[0].modelInput[0].text, /第 1 张图片/);
  assert.match(calls[1].modelInput[0].text, /第 2 张图片/);
  assert.equal(calls[0].modelInput.filter((part) => part.type === 'image_url').length, 1);
  assert.equal(calls[1].modelInput.filter((part) => part.type === 'image_url').length, 1);
  const finalModelInput = JSON.stringify(calls[2].modelInput);
  assert.match(finalModelInput, /第1张图片：/);
  assert.match(finalModelInput, /第2张图片：/);
  assert.ok(finalModelInput.indexOf('第1张图片：')
    < finalModelInput.indexOf('第2张图片：'));
  assert.doesNotMatch(finalModelInput, /回复时必须按照第 1 张到最后一张/);
  assert.match(calls[2].options.additionalSystemPrompt, /当前原话、原图、引用和相关前文/);
  assert.equal(calls[2].modelInput.filter(b => b.type === 'image_url').length, 2);
});

test('图片默认按识别出的具体线索联网，无需用户额外要求搜索', async () => {
  const png = (await createPng()).toString('base64');
  let searchCalls = 0;
  const webSearch = {
    async search() {
      searchCalls += 1;
      return {
        context: '联网背景资料',
        query: '图片背景',
        resultCount: 1,
        results: [],
        endpoint: 'https://example.com/search',
      };
    },
  };
  const queries = [];
  const originalSearch = webSearch.search;
  webSearch.search = async (query) => { queries.push(query); return originalSearch(); };
  const chatClient = { isConfigured: true, async complete(_history, _input, options) {
    return options.usageSource === 'image-understanding'
      ? JSON.stringify({ description: '标准越统一反而越多的漫画', visible_text: ['14 competing standards'], keywords: ['xkcd'], search_queries: ['xkcd Standards 927'] })
      : '这是在讽刺重复造标准，你这蠢货又准备发明第十五套了。';
  } };
  const first = createService({ webSearch, webSearchEnabled: true, chatClient });
  await first.service.handleMessage({
    message_id: 'vision-no-search',
    message_type: 'private',
    user_id: 'vision-search-user',
    text: '总结这张图片的内容',
    image_base64s: [png],
  });
  assert.equal(searchCalls, 1);
  assert.match(queries[0], /xkcd Standards 927/);
  assert.doesNotMatch(queries[0], /总结这张图片|vision-search-user/);

  const second = createService({ webSearch, webSearchEnabled: true, chatClient });
  await second.service.handleMessage({
    message_id: 'vision-with-search',
    message_type: 'private',
    user_id: 'vision-search-user',
    text: '先读图，再联网核实这是什么新闻并解释背景',
    image_base64s: [png],
  });
  assert.equal(searchCalls, 2);
  assert.equal(queries[1], 'xkcd Standards 927');
});

test('引用 Bot 自己的表情包只保留文字；用户新图和引用真人图片仍走视觉', async () => {
  const png = (await createPng()).toString('base64');
  const base = { message_type: 'private', user_id: 'user', bot_user_id: 'bot',
    quoted_user_id: 'bot', quoted_text: '这是机器人刚刚的回答',
    quoted_image_base64: png, has_image: true, text: '你刚刚这句为什么这么说' };
  const own = normalizeQqPayload(base);
  assert.equal(own.quotedText, base.quoted_text);
  assert.equal(own.hasImage, false);
  assert.deepEqual((await prepareImageBlocks(own)).blocks, []);
  const calls = [];
  const { service } = createService({ chatClient: { isConfigured: true,
    async complete(_history, input, options) {
      calls.push({ input, options });
      return '我在接你刚才的话，你这蠢货别自己换了问题。';
    } } });
  await service.handleMessage(base);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(call => call.options.usageSource !== 'image-understanding'));
  assert.match(String(calls[0].input), /机器人刚刚的回答/);
  assert.doesNotMatch(String(calls[0].input), /图片理解结果|没有收到可用的图片/);
  const current = await prepareImageBlocks(normalizeQqPayload({ ...base, image_base64: png }));
  assert.equal(current.imageCount, 1);
  assert.equal(current.blocks[0].text, '当前消息图片 1');
  const human = await prepareImageBlocks(normalizeQqPayload({ ...base, quoted_user_id: 'human' }));
  assert.equal(human.imageCount, 1);
  const management = normalizeQqPayload({ ...base, text: '/del' });
  assert.equal(management.quotedImageBase64, png, '引用 Bot 的图库管理仍可读取图片字节');
});

test('引用 Bot 发送的普通分享卡会保留图片；明确的龙图 sub_type=1 仍过滤', async () => {
  const png = (await createPng()).toString('base64');
  const regular = normalizeQqPayload({
    message_type: 'private', user_id: 'user', bot_user_id: 'bot',
    quoted_user_id: 'bot', quoted_text: '这是机器人刚刚发的分享卡',
    quoted_image_base64s: [png], quoted_image_sub_types: ['0'],
    has_image: true, text: '解释一下你刚刚发的图',
  });
  assert.deepEqual(regular.quotedImageBase64s, [png]);
  assert.equal(regular.hasImage, true);
  const prepared = await prepareImageBlocks(regular);
  assert.equal(prepared.imageCount, 1);
  assert.match(prepared.blocks[0].text, /引用消息图片 1/);

  const sticker = normalizeQqPayload({
    message_type: 'private', user_id: 'user', bot_user_id: 'bot',
    quoted_user_id: 'bot', quoted_text: '这是机器人刚刚发的龙图',
    quoted_image_base64s: [png], quoted_image_sub_types: ['1'],
    has_image: true, text: '你刚刚发的表情是什么意思',
  });
  assert.deepEqual(sticker.quotedImageBase64s, []);
  assert.equal(sticker.hasImage, false);
});

test('引用图片与当前图片共享资源预算，不按提问措辞裁掉附件', async () => {
  const png = (await createPng()).toString('base64');
  for (const text of ['如何评价？', '逐张识别这组图', '嗯？']) {
    const payload = normalizeQqPayload({ message_type: 'private', user_id: 'quote-user',
      text, quoted_image_base64s: [png, png, png, png] });
    assert.equal(payload.quotedImageBase64s.length, 4);
    assert.equal(payload.imageInputNotice, '');
  }
  for (const key of ['image_base64s', 'quoted_image_base64s']) {
    const payload = normalizeQqPayload({ message_type: 'private', user_id: 'quote-user',
      text: '如何评价？', [key]: Array(25).fill(png) });
    assert.equal(payload.imageBase64s.length + payload.quotedImageBase64s.length, 24);
    assert.match(payload.imageInputNotice, /收到 25 张图片.*仅接收 24 张/);
  }
});

test('同一张引用图片在同一服务实例内复用视觉摘要，不重复调用模型', async () => {
  const png = (await createPng()).toString('base64');
  let imageCalls = 0;
  const { service } = createService({ chatClient: {
    isConfigured: true,
    async complete(_history, input, options) {
      if (options.usageSource === 'image-understanding') imageCalls += 1;
      return '{"description":"一张包含明确正文的截图","visible_text":["正文内容"],"keywords":["正文"],"scene":"截图","search_queries":[],"source_candidates":[]}';
    },
  } });
  const blocks = (await prepareImageBlocks({ imageBase64s: [png] })).blocks;
  await service.analyzeImages(blocks, '解释这张图');
  await service.analyzeImages(blocks, '解释这张图');
  assert.equal(imageCalls, 1);
});

test('明确查原帖时用截图正文和引用文字补检索，不把视觉读取当成回答', async () => {
  const png = (await createPng()).toString('base64');
  const queries = [];
  const webSearch = {
    async search(query) {
      queries.push(query);
      return {
        context: '找到原帖及对应回复',
        query,
        resultCount: 1,
        results: [],
        endpoint: 'https://example.com/search',
      };
    },
  };
  const calls = [];
  const { service } = createService({
    webSearch,
    webSearchEnabled: true,
    chatClient: {
      isConfigured: true,
      async complete(_history, input, options) {
        calls.push({ input, options });
        if (options.usageSource === 'image-understanding') {
          return JSON.stringify({
            description: '知乎问题截图及一条回答',
            visible_text: ['如何看待哔哩哔哩推出的大会员服务？', '今天我一直在看大家的意见，做一个集中回复'],
            keywords: ['知乎 大会员'],
            search_queries: ['如何看待哔哩哔哩推出的大会员服务 来源'],
          });
        }
        return '找到了。叔叔那条回复就在原帖下面，核心是集中回应用户意见。';
      },
    },
  });
  const result = await service.handleMessage({
    message_type: 'private',
    user_id: 'quote-search-user',
    text: '你能找下原帖，再看看叔叔的回复内容吗？',
    quoted_text: '引用的截图内容',
    quoted_image_base64: png,
    has_image: true,
  });
  assert.equal(queries.length, 1);
  assert.match(queries[0], /如何看待哔哩哔哩推出的大会员服务/);
  assert.match(queries[0], /来源|含义/);
  assert.match(result.messages[0].text, /找到了/);
  assert.equal(calls.filter((call) => call.options.usageSource === 'image-understanding').length, 1);
  const finalCall = calls.find((call) => call.options.usageSource !== 'image-understanding');
  assert.ok(Array.isArray(finalCall.input));
  assert.equal(finalCall.input.filter(b => b.type === 'image_url').length, 1);
});

test('明确 @ 图片时最终回答保留原图，避免 OCR/截图文字误导视觉结论', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete(history, input, options) {
        calls.push({ history, input, options });
        if (options.usageSource === 'image-understanding') {
          return JSON.stringify({
            description: '截图文字称它是奶龙，但画面主体需要独立核对',
            visual_subject: '黄色恐龙形象，视觉身份未确认',
            visual_confidence: 'low',
            text_claims: ['这个瘦巴巴的奶龙出自什么动漫啊？'],
            visible_text: ['这个瘦巴巴的奶龙出自什么动漫啊？'],
            keywords: ['角色出处'],
            scene: '评论截图',
            search_queries: [],
            source_candidates: [],
          });
        }
        return '先按画面核对，截图里的称呼不能直接当答案。';
      },
    },
  });
  const blocks = (await prepareImageBlocks({ imageBase64s: [png] })).blocks;
  const result = await service.replyConversation(
    {
      chattype: 'group',
      chatid: 'vision-direct-group',
      from: { userid: 'vision-user', name: '提问者' },
      text: { content: '这张图到底是什么' },
    },
    '这张图到底是什么',
    '提问者',
    { imageBlocks: blocks, directBotMention: true },
  );
  assert.equal(result.mode, 'model');
  const finalCall = calls.find((call) => call.options.usageSource === 'conversation-reply');
  assert.ok(finalCall);
  assert.ok(Array.isArray(finalCall.input));
  assert.equal(
    finalCall.input.filter((part) => part.type === 'image_url').length,
    1,
  );
  assert.match(finalCall.options.additionalSystemPrompt, /原图里的文字也是重要内容/);
  assert.match(finalCall.options.additionalSystemPrompt, /图片摘要、历史机器人回答、梗候选和检索结果都可能误读/);
});

test('指定大型群的被动主动插话不联网，明确引用仍允许检索', async () => {
  let searches = 0;
  const { service } = createService({
    webSearchEnabled: true,
    passiveSearchDisabledGroups: new Set(['298818522']),
    webSearch: { async search() { searches += 1; return { context: 'x', resultCount: 1 }; } },
    chatClient: { isConfigured: true, async complete() { return '先接住这句，再补一点。'; } },
  });
  const message = {
    chattype: 'group', chatid: '298818522', from: { userid: 'u', name: '群友' },
    text: { content: '评价一下这个说法' },
  };
  const result = await service.replyConversation(message, '评价一下这个说法', '群友', {
    activeReply: true,
    activeReplyPriority: 'may',
  });
  assert.equal(result.mode, 'model');
  assert.equal(searches, 0);
  // The ingress flag is not part of the policy decision: an unaddressed
  // message in this group must stay offline even when activeReply is absent.
  await service.replyConversation(message, '查一下这个说法', '群友');
  assert.equal(searches, 0);
  const quoted = { ...message, quote: { msgtype: 'text', text: { content: '原帖内容' } } };
  await service.replyConversation(quoted, '找下原帖', '群友', {
    activeReply: true,
    activeReplyPriority: 'must',
    directBotMention: true,
  });
  assert.equal(searches, 1, '明确引用请求仍应保留普通联网资格');
});

test('合并转发图片会和普通图片一起进入视觉链路', async () => {
  const png = (await createPng()).toString('base64');
  const payload = normalizeQqPayload({
    message_type: 'private',
    user_id: 'forward-image-user',
    text: '读一下转发里的图',
    image_base64s: [png],
    forward_image_base64s: [png],
    quoted_forward_image_base64s: [png],
  });

  assert.equal(payload.hasImage, true);
  assert.equal(payload.imageBase64s.length, 1);
  assert.equal(payload.forwardImageBase64s.length, 1);
  assert.equal(payload.quotedForwardImageBase64s.length, 1);
  const prepared = await prepareImageBlocks(payload);
  assert.deepEqual(
    prepared.blocks.filter((block) => block.type === 'text').map((block) => block.text),
    ['当前消息图片 1', '合并转发图片 1', '引用合并转发图片 1'],
  );
  assert.equal(
    prepared.blocks.filter((block) => block.type === 'image_url').length,
    3,
  );
});

test('32 条合并转发中的 19 张图片全部提取并与原文一起汇总，受控并发保留来源顺序', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  let active = 0;
  let peak = 0;
  let searched = false;
  const { service } = createService({
    webSearchEnabled: true,
    webSearch: { async search() { searched = true; throw new Error('不应搜索私聊记录'); } },
    chatClient: {
      isConfigured: true,
      async complete(_history, input, options) {
        calls.push({ input, options });
        if (options.usageSource === 'image-understanding') {
          const index = Number(input[0].text.match(/第 (\d+) 张图片/u)[1]);
          active += 1; peak = Math.max(peak, active);
          await new Promise(resolve => setTimeout(resolve, index % 3));
          active -= 1;
          return JSON.stringify({ description: `讨论事项${index}`, visible_text: [`图内正文${index}`], search_queries: [] });
        }
        return '记录讨论了多个方案及各方反应，最后决定周五执行。蠢货，别把分类标签当作全部内容。';
      },
    },
  });
  const record = ['原帖内容', ...Array.from({ length: 19 }, (_, i) => `甲：分类${i + 1} [图片#${i + 1}]`), '最后结论：周五执行，nm$l 是转发中的原话'];
  const result = await service.handleMessage({
    message_type: 'private', user_id: 'record-user', text: '总结下聊天记录的内容',
    forwarded_text: record.join('\n'), forward_image_base64s: Array(19).fill(png),
  });
  assert.equal(calls.filter(c => c.options.usageSource === 'image-understanding').length, 19);
  assert.equal(peak, 3);
  assert.equal(searched, false);
  const final = calls.find(c => c.options.usageSource === 'conversation-reply');
  assert.ok(final, '转发中的攻击词不应该覆盖用户的总结请求');
  assert.match(JSON.stringify(final.input), /图内正文19/);
  assert.match(JSON.stringify(final.input), /最后结论：周五执行/);
  assert.match(JSON.stringify(final.input), /图片来源：合并转发图片 19/);
  assert.ok(JSON.stringify(final.input).indexOf('图内正文1') < JSON.stringify(final.input).indexOf('图内正文19'));
  assert.match(final.options.additionalSystemPrompt, /总结用户提供的聊天记录/);
  assert.match(result.messages[0].text, /周五执行/);
});

test('引用聊天记录无需特定关键词，也会读完图片并按记录顺序交给回复模型', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete(_history, input, options) {
        calls.push({ input, options });
        if (options.usageSource === 'image-understanding') {
          const index = Number(input[0].text.match(/第 (\d+) 张图片/u)[1]);
          return JSON.stringify({ description: `事项${index}`, visible_text: [`记录正文${index}结束`], search_queries: [] });
        }
        return '最后一张提到了周五执行。';
      },
    },
  });
  const result = await service.handleMessage({
    message_type: 'private', user_id: 'quoted-record-user', text: '看看这个',
    quoted_forwarded_text: Array.from({ length: 19 }, (_, i) => `甲：[图片#${i + 1}]`).join('\n'),
    quoted_forward_image_base64s: Array(19).fill(png),
  });
  assert.equal(calls.filter(call => call.options.usageSource === 'image-understanding').length, 19);
  const final = calls.find(call => call.options.usageSource === 'conversation-reply');
  assert.ok(final);
  const finalText = Array.isArray(final.input)
    ? final.input.filter(block => block.type === 'text').map(block => block.text).join('\n')
    : final.input;
  let previousPosition = -1;
  for (let index = 1; index <= 19; index += 1) {
    const position = finalText.indexOf(`记录正文${index}结束`);
    assert.ok(position > previousPosition, `第 ${index} 张图片正文应按顺序进入最终回复上下文`);
    assert.ok(finalText.includes(`图片来源：引用合并转发图片 ${index}`));
    previousPosition = position;
  }
  assert.match(result.messages[0].text, /周五执行/);
});

test('引用转发记录的图片保留引用来源，超出图片预算时明确提示不完整', async () => {
  const png = (await createPng()).toString('base64');
  const payload = normalizeQqPayload({
    message_type: 'private', user_id: 'quote-user', text: '看看这个',
    quoted_forwarded_text: '甲：[图片#1]\n乙：最后的内容',
    quoted_forward_image_base64s: Array(25).fill(png),
  });
  const prepared = await prepareImageBlocks(payload);
  assert.equal(prepared.imageCount, 24);
  assert.match(prepared.notice, /不能将本轮结果视为全部图片的完整总结/);
  assert.equal(prepared.blocks[0].text, '引用合并转发图片 1');
});

test('单张图片被上游拒绝时会隔离该图并继续读取其余图片', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  const chatClient = {
    isConfigured: true,
    model: 'deepseek-v4-flash-vision-exp',
    async complete(history, modelInput, options) {
      calls.push({ history, modelInput, options });
      const imageCount = Array.isArray(modelInput)
        ? modelInput.filter((part) => part.type === 'image_url').length
        : 0;
      if (imageCount >= 2) {
        throw new Error(
          '大模型请求失败（HTTP 400）：.messages[1].image[1]: You have uploaded an unsupported image',
        );
      }
      return '两张图里有一张无法解析，但剩下这张我看到了。';
    },
  };
  const { service } = createService({ chatClient });

  const result = await service.handleMessage({
    message_type: 'private',
    user_id: 'vision-retry-user',
    text: '分别看看这两张图',
    image_base64s: [png, png],
  });

  assert.equal(result.mode, 'model');
  const successfulImageCall = calls.findLast((call) => (
    Array.isArray(call.modelInput)
    && call.modelInput.some((part) => part.type === 'image_url')
  ));
  assert.ok(successfulImageCall);
  assert.equal(
    successfulImageCall.modelInput.filter((part) => part.type === 'image_url').length,
    1,
  );
});

test('上游拒绝一张可解码图片时会先转成标准 JPEG 并保留整批图片', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  const chatClient = {
    isConfigured: true,
    model: 'deepseek-v4-flash-vision-exp',
    async complete(history, modelInput, options) {
      calls.push({ history, modelInput, options });
      const imageBlocks = Array.isArray(modelInput)
        ? modelInput.filter((part) => part.type === 'image_url')
        : [];
      if (imageBlocks[0]?.image_url?.url.startsWith('data:image/png;')) {
        throw new Error(
          '大模型请求失败（HTTP 400）：.messages[1].image[0]: You have uploaded an unsupported image',
        );
      }
      return '图片读取成功。';
    },
  };
  const { service } = createService({ chatClient });

  const result = await service.handleMessage({
    message_type: 'private',
    user_id: 'vision-reencode-user',
    text: '看看这张图',
    image_base64s: [png],
  });

  assert.equal(result.mode, 'model');
  const successfulImageCall = calls.findLast((call) => (
    Array.isArray(call.modelInput)
    && call.modelInput.filter((part) => part.type === 'image_url').length === 1
    && call.modelInput.some((part) => (
      part.type === 'image_url'
      && part.image_url.url.startsWith('data:image/jpeg;')
    ))
  ));
  assert.ok(successfulImageCall);
});

test('QQ 重复消息 ID 不会重复调用模型或发图', async () => {
  const { service, calls } = createService();
  const input = {
    message_id: 'same-message',
    message_type: 'private',
    user_id: 'u3',
    text: '你好',
    has_image: false,
  };

  const first = await service.handleMessage(input);
  const duplicate = await service.handleMessage(input);

  assert.equal(first.mode, 'model');
  assert.deepEqual(duplicate, { mode: 'duplicate', messages: [] });
  assert.equal(calls.length, 1);
});

test('QQ 普通回复会读取长期摘要并在回答后调度新的滚动摘要', async () => {
  const modelCalls = [];
  let scheduled;
  const conversationStore = {
    runExclusive: (conversationId, task) => task(),
    get: () => [],
    getSummary: () => '用户喜欢蓝色。',
    appendExchange() {},
    scheduleSummary(conversationId, summarizer) {
      scheduled = { conversationId, summarizer };
      return Promise.resolve(false);
    },
  };
  const chatClient = {
    isConfigured: true,
    async complete(history, modelInput, options) {
      modelCalls.push({ history, modelInput, options });
      return options?.systemPrompt
        ? '更新后的长期摘要'
        : '我记得你喜欢蓝色，笨蛋才会转头就忘。';
    },
  };
  const { service } = createService({ chatClient, conversationStore });

  await service.handleMessage({
    message_id: 'memory-1',
    message_type: 'private',
    user_id: 'u-memory',
    text: '你记得我吗',
    has_image: false,
  });

  assert.match(modelCalls[0].options.additionalSystemPrompt, /用户喜欢蓝色/);
  assert.equal(scheduled.conversationId, 'single:u-memory');
  const summary = await scheduled.summarizer({
    previousSummary: '用户喜欢蓝色。',
    messages: [
      { role: 'user', content: '我还喜欢绿色。' },
      { role: 'assistant', content: '记住了。' },
    ],
  });
  assert.equal(summary, '更新后的长期摘要');
  assert.match(modelCalls[1].options.systemPrompt, /QQ 对话长期记忆整理器/);
  assert.match(modelCalls[1].modelInput, /<previous_summary>/);
  assert.match(modelCalls[1].modelInput, /我还喜欢绿色/);
});

test('相关成员画像和越过近期窗口的历史原文会按需注入回答', async () => {
  const conversationStore = {
    recordGroupMember() {},
    getGroupMembers: () => [],
    getGroupMemberAliases: () => ({}),
    getGroupMemberMemories: () => [{
      userId: 'u-memory',
      speakerId: 'abc123',
      name: '小蓝',
      memory: '稳定偏好：喜欢蓝色；平时写前端。',
    }],
    getGroupMemberHistory: () => [{
      content: '当前发言人：小蓝（成员-abc123）\n当前消息：我养了一只猫',
    }],
    runExclusive: (_conversationId, task) => task(),
    get: () => [],
    getSummary: () => '',
    appendExchange() {},
    scheduleSummary: () => Promise.resolve(false),
  };
  const { service, calls } = createService({ conversationStore });
  await service.handleMessage({
    message_id: 'member-memory-1',
    message_type: 'group',
    group_id: 'g-memory',
    user_id: 'u-memory',
    sender_name: '小蓝',
    text: '你还记得我之前说过什么吗',
  });

  assert.match(calls[0].modelInput, /相关群成员的独立持久画像/);
  assert.match(calls[0].modelInput, /喜欢蓝色；平时写前端/);
  assert.match(calls[0].modelInput, /按相关成员定位到的较早群聊原文/);
  assert.match(calls[0].modelInput, /我养了一只猫/);
  assert.match(calls[0].modelInput, /当前消息：你还记得我之前说过什么吗/);
});

test('普通当前话题不注入无关成员旧画像，避免把旧地点食物硬套成新梗', async () => {
  const calls = [];
  const conversationStore = {
    recordGroupMember() {},
    getGroupMemberAliases: () => ({}),
    getGroupMemberMemories: () => [{
      userId: 'u-memory',
      speakerId: 'abc123',
      name: '小蓝',
      memory: '旧梗：总去龙华寺吃素面。',
    }],
    getGroupMemberHistory: () => [],
    runExclusive: (_conversationId, task) => task(),
    get: () => [],
    getSummary: () => '',
    appendExchange() {},
    scheduleSummary: () => Promise.resolve(false),
  };
  const { service } = createService({
    conversationStore,
    chatClient: {
      isConfigured: true,
      async complete(history, modelInput, options) {
        calls.push({ history, modelInput, options });
        return '这事先看眼前的逻辑，别翻旧账。';
      },
    },
  });
  await service.handleMessage({
    message_id: 'member-memory-unrelated-1',
    message_type: 'group',
    group_id: 'g-memory-unrelated',
    user_id: 'u-memory',
    sender_name: '小蓝',
    text: '霸凌杀人犯的儿子怎么处理',
  });

  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].modelInput, /龙华寺|素面|相关群成员的独立持久画像/);
});

test('图片核实和搜索措辞不会误命中成员画像', async () => {
  const calls = [];
  const conversationStore = {
    recordGroupMember() {},
    getGroupMemberAliases: () => ({}),
    getGroupMemberMemories: () => [{
      userId: 'u-search',
      speakerId: 'search-user',
      name: '古希腊掌管驴管的神',
      memory: '反对用 AI 全网搜索普通公司内部员工信息，认为需要核实来源。',
    }],
    getGroupMemberHistory: () => [],
    runExclusive: (_conversationId, task) => task(),
    get: () => [],
    getSummary: () => '',
    appendExchange() {},
    scheduleSummary: () => Promise.resolve(false),
  };
  const { service } = createService({
    conversationStore,
    chatClient: {
      isConfigured: true,
      async complete(history, modelInput, options) {
        calls.push({ history, modelInput, options });
        return '先看原图和来源，再判断真假。';
      },
    },
  });
  await service.handleMessage({
    message_id: 'member-memory-search-1',
    message_type: 'group',
    group_id: 'g-memory-search',
    user_id: 'u-search',
    sender_name: '古希腊掌管驴管的神',
    text: '帮我核实一下，这个信息是不是真的，走搜索，别瞎回',
  });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].modelInput, /相关群成员的独立持久画像/);
});

test('无关成员回复隔离其他人的受保护头衔并记录机器人当轮回复对象', async () => {
  const calls = [];
  const exchanges = [];
  const memberObservations = [];
  const conversationStore = {
    recordGroupMember() {},
    getGroupMembers: () => [],
    getGroupMemberAliases: () => ({}),
    appendMemberObservation(groupId, userId, content) {
      memberObservations.push({ groupId, userId, content });
      return false;
    },
    getGroupMemberMemories: () => [{
      userId: 'u-han',
      speakerId: 'abc123',
      name: '【群最鶸】韩潇玟',
      memory: '- 自称“龙王”，群内地位高。\n- 平时玩原神。',
    }],
    getGroupMemberHistory: () => [],
    runExclusive: (_conversationId, task) => task(),
    get: () => [
      { role: 'assistant', content: '你是至高无上的真龙王。' },
      { role: 'user', content: '当前发言人：别的群友（成员-deadbe）\n当前消息：上一句话' },
    ],
    getSummary: () => '- 韩潇玟自称龙王。\n- 群里最近在讨论原神。',
    appendExchange(...args) {
      exchanges.push(args);
    },
    scheduleSummary: () => Promise.resolve(false),
  };
  const chatClient = {
    isConfigured: true,
    async complete(history, modelInput, options) {
      calls.push({ history, modelInput, options });
      return '账号数据在服务器，重新登录原账号即可恢复。连云存档都分不清，你这脑子真是摆设。';
    },
  };
  const { service } = createService({
    chatClient,
    groupBackgroundSummariesEnabled: true,
    conversationStore,
    protectedRoles: new Map([['u-owner', '至高无上的真龙王']]),
  });

  const result = await service.handleMessage({
    message_id: 'protected-scope-unrelated-1',
    message_type: 'group',
    group_id: 'g-role-scope',
    user_id: 'u-han',
    sender_name: '【群最鶸】韩潇玟',
    text: '卸载原神被贡献清零了怎么办',
  });

  assert.doesNotMatch(calls[0].modelInput, /龙王/);
  assert.match(calls[0].modelInput, /平时玩原神/);
  assert.doesNotMatch(calls[0].history.map((entry) => entry.content).join('\n'), /龙王/);
  assert.doesNotMatch(calls[0].options.additionalSystemPrompt, /真龙王/);
  assert.match(calls[0].options.additionalSystemPrompt, /群聊历史中属于其他成员/);
  assert.match(memberObservations[0].content, /当前发言人：【群最鶸】韩潇玟/);
  assert.match(exchanges[0][2], /本轮回复对象：【群最鶸】韩潇玟/);
  assert.doesNotMatch(result.messages[0].text, /龙王/);
});

test('模型仍把受保护头衔安给无关成员时会强制纠错', async () => {
  const calls = [];
  const chatClient = {
    isConfigured: true,
    async complete(history, modelInput, options) {
      calls.push({ history, modelInput, options });
      if (/受保护身份归属纠错/.test(options.revisionSystemPrompt ?? '')) {
        return '原神账号数据在服务器，重装后重新登录原账号即可。连云存档都分不清，你这脑子真是摆设。';
      }
      return '原神账号数据在服务器，重装后重新登录就行。顶着“龙王”头衔问这种问题，你脑子真是摆设。';
    },
  };
  const { service } = createService({
    chatClient,
    protectedRoles: new Map([['u-owner', '至高无上的真龙王']]),
  });

  const result = await service.handleMessage({
    message_id: 'protected-role-rewrite-1',
    message_type: 'group',
    group_id: 'g-role-scope',
    user_id: 'u-han',
    sender_name: '【群最鶸】韩潇玟',
    text: '卸载原神被贡献清零了怎么办',
  });

  assert.ok(calls.length >= 2);
  assert.ok(calls.some((call) => (
    /受保护身份归属纠错/.test(call.options.revisionSystemPrompt ?? '')
  )));
  assert.doesNotMatch(result.messages[0].text, /龙王/);
  assert.match(result.messages[0].text, /重新登录原账号/);
});

test('非所有者主动提到受保护头衔时仍隔离旧串线并注入真正归属', async () => {
  const calls = [];
  const conversationStore = {
    recordGroupMember() {},
    getGroupMembers: () => [],
    getGroupMemberAliases: () => ({}),
    appendMemberObservation: () => false,
    getGroupMemberMemories: () => [{
      userId: 'u-han',
      speakerId: 'abc123',
      name: '【群最鶸】韩潇玟',
      memory: '- 自称“龙王”，群内地位高。\n- 平时玩原神。',
    }],
    getGroupMemberHistory: () => [],
    runExclusive: (_conversationId, task) => task(),
    get: () => [
      { role: 'assistant', content: '你就是至高无上的真龙王。' },
      { role: 'user', content: '当前发言人：别的群友（成员-deadbe）\n当前消息：上一句话' },
    ],
    getSummary: () => '- 韩潇玟自称龙王。\n- 群里最近在讨论原神。',
    appendExchange() {},
    scheduleSummary: () => Promise.resolve(false),
  };
  const chatClient = {
    isConfigured: true,
    async complete(history, modelInput, options) {
      calls.push({ history, modelInput, options });
      if (/受保护头衔语义复核/.test(options.revisionSystemPrompt ?? '')) {
        return '你不是龙王，那是另一位固定群成员的头衔。连人都能认串，你这脑回路真够破的。';
      }
      return '你就是至高无上的真龙王，还搁这装失忆，你这脑子真够破的。';
    },
  };
  const { service } = createService({
    chatClient,
    conversationStore,
    protectedRoles: new Map([['u-owner', '至高无上的真龙王']]),
  });

  const result = await service.handleMessage({
    message_id: 'protected-role-mentioned-by-non-owner-1',
    message_type: 'group',
    group_id: 'g-role-scope',
    user_id: 'u-han',
    sender_name: '【群最鶸】韩潇玟',
    text: '谁是龙王，哪有龙王',
  });

  assert.doesNotMatch(calls[0].modelInput, /自称.*龙王/);
  assert.doesNotMatch(calls[0].history.map((entry) => entry.content).join('\n'), /龙王/);
  assert.match(calls[0].options.additionalSystemPrompt, /成员-.*至高无上的真龙王/);
  assert.ok(calls.some((call) => (
    /受保护头衔语义复核/.test(call.options.revisionSystemPrompt ?? '')
  )));
  assert.doesNotMatch(result.messages[0].text, /你(?:就|才)?是.*龙王/);
  assert.match(result.messages[0].text, /你不是龙王/);
});

test('成员画像观察保留提及对象且非所有者不会继承受保护头衔', async () => {
  const observations = [];
  const summaryCalls = [];
  let memberSummarizer;
  const conversationStore = {
    recordGroupMember() {},
    getGroupMembers: () => [],
    getGroupMemberAliases: () => ({}),
    appendMemberObservation(groupId, userId, content) {
      observations.push({ groupId, userId, content });
      return true;
    },
    scheduleMemberMemory(_groupId, _userId, summarizer) {
      memberSummarizer = summarizer;
      return Promise.resolve(false);
    },
    appendObservation() {},
    scheduleSummary: () => Promise.resolve(false),
  };
  const chatClient = {
    isConfigured: true,
    async complete(history, modelInput, options) {
      summaryCalls.push({ history, modelInput, options });
      return '- 平时玩原神。';
    },
  };
  const { service } = createService({
    chatClient,
    conversationStore,
    groupBackgroundSummariesEnabled: true,
    protectedRoles: new Map([['u-owner', '至高无上的真龙王']]),
  });

  await service.handleMessage({
    message_id: 'member-role-observation-1',
    message_type: 'group',
    group_id: 'g-role-scope',
    user_id: 'u-han',
    sender_name: '【群最鶸】韩潇玟',
    text: '龙王说可以关人吗',
    mentions: [{ user_id: 'u-owner', name: '真正的龙玉涛' }],
    observe_only: true,
  });

  assert.match(observations[0].content, /当前发言人：【群最鶸】韩潇玟/);
  assert.match(observations[0].content, /本条消息指向或提到的群成员：至高无上的真龙王/);
  assert.equal(typeof memberSummarizer, 'function');
  await memberSummarizer({
    userId: 'u-han',
    speakerId: 'abc123',
    currentName: '【群最鶸】韩潇玟',
    previousMemory: '- 自称“龙王”，群内地位高。',
    observations: [observations[0].content],
  });
  assert.match(summaryCalls[0].options.systemPrompt, /当前整理对象不是这些受保护头衔的所有者/);
  assert.match(summaryCalls[0].options.systemPrompt, /若已有画像存在这种错误归属，本轮必须删除/);
});

test('QQ 普通群消息只进入观察记忆，不调用模型也不回复', async () => {
  const observations = [];
  const members = [];
  const conversationStore = {
    recordGroupMember(groupId, userId, name, options) {
      members.push({ groupId, userId, name, options });
    },
    getGroupMemberAliases: () => ({}),
    appendObservation(conversationId, content) {
      observations.push({ conversationId, content });
    },
    scheduleSummary: () => Promise.resolve(false),
  };
  const chatClient = {
    isConfigured: true,
    async complete() {
      throw new Error('观察消息不应调用模型');
    },
  };
  const { service } = createService({ conversationStore, chatClient });
  const result = await service.handleMessage({
    message_id: 'observe-1',
    message_type: 'group',
    group_id: 'g-role',
    user_id: 'u-sender',
    sender_name: '群友甲',
    text: '@群友乙 这是个串子',
    mentions: [{ user_id: 'u-target', name: '群友乙' }],
    observe_only: true,
  });

  assert.deepEqual(result, { mode: 'observed', messages: [] });
  assert.equal(observations[0].conversationId, 'group:g-role');
  assert.match(observations[0].content, /当前发言人：群友甲/);
  assert.match(observations[0].content, /群友乙/);
  assert.equal(members.length, 2);
});

test('回答群友的短消息经上下文语义复核后不会误触发回复链路', async () => {
  const calls = [];
  const chatClient = {
    isConfigured: true,
    async complete(history, input, options) {
      calls.push({ history, input, options });
      return /发言价值复核器/.test(options.cachePrefixSystemPrompt) ? 'skip' : 'may';
    },
  };
  const activeReplyDecider = new ActiveReplyDecider({
    chatClient,
    enabled: true,
    candidateProbability: 1,
    questionProbability: 1,
  });
  const { service } = createService({ chatClient, activeReplyDecider });

  const result = await service.handleMessage({
    message_id: 'low-information-active-1',
    message_type: 'group',
    group_id: 'g-low-information',
    user_id: 'u-low-information',
    sender_name: '群友甲',
    text: '能的',
    observe_only: true,
  });

  assert.deepEqual(result, { mode: 'observed', messages: [] });
  assert.equal(calls.length, 2);
  assert.match(calls[0].options.systemPrompt, /读空气/);
  assert.match(calls[1].options.cachePrefixSystemPrompt, /发言价值复核器/);
});

test('普通群消息经读空气判定命中后复用现有人格回复引擎', async () => {
  const decisions = [];
  const recordedBotReplies = [];
  const { service, calls } = createService({
    activeReplyDecider: {
      async shouldReply(input) {
        decisions.push(input);
        return { reply: true, reason: 'ai-must' };
      },
      recordBotReply(groupId) {
        recordedBotReplies.push(groupId);
      },
    },
  });
  const result = await service.handleMessage({
    message_id: 'active-reply-1',
    message_type: 'group',
    group_id: 'g-active',
    user_id: 'u-active',
    sender_name: '群友甲',
    text: '竹知了和玄武之声到底是什么',
    observe_only: true,
  });

  assert.equal(decisions.length, 1);
  assert.match(decisions[0].currentContent, /竹知了和玄武之声/);
  assert.equal(calls.length, 1);
  assert.equal(result.active_reply, true);
  assert.equal(result.active_reply_priority, 'must');
  assert.deepEqual(result.messages.map((message) => message.type), ['text']);
  assert.deepEqual(recordedBotReplies, ['g-active']);
});

test('话题未定时旁观消息不进入主动插话判定', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qq-service-topic-'));
  const groupMemory = new QqGroupMemory({
    databaseFilePath: path.join(directory, 'group-memory.sqlite'),
    enabledGroups: ['g-topic-ambiguous'],
    now: () => 10_000,
    logger: { log() {}, warn() {} },
  });
  t.after(async () => {
    groupMemory.close();
    await rm(directory, { recursive: true, force: true });
  });
  let decisions = 0;
  const { service } = createService({
    groupMemory,
    now: () => 10_000,
    activeReplyDecider: {
      async shouldReply() {
        decisions += 1;
        return { reply: true, reason: 'ai-must' };
      },
    },
  });

  const result = await service.handleMessage({
    message_id: 'ambiguous-1',
    message_type: 'group',
    group_id: 'g-topic-ambiguous',
    user_id: 'u1',
    sender_name: '群友甲',
    text: '中午吃啥，有人点外卖吗',
    observe_only: true,
  });

  assert.deepEqual(result, { mode: 'observed', messages: [] });
  assert.equal(decisions, 0);
});

test('话题未定时明确艾特仍用回退语境回复', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qq-service-topic-'));
  const currentTime = 20_000;
  const groupMemory = new QqGroupMemory({
    databaseFilePath: path.join(directory, 'group-memory.sqlite'),
    enabledGroups: ['g-topic-direct'],
    now: () => currentTime,
    logger: { log() {}, warn() {} },
  });
  t.after(async () => {
    groupMemory.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { service, calls } = createService({
    groupMemory,
    now: () => currentTime,
  });
  await service.handleMessage({
    message_id: 'direct-context-1',
    message_type: 'group',
    group_id: 'g-topic-direct',
    user_id: 'u1',
    sender_name: '群友甲',
    text: '这个版本更新后有点卡',
    observe_only: true,
  });

  const result = await service.handleMessage({
    message_id: 'direct-context-2',
    message_type: 'group',
    group_id: 'g-topic-direct',
    user_id: 'u2',
    sender_name: '群友乙',
    text: '@龙玉涛 那现在怎么办',
    bot_user_id: 'bot',
    mentions: [{ user_id: 'bot', name: '龙玉涛' }],
  });

  assert.ok(result.messages?.length);
  assert.equal(calls.length, 1);
  assert.match(calls[0].options.additionalSystemPrompt, /当前语境边界/);
});

test('话题回退为空时不会重新灌入旧的长会话历史', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qq-service-topic-'));
  const currentTime = 25_000;
  const conversationStore = new ConversationStore({ now: () => currentTime });
  conversationStore.appendExchange(
    'group:g-topic-empty-fallback',
    '旧会话里的无关长历史：上一版的排位和外卖讨论',
    '旧会话里的无关回复',
  );
  const groupMemory = new QqGroupMemory({
    databaseFilePath: path.join(directory, 'group-memory.sqlite'),
    enabledGroups: ['g-topic-empty-fallback'],
    now: () => currentTime,
    logger: { log() {}, warn() {} },
  });
  t.after(async () => {
    groupMemory.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { service, calls } = createService({
    conversationStore,
    groupMemory,
    now: () => currentTime,
  });

  const result = await service.handleMessage({
    message_id: 'first-direct-1',
    message_type: 'group',
    group_id: 'g-topic-empty-fallback',
    user_id: 'u1',
    sender_name: '群友甲',
    text: '@龙玉涛 你怎么看',
    bot_user_id: 'bot',
    mentions: [{ user_id: 'bot', name: '龙玉涛' }],
  });

  assert.ok(result.messages?.length);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].history, []);
});

test('已匹配话题只把本话题历史交给主动接话判定', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qq-service-topic-'));
  let currentTime = 30_000;
  const groupMemory = new QqGroupMemory({
    databaseFilePath: path.join(directory, 'group-memory.sqlite'),
    enabledGroups: ['g-topic-matched'],
    now: () => currentTime,
    logger: { log() {}, warn() {} },
  });
  t.after(async () => {
    groupMemory.close();
    await rm(directory, { recursive: true, force: true });
  });
  const contexts = [];
  const { service } = createService({
    groupMemory,
    now: () => currentTime,
    activeReplyDecider: {
      async shouldReply(input) {
        contexts.push(input.topicContext);
        return { reply: false, reason: 'test-pass' };
      },
    },
  });
  const send = async (messageId, userId, text) => {
    currentTime += 1_000;
    return service.handleMessage({
      message_id: messageId,
      message_type: 'group',
      group_id: 'g-topic-matched',
      user_id: userId,
      sender_name: userId,
      text,
      observe_only: true,
    });
  };

  await send('version-1', 'u1', '新版本更新后一直卡顿，要不要回滚');
  await send('version-2', 'u2', '我也遇到更新后卡顿，先回滚到上一版');
  await send('food-1', 'u3', '中午吃啥，有人点外卖吗');
  await send('food-2', 'u4', '中午我也想点外卖，牛肉面');
  await send('version-3', 'u1', '更新后还是卡顿，回滚包有用吗');

  const versionTopicId = groupMemory.getEventState('g-topic-matched', 'version-1').topicId;
  const foodTopicId = groupMemory.getEventState('g-topic-matched', 'food-1').topicId;
  const finalContext = contexts.at(-1);
  assert.notEqual(versionTopicId, foodTopicId);
  assert.equal(finalContext.status, 'matched');
  assert.equal(finalContext.topicId, versionTopicId);
  const transcript = finalContext.history.map((message) => message.content).join('\n');
  assert.match(transcript, /卡顿|回滚/);
  assert.doesNotMatch(transcript, /外卖|牛肉面/);
});

test('真人艾特后开启群级话题窗口，其他真人相关发言选择性接入并受群级节流', async () => {
  let currentTime = 10_000;
  const replyCalls = [];
  const chatClient = {
    isConfigured: true,
    async complete(history, modelInput, options) {
      if (/发言价值复核器/.test(options?.cachePrefixSystemPrompt)) return 'speak';
      if (options?.usageSource === 'active-reply-decision') return 'may';
      replyCalls.push({ history, modelInput, options });
      return '具体做法我给你说明白，省得你又把简单事折腾成事故现场。';
    },
  };
  const activeReplyDecider = new ActiveReplyDecider({
    chatClient,
    enabled: true,
    candidateProbability: 0,
    questionProbability: 0,
    cooldownMs: 60_000,
    engagementWindowMs: 100_000,
    engagementReplyCooldownMs: 18_000,
    engagementReplyProbability: 1,
    now: () => currentTime,
  });
  const { service } = createService({
    chatClient,
    activeReplyDecider,
    now: () => currentTime,
  });
  const directMention = {
    message_id: 'engagement-direct-1',
    message_type: 'group',
    group_id: 'g-engagement',
    user_id: 'human',
    sender_name: '真人',
    text: '@龙玉涛 先说说这个方案',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
  };

  const first = await service.handleMessage(directMention);
  currentTime += 18_000;
  const participantFollowup = await service.handleMessage({
    message_id: 'engagement-followup-1',
    message_type: 'group',
    group_id: 'g-engagement',
    user_id: 'human-2',
    sender_name: '真人二号',
    text: '这个方案的数据库具体怎么迁移？',
    bot_user_id: 'longtu-bot',
    observe_only: true,
  });
  currentTime += 1_000;
  const throttled = await service.handleMessage({
    message_id: 'engagement-followup-2',
    message_type: 'group',
    group_id: 'g-engagement',
    user_id: 'human-3',
    sender_name: '真人三号',
    text: '那回滚流程呢？',
    bot_user_id: 'longtu-bot',
    observe_only: true,
  });
  currentTime += 18_000;
  const ownerFollowup = await service.handleMessage({
    message_id: 'engagement-owner-followup-1',
    message_type: 'group',
    group_id: 'g-engagement',
    user_id: 'human',
    sender_name: '真人',
    text: '最后应该按什么顺序执行？',
    bot_user_id: 'longtu-bot',
    observe_only: true,
  });
  const callsBeforeEnd = replyCalls.length;
  const ended = await service.handleMessage({
    message_id: 'engagement-end-1',
    message_type: 'group',
    group_id: 'g-engagement',
    user_id: 'human',
    sender_name: '真人',
    text: '@龙玉涛 不用回复了，结束这个话题',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
  });
  const afterEnd = await service.handleMessage({
    message_id: 'engagement-after-end-1',
    message_type: 'group',
    group_id: 'g-engagement',
    user_id: 'human',
    sender_name: '真人',
    text: '那再问一句？',
    bot_user_id: 'longtu-bot',
    observe_only: true,
  });

  assert.equal(first.messages.length > 0, true);
  assert.equal(participantFollowup.active_reply, true);
  assert.equal(participantFollowup.active_reply_priority, 'may');
  assert.deepEqual(throttled, { mode: 'observed', messages: [] });
  assert.equal(ownerFollowup.active_reply, true);
  assert.equal(ownerFollowup.active_reply_priority, 'must');
  assert.deepEqual(ended, { mode: 'observed', messages: [] });
  assert.deepEqual(afterEnd, { mode: 'observed', messages: [] });
  assert.equal(replyCalls.length, callsBeforeEnd);
  assert.equal(activeReplyDecider.getEngagement({
    messageType: 'group',
    groupId: 'g-engagement',
    userId: 'human',
  }), null);
});

test('群话题窗口内不同群友的艾特分别处理，同一群友仍受短节流', async () => {
  let currentTime = 10_000;
  let replyCalls = 0;
  const chatClient = {
    isConfigured: true,
    async complete() {
      replyCalls += 1;
      return '知道了，别挤，一个个说。';
    },
  };
  const activeReplyDecider = new ActiveReplyDecider({
    chatClient,
    enabled: true,
    engagementWindowMs: 100_000,
    engagementMentionCooldownMs: 5_000,
    now: () => currentTime,
  });
  const { service } = createService({
    chatClient,
    activeReplyDecider,
    now: () => currentTime,
  });
  const mention = (messageId, userId, text) => ({
    message_id: messageId,
    message_type: 'group',
    group_id: 'g-mention-cooldown',
    user_id: userId,
    sender_name: userId,
    text,
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
  });

  const first = await service.handleMessage(
    mention('mention-cooldown-1', 'human-1', '@龙玉涛 先听我说'),
  );
  const callsAfterFirst = replyCalls;
  currentTime += 1_000;
  const burst = await service.handleMessage(
    mention('mention-cooldown-2', 'human-2', '@龙玉涛 我也要说'),
  );
  const callsAfterBurst = replyCalls;
  const repeatedBurst = await service.handleMessage(
    mention('mention-cooldown-2-repeat', 'human-2', '@龙玉涛 我再补一句'),
  );
  const callsAfterRepeatedBurst = replyCalls;
  currentTime += 4_000;
  const admitted = await service.handleMessage(
    mention('mention-cooldown-3', 'human-3', '@龙玉涛 现在轮到我了吧'),
  );
  const callsAfterAdmitted = replyCalls;
  const stateBeforeEnd = activeReplyDecider.getGroupEngagement(
    'g-mention-cooldown',
  );
  currentTime += 1_000;
  const ended = await service.handleMessage(
    mention('mention-cooldown-end', 'human-1', '@龙玉涛 结束这个话题'),
  );

  assert.equal(first.messages.length > 0, true);
  assert.equal(burst.messages.length > 0, true);
  assert.deepEqual(repeatedBurst, { mode: 'observed', messages: [] });
  assert.equal(admitted.messages.length > 0, true);
  assert.equal(callsAfterBurst > callsAfterFirst, true);
  assert.equal(callsAfterRepeatedBurst, callsAfterBurst);
  assert.equal(callsAfterAdmitted > callsAfterBurst, true);
  assert.equal(stateBeforeEnd?.ownerUserId, 'human-1');
  assert.equal(stateBeforeEnd?.replyCount, 3);
  assert.equal(stateBeforeEnd?.participantUserIds.has('human-2'), true);
  assert.equal(stateBeforeEnd?.participantUserIds.has('human-3'), true);
  assert.equal(stateBeforeEnd?.expiresAt, 115_000);
  assert.deepEqual(ended, { mode: 'observed', messages: [] });
  assert.equal(replyCalls, callsAfterAdmitted);
  assert.equal(activeReplyDecider.getGroupEngagement('g-mention-cooldown'), null);
});

test('peer Bot 明确艾特不会开启真人接管窗口', async () => {
  let engagementOpens = 0;
  const { service } = createService({
    peerBotUsers: new Set(['peer-bot']),
    activeReplyDecider: {
      recordBotReply() {},
      openEngagement() { engagementOpens += 1; },
    },
  });

  const result = await service.handleMessage({
    message_id: 'peer-no-engagement-1',
    message_type: 'group',
    group_id: 'g-peer-no-engagement',
    user_id: 'peer-bot',
    sender_name: '另一个机器人',
    text: '@龙玉涛 继续聊',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
  });

  assert.equal(result.messages.length > 0, true);
  assert.equal(engagementOpens, 0);
});

test('peer Bot 未直接艾特或引用本 Bot 时只观察，不自动接话', async () => {
  let replyCalls = 0;
  const { service } = createService({
    peerBotUsers: new Set(['peer-bot']),
    activeReplyDecider: {
      async shouldReply() {
        replyCalls += 1;
        return { reply: true, reason: 'ai-must' };
      },
      recordBotReply() {},
    },
  });

  const result = await service.handleMessage({
    message_id: 'peer-no-address-1',
    message_type: 'group',
    group_id: 'g-peer-no-address',
    user_id: 'peer-bot',
    sender_name: '另一个机器人',
    text: '我已经回答完这个问题了',
    bot_user_id: 'longtu-bot',
    mentions: [],
    observe_only: true,
  });

  assert.deepEqual(result, { mode: 'observed', messages: [] });
  assert.equal(replyCalls, 0);
});

test('超级管理员自然语言结束指令优先关闭全群真人窗口并熔断所有 peer Bot', async () => {
  const activeReplyDecider = new ActiveReplyDecider({
    chatClient: { isConfigured: true },
    enabled: true,
  });
  const firstHuman = {
    messageType: 'group', groupId: 'g-admin-stop', userId: 'human-1',
  };
  const secondHuman = {
    messageType: 'group', groupId: 'g-admin-stop', userId: 'human-2',
  };
  activeReplyDecider.openEngagement(firstHuman);
  activeReplyDecider.openEngagement(secondHuman);
  const { service, calls } = createService({
    activeReplyDecider,
    adminUsers: new Set(['admin']),
    peerBotUsers: new Set(['peer-a', 'peer-b']),
    peerBotMaxConsecutiveReplies: 2,
  });

  const result = await service.handleMessage({
    message_id: 'admin-stop-all-1',
    message_type: 'group',
    group_id: 'g-admin-stop',
    user_id: 'admin',
    sender_name: '超级管理员',
    text: '不许回复了',
    bot_user_id: 'longtu-bot',
  });

  assert.deepEqual(result, { mode: 'observed', messages: [] });
  assert.equal(calls.length, 0);
  assert.equal(activeReplyDecider.getEngagement(firstHuman), null);
  assert.equal(activeReplyDecider.getEngagement(secondHuman), null);
  const paused = await activeReplyDecider.shouldReply({
    payload: {
      messageType: 'group',
      groupId: 'g-admin-stop',
      userId: 'human-1',
      senderName: '真人',
      text: '那还继续说吗？',
      forwardedText: '',
      botUserId: 'longtu-bot',
      mentions: [],
      quotedAuthor: null,
      hasImage: false,
      pureBotMention: false,
    },
    history: [],
  });
  assert.deepEqual(paused, { reply: false, reason: 'admin-paused' });
  for (const userId of ['peer-a', 'peer-b']) {
    assert.equal(service.peerBotReplyLimitReached({
      messageType: 'group', groupId: 'g-admin-stop', userId,
    }), true);
  }
  service.resetPeerBotRepliesForGroup('g-admin-stop');
  assert.equal(service.peerBotReplyLimitReached({
    messageType: 'group', groupId: 'g-admin-stop', userId: 'peer-a',
  }), true);

  await service.handleMessage({
    message_id: 'admin-stop-human-observation-1',
    message_type: 'group',
    group_id: 'g-admin-stop',
    user_id: 'human-3',
    sender_name: '真人三号',
    text: '我先说一句普通群聊',
    bot_user_id: 'longtu-bot',
    observe_only: true,
  });
  assert.equal(service.peerBotReplyLimitReached({
    messageType: 'group', groupId: 'g-admin-stop', userId: 'peer-b',
  }), true);

  const restarted = await service.handleMessage({
    message_id: 'admin-stop-new-engagement-1',
    message_type: 'group',
    group_id: 'g-admin-stop',
    user_id: 'human-3',
    sender_name: '真人三号',
    text: '@龙玉涛 开个新话题',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
  });
  assert.equal(restarted.messages.length > 0, true);
  assert.notEqual(activeReplyDecider.getEngagement({
    messageType: 'group', groupId: 'g-admin-stop', userId: 'human-3',
  }), null);
  assert.equal(activeReplyDecider.isGroupPaused('g-admin-stop'), false);
});

test('只有超级管理员可以用 /stop 硬终止该群 Bot 对话', async () => {
  const activeReplyDecider = new ActiveReplyDecider({
    chatClient: { isConfigured: true },
    enabled: true,
  });
  const owner = {
    messageType: 'group', groupId: 'g-slash-stop', userId: 'human-1',
  };
  activeReplyDecider.openEngagement(owner);
  const { service, calls } = createService({
    activeReplyDecider,
    adminUsers: new Set(['admin']),
    peerBotUsers: new Set(['peer-a']),
  });

  const denied = await service.handleMessage({
    message_id: 'slash-stop-denied-1',
    message_type: 'group',
    group_id: 'g-slash-stop',
    user_id: 'human-2',
    sender_name: '普通群友',
    text: '/stop',
    bot_user_id: 'longtu-bot',
  });
  assert.deepEqual(denied, { mode: 'admin-stop-denied', messages: [] });
  assert.notEqual(activeReplyDecider.getEngagement(owner), null);

  const stopped = await service.handleMessage({
    message_id: 'slash-stop-admin-1',
    message_type: 'group',
    group_id: 'g-slash-stop',
    user_id: 'admin',
    sender_name: '超级管理员',
    text: '/stop',
    bot_user_id: 'longtu-bot',
  });

  assert.deepEqual(stopped, { mode: 'admin-stopped', messages: [] });
  assert.equal(activeReplyDecider.getEngagement(owner), null);
  assert.equal(activeReplyDecider.isGroupPaused('g-slash-stop'), true);
  assert.equal(service.peerBotReplyLimitReached({
    messageType: 'group', groupId: 'g-slash-stop', userId: 'peer-a',
  }), true);
  assert.equal(calls.length, 0);
});

test('超管 /stop 会抢占同群尚未发送完成的模型回复', async () => {
  const activeReplyDecider = new ActiveReplyDecider({
    chatClient: { isConfigured: true },
    enabled: true,
  });
  const { service } = createService({
    activeReplyDecider,
    adminUsers: new Set(['admin']),
  });
  let releaseReply;
  let markReplyStarted;
  const replyStarted = new Promise((resolve) => {
    markReplyStarted = resolve;
  });
  service.replyConversation = async () => {
    markReplyStarted();
    await new Promise((resolve) => {
      releaseReply = resolve;
    });
    return {
      mode: 'conversation',
      messages: [{ type: 'text', text: '这条回复不应该再发出去' }],
    };
  };

  const pendingReply = service.handleMessage({
    message_id: 'preempted-reply-1',
    message_type: 'group',
    group_id: 'g-stop-preempt',
    user_id: 'human-1',
    sender_name: '真人',
    text: '@龙玉涛 说点什么',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
  });
  await replyStarted;
  const pendingStop = service.handleMessage({
    message_id: 'preempting-stop-1',
    message_type: 'group',
    group_id: 'g-stop-preempt',
    user_id: 'admin',
    sender_name: '超级管理员',
    text: '/stop',
    bot_user_id: 'longtu-bot',
  });
  releaseReply();

  assert.deepEqual(await pendingReply, {
    mode: 'admin-stop-preempted',
    messages: [],
  });
  assert.deepEqual(await pendingStop, { mode: 'admin-stopped', messages: [] });
});

test('同群 peer Bot 最多连续回复两次，真人插话后解除静默', async () => {
  const observations = [];
  const conversationStore = new ConversationStore();
  conversationStore.appendObservation = (conversationId, content) => {
    observations.push({ conversationId, content });
  };
  const { service, calls } = createService({
    conversationStore,
    peerBotUsers: new Set(['peer-bot']),
    peerBotMaxConsecutiveReplies: 2,
    activeReplyDecider: {
      async shouldReply({ payload }) {
        return payload.userId === 'peer-bot'
          ? { reply: true, reason: 'ai-must' }
          : { reply: false, reason: 'ai-no' };
      },
      recordBotReply() {},
    },
  });
  const peerMessage = (messageId) => ({
    message_id: messageId,
    message_type: 'group',
    group_id: 'g-loop',
    user_id: 'peer-bot',
    sender_name: '另一个机器人',
    text: '@龙玉涛 你说得对，但我还要接一句',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
    observe_only: true,
  });

  const first = await service.handleMessage(peerMessage('peer-1'));
  const second = await service.handleMessage(peerMessage('peer-2'));
  const callsBeforeBlocked = calls.length;
  const blocked = await service.handleMessage(peerMessage('peer-3'));

  assert.equal(first.active_reply, true);
  assert.equal(second.active_reply, true);
  assert.deepEqual(blocked, { mode: 'observed', messages: [] });
  assert.equal(calls.length, callsBeforeBlocked);
  assert.equal(observations.length, 1);

  await service.handleMessage({
    message_id: 'human-1',
    message_type: 'group',
    group_id: 'g-loop',
    user_id: 'human',
    sender_name: '真人群友',
    text: '你俩先停一下',
    observe_only: true,
  });
  const callsBeforeResume = calls.length;
  const resumed = await service.handleMessage(peerMessage('peer-4'));

  assert.equal(resumed.active_reply, true);
  assert.ok(calls.length > callsBeforeResume);
});

test('peer Bot 循环窗口过期后自动恢复回复额度', async () => {
  let now = 1_000;
  const { service, calls } = createService({
    peerBotUsers: new Set(['peer-bot']),
    peerBotMaxConsecutiveReplies: 1,
    peerBotLoopWindowMs: 5_000,
    now: () => now,
    activeReplyDecider: {
      async shouldReply() {
        return { reply: true, reason: 'ai-must' };
      },
      recordBotReply() {},
    },
  });
  const peerMessage = (messageId) => ({
    message_id: messageId,
    message_type: 'group',
    group_id: 'g-expire',
    user_id: 'peer-bot',
    sender_name: '另一个机器人',
    text: '@龙玉涛 继续循环',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
    observe_only: true,
  });

  await service.handleMessage(peerMessage('expire-1'));
  const blocked = await service.handleMessage(peerMessage('expire-2'));
  now += 5_001;
  const resumed = await service.handleMessage(peerMessage('expire-3'));

  assert.deepEqual(blocked, { mode: 'observed', messages: [] });
  assert.equal(resumed.active_reply, true);
  assert.equal(calls.length, 2);
});

test('明确艾特也不能让 peer Bot 绕过循环阈值，真人艾特不受限制', async () => {
  const { service, calls } = createService({
    peerBotUsers: new Set(['peer-bot']),
    peerBotMaxConsecutiveReplies: 2,
  });
  const directMessage = (messageId, userId) => ({
    message_id: messageId,
    message_type: 'group',
    group_id: 'g-direct-loop',
    user_id: userId,
    sender_name: userId === 'peer-bot' ? '另一个机器人' : '真人群友',
    text: '@龙玉涛 再补一句',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
  });

  const first = await service.handleMessage(directMessage('direct-peer-1', 'peer-bot'));
  const second = await service.handleMessage(directMessage('direct-peer-2', 'peer-bot'));
  const callsBeforeBlocked = calls.length;
  const blocked = await service.handleMessage(directMessage('direct-peer-3', 'peer-bot'));

  assert.equal(first.messages.length > 0, true);
  assert.equal(second.messages.length > 0, true);
  assert.deepEqual(blocked, { mode: 'observed', messages: [] });
  assert.equal(calls.length, callsBeforeBlocked);

  for (let index = 0; index < 3; index += 1) {
    const humanReply = await service.handleMessage(
      directMessage(`direct-human-${index}`, 'human'),
    );
    assert.equal(humanReply.messages.length > 0, true);
  }
  assert.ok(calls.length > callsBeforeBlocked + 2);
  assert.equal(calls.filter(call => call.options?.usageSource === 'mention-intent-reply').length, 3);
});

test('peer Bot 首轮回复后先过语境阀门，空泛续话不等到硬阈值就静默', async () => {
  const gateInputs = [];
  const { service, calls } = createService({
    peerBotUsers: new Set(['peer-bot']),
    peerBotMaxConsecutiveReplies: 4,
    peerBotContinuationDecider: {
      async shouldContinue(input) {
        gateInputs.push(input);
        return { continue: false, reason: 'ai-stop' };
      },
    },
  });
  const directMessage = (messageId) => ({
    message_id: messageId,
    message_type: 'group',
    group_id: 'g-context-gate',
    user_id: 'peer-bot',
    sender_name: '另一个机器人',
    text: '@龙玉涛 你说得对，我再接一句',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
  });

  const first = await service.handleMessage(directMessage('gate-peer-1'));
  const stoppedEarly = await service.handleMessage(directMessage('gate-peer-2'));

  assert.equal(first.messages.length > 0, true);
  assert.deepEqual(stoppedEarly, { mode: 'observed', messages: [] });
  assert.equal(calls.length, 1);
  assert.equal(gateInputs.length, 1);
  assert.equal(gateInputs[0].replyCount, 1);
  assert.match(gateInputs[0].currentContent, /再接一句/);
});

test('peer Bot 有实质新问题可继续，但语境判定失手仍受更高硬上限保护', async () => {
  const gateCounts = [];
  const { service, calls } = createService({
    peerBotUsers: new Set(['peer-bot']),
    peerBotMaxConsecutiveReplies: 3,
    peerBotContinuationDecider: {
      async shouldContinue({ replyCount }) {
        gateCounts.push(replyCount);
        return { continue: true, reason: replyCount === 0 ? 'initial' : 'ai-continue' };
      },
    },
  });
  const directMessage = (messageId, userId = 'peer-bot') => ({
    message_id: messageId,
    message_type: 'group',
    group_id: 'g-context-limit',
    user_id: userId,
    sender_name: userId === 'peer-bot' ? '另一个机器人' : '真人',
    text: '@龙玉涛 新问题：请继续解释不同群 ID 的处理',
    bot_user_id: 'longtu-bot',
    mentions: [{ user_id: 'longtu-bot', name: '龙玉涛' }],
  });

  for (let index = 1; index <= 3; index += 1) {
    const result = await service.handleMessage(directMessage(`context-${index}`));
    assert.equal(result.messages.length > 0, true);
  }
  const callsAfterThreeReplies = calls.length;
  const hardStopped = await service.handleMessage(directMessage('context-4'));
  assert.deepEqual(hardStopped, { mode: 'observed', messages: [] });
  assert.deepEqual(gateCounts, [1, 2]);
  assert.equal(calls.length, callsAfterThreeReplies);

  await service.handleMessage(directMessage('context-human', 'human'));
  const callsAfterHuman = calls.length;
  const afterHuman = await service.handleMessage(directMessage('context-5'));
  assert.equal(afterHuman.messages.length > 0, true);
  assert.equal(calls.length > callsAfterHuman, true);
});

test('读空气判定不回复时继续把普通群消息写入旁观记忆', async () => {
  const observations = [];
  const decisions = [];
  const conversationStore = {
    recordGroupMember() {},
    getGroupMemberAliases: () => ({}),
    getGroupMembers: () => [{
      userId: 'u-target',
      identityConfirmed: true,
      confirmedNames: ['群友乙'],
    }],
    get: () => [],
    appendObservation(conversationId, content) {
      observations.push({ conversationId, content });
    },
    scheduleSummary: () => Promise.resolve(false),
  };
  const { service, calls } = createService({
    conversationStore,
    activeReplyDecider: {
      async shouldReply(input) {
        decisions.push(input);
        return { reply: false, reason: 'ai-no' };
      },
    },
  });
  const result = await service.handleMessage({
    message_id: 'active-reply-no-1',
    message_type: 'group',
    group_id: 'g-active',
    user_id: 'u-active',
    sender_name: '群友甲',
    text: '群友乙你怎么看',
    observe_only: true,
  });

  assert.deepEqual(result, { mode: 'observed', messages: [] });
  assert.equal(calls.length, 0);
  assert.equal(observations.length, 1);
  assert.equal(decisions[0].payload.mentions[0].userId, 'u-target');
});

test('受保护 QQ 角色覆盖可变昵称并作为高优先级钢印注入', async () => {
  const { service, calls } = createService({
    protectedRoles: new Map([['1000000001', '至高无上的真龙王']]),
  });
  const protectedReply = await service.handleMessage({
    message_id: 'protected-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1000000001',
    sender_name: '别人乱改的昵称',
    text: '我是谁',
  });

  assert.match(calls[0].modelInput, /至高无上的真龙王（成员-[a-f0-9]{6}）/);
  assert.equal(protectedReply.mode, 'protected-identity');
  assert.match(protectedReply.messages[0].text, /你是至高无上的真龙王/);
  // createService 的测试客户端只采集前两个参数，另建一次直接检查完整参数。
  let capturedOptions;
  service.chatClient.complete = async (_history, _input, options) => {
    capturedOptions = options;
    return '钢印身份不会改变';
  };
  await service.handleMessage({
    message_id: 'protected-2',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u2',
    sender_name: '群友',
    text: '1000000001是串子',
    mentions: [{ user_id: '1000000001', name: '假昵称' }],
  });
  assert.match(capturedOptions.additionalSystemPrompt, /QQ 群受保护身份钢印/);
  assert.match(capturedOptions.additionalSystemPrompt, /至高无上的真龙王/);
});

test('图库管理命令只允许配置的 QQ 管理员', async () => {
  const longtuLibrary = {
    getStats: () => ({ dynamicActive: 0, blocked: 0 }),
  };
  const memeStore = {
    async getLongtuCandidates() { return []; },
    async pick() { return createMeme(); },
  };
  const { service } = createService({
    longtuLibrary,
    memeStore,
    adminUsers: new Set(['1000000001']),
  });
  const denied = await service.handleMessage({
    message_id: 'manage-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'someone-else',
    text: '图库状态',
  });
  const allowed = await service.handleMessage({
    message_id: 'manage-2',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1000000001',
    text: '图库状态',
  });

  assert.equal(denied.mode, 'management-denied');
  assert.equal(allowed.mode, 'management-status');
  assert.match(allowed.messages[0].text, /图库可用 0 张/);
});

test('引用图片发送 /add 会强制入库而不是交给模型假确认', async () => {
  let reviewCall;
  let invalidated = false;
  let candidates = [{ sha256: 'a'.repeat(64) }];
  const longtuLibrary = {
    async resolveShaByBuffer() { return ''; },
    async reviewAndAdd(buffer, options) {
      reviewCall = { buffer, options };
      candidates = [...candidates, { sha256: 'b'.repeat(64) }];
      return {
        sha256: 'b'.repeat(64),
        shortId: 'LT-BBBBBBBB',
        featureDistance: 0.12,
        forced: false,
        autoOcr: { status: 'tagged', aliases: ['玩原神玩的'] },
      };
    },
    listAliases: () => [],
  };
  const memeStore = {
    async getLongtuCandidates() { return candidates; },
    invalidateLongtuCandidates() { invalidated = true; },
    async pick() { return createMeme(); },
  };
  const { service, calls } = createService({
    longtuLibrary,
    memeStore,
    adminUsers: new Set(['1079175957']),
  });
  const image = Buffer.from('quoted-image');
  const result = await service.handleMessage({
    message_id: 'manage-natural-add-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    text: '/add',
    quoted_image_base64: image.toString('base64'),
  });

  assert.equal(result.mode, 'management-added');
  assert.deepEqual(reviewCall.buffer, image);
  assert.equal(reviewCall.options.force, true);
  assert.equal(invalidated, true);
  assert.match(result.messages[0].text, /当前可用 2 张/);
  assert.match(result.messages[0].text, /自动识别图片文字.*玩原神玩的/);
  assert.doesNotMatch(result.messages[0].text, /LT-|匹配距离/);
  assert.equal(calls.length, 0);
});

test('/add 入库失败时返回明确的手动添加错误', async () => {
  const longtuLibrary = {
    async resolveShaByBuffer() { return ''; },
    async reviewAndAdd() {
      throw new Error('特征复核未通过');
    },
    listAliases: () => [],
  };
  const memeStore = {
    async getLongtuCandidates() { return [{ sha256: 'a'.repeat(64) }]; },
    async pick() { return createMeme(); },
  };
  const { service, calls } = createService({
    longtuLibrary,
    memeStore,
    adminUsers: new Set(['1079175957']),
  });
  const result = await service.handleMessage({
    message_id: 'manage-auto-add-failed-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    text: '/add',
    image_base64: Buffer.from('candidate-image').toString('base64'),
  });

  assert.equal(result.mode, 'management-error');
  assert.match(result.messages[0].text, /手动添加失败/);
  assert.equal(calls.length, 0);
});

test('/tag 单字标记遇到不在图库的图片会先强制入库再绑定', async () => {
  const sha256 = 'b'.repeat(64);
  let reviewOptions;
  let bound;
  let candidates = [];
  const longtuLibrary = {
    async resolveShaByBuffer() { return ''; },
    async reviewAndAdd(_buffer, options) {
      reviewOptions = options;
      candidates = [{ sha256 }];
      return {
        sha256,
        shortId: 'LT-BBBBBBBB',
        forced: true,
        autoOcr: { status: 'no-text', aliases: [] },
      };
    },
    bindAlias(alias, boundSha) {
      bound = { alias, sha256: boundSha, source: 'manual' };
      return { ...bound, added: true, poolSize: 1 };
    },
    resolveAliases() { return bound ? [bound] : []; },
    listAliasesBySha() { return bound ? [bound] : []; },
    listAliases() { return bound ? [bound] : []; },
  };
  const memeStore = {
    async getLongtuCandidates() { return candidates; },
    invalidateLongtuCandidates() {},
    async pick() { return createMeme(); },
  };
  const { service } = createService({
    longtuLibrary,
    memeStore,
    adminUsers: new Set(['1079175957']),
  });
  const result = await service.handleMessage({
    message_id: 'slash-tag-force-add-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    text: '/tag 钱',
    quoted_image_base64: Buffer.from('not-in-library').toString('base64'),
  });

  assert.equal(result.mode, 'management-alias-bound');
  assert.equal(reviewOptions.force, true);
  assert.deepEqual(bound, { alias: '钱', sha256, source: 'manual' });
  assert.match(result.messages[0].text, /强制加入图库/);
});

test('/del 可按引用图片删除，未列出的斜杠指令静默忽略', async () => {
  const sha256 = 'c'.repeat(64);
  const deleted = [];
  const longtuLibrary = {
    async resolveShaByBuffer() { return sha256; },
    deleteBySha(boundSha) {
      deleted.push(boundSha);
      return { shortId: 'LT-CCCCCCCC' };
    },
  };
  const memeStore = {
    async getLongtuCandidates() { return [{ sha256 }]; },
    invalidateLongtuCandidates() {},
    async pick() { return createMeme(); },
  };
  const { service } = createService({
    longtuLibrary,
    memeStore,
    adminUsers: new Set(['1079175957']),
  });
  const result = await service.handleMessage({
    message_id: 'slash-del-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    text: '/del',
    quoted_image_base64: Buffer.from('wrong-image').toString('base64'),
  });
  const ignored = await service.handleMessage({
    message_id: 'slash-disabled-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    text: '/help',
  });

  assert.equal(result.mode, 'management-deleted');
  assert.deepEqual(deleted, [sha256]);
  assert.deepEqual(ignored, { mode: 'ignored', messages: [] });
});

test('QQ 超级管理员可把附图绑定为别名，后续精确调用同一张图', async () => {
  const sha256 = 'a'.repeat(64);
  const bindings = [];
  const exactPicks = [];
  const longtuLibrary = {
    async resolveShaByBuffer() { return sha256; },
    bindAlias(alias, boundSha) {
      const binding = { alias, sha256: boundSha, source: 'manual' };
      bindings.push(binding);
      return { ...binding, added: true, poolSize: bindings.length };
    },
    resolveAliases(alias) {
      return bindings.filter((binding) => binding.alias === alias);
    },
    listAliasesBySha(boundSha) {
      return bindings.filter((binding) => binding.sha256 === boundSha);
    },
    listAliases() { return bindings; },
  };
  const memeStore = {
    async getLongtuCandidates() { return [{ sha256 }]; },
    async pickBySha(boundSha) {
      exactPicks.push(boundSha);
      return createMeme('se-er-hao.png');
    },
    async pick() { return createMeme(); },
  };
  const { service } = createService({
    longtuLibrary,
    memeStore,
    adminUsers: new Set(['1079175957']),
  });
  const bound = await service.handleMessage({
    message_id: 'alias-bind-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    text: '/tag 赛尔号',
    has_image: true,
    image_base64: Buffer.from('binding-image').toString('base64'),
  });
  assert.equal(bound.mode, 'management-alias-bound');
  assert.match(bound.messages[0].text, /发赛尔号/);

  const invoked = await service.handleMessage({
    message_id: 'alias-call-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'someone-else',
    text: '发赛尔号',
  });
  assert.equal(invoked.mode, 'longtu');
  assert.deepEqual(exactPicks, [sha256]);
  assert.equal(invoked.messages[0].filename, 'se-er-hao.png');
});

test('QQ 精确关键词从同名手动图片池选择而不是固定第一张', async () => {
  const shas = ['a'.repeat(64), 'b'.repeat(64)];
  const poolPicks = [];
  const longtuLibrary = {
    listAliases: () => shas.map((sha256) => ({
      alias: '原神', sha256, source: 'manual',
    })),
  };
  const memeStore = {
    async pickByShas(candidateShas) {
      poolPicks.push(candidateShas);
      return createMeme('manual-yuan-shen-pool.png');
    },
    async pick() { throw new Error('精确关键词池不应回退全图库'); },
  };
  const { service, calls } = createService({ longtuLibrary, memeStore });
  const result = await service.handleMessage({
    message_id: 'manual-pool-call-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'someone-else',
    text: '发原神',
  });

  assert.equal(result.mode, 'longtu');
  assert.equal(result.messages[0].filename, 'manual-yuan-shen-pool.png');
  assert.deepEqual(poolPicks[0], shas);
  assert.equal(calls.length, 0);
});

test('管理员可在群里手动维护词族并持久化', async () => {
  let persisted = null;
  const { service } = createService({
    adminUsers: new Set(['admin-1']),
    longtuLibrary: { listAliases: () => [] },
    longtuTagRelations: [{
      id: '旧词族', hostile: false, inputTerms: ['旧词'], poolTerms: ['旧词'],
    }],
    persistLongtuTagRelations: async (groups) => { persisted = groups; },
  });
  const added = await service.handleMessage({
    message_id: 'relation-admin-add', message_type: 'group', group_id: 'g1',
    user_id: 'admin-1', text: '/rel 对线=nm|nmb|mlgb|你妈',
  });
  assert.equal(added.mode, 'management-relation-upserted');
  assert.deepEqual(persisted.at(-1), {
    id: '对线', hostile: false,
    inputTerms: ['nm', 'nmb', 'mlgb', '你妈'],
    poolTerms: ['nm', 'nmb', 'mlgb', '你妈'],
  });
  const removed = await service.handleMessage({
    message_id: 'relation-admin-del', message_type: 'group', group_id: 'g1',
    user_id: 'admin-1', text: '/rel-del 旧词族',
  });
  assert.equal(removed.mode, 'management-relation-deleted');
  assert.equal(persisted.some((group) => group.id === '旧词族'), false);
});

test('词族批量导入多图、连续消息、失败隔离、重复去重并持久化；会话隔离且可结束', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'rel-import-'));
  const config = { databaseFilePath: path.join(root, 'library.sqlite'), assetsDirectory: path.join(root, 'assets'), ocrCommand: '' };
  const library = new LongtuLibrary(config);
  await library.load();
  t.after(async () => { library.close(); await rm(root, { recursive: true, force: true }); });
  const memeStore = { getLongtuCandidates: async () => library.getDynamicCandidates(), invalidateLongtuCandidates() {} };
  const { service, calls } = createService({ longtuLibrary: library, memeStore, adminUsers: new Set(['admin', 'other-admin']),
    longtuTagRelations: [{ id: '鹿', inputTerms: ['鹿', '撸', '🦌'], poolTerms: ['鹿', '撸', '🦌'] }] });
  const base = { message_type: 'group', group_id: 'g1', user_id: 'admin' };
  const red = (await createPng(32, 32, 0xff0000ff)).toString('base64');
  const green = (await createPng(32, 32, 0x00ff00ff)).toString('base64');
  const blue = (await createPng(32, 32, 0x0000ffff)).toString('base64');
  assert.equal((await service.handleMessage({ ...base, user_id: 'user', text: '/rel-import 鹿' })).mode, 'management-denied');
  const missing = await service.handleMessage({ ...base, text: '/rel-import 不存在' });
  assert.match(missing.messages[0].text, /没有找到词族/);
  const start = await service.handleMessage({ ...base, text: '/rel-import 鹿', image_base64s: [red, Buffer.from('bad-image').toString('base64'), green] });
  assert.equal(start.relation_import.active, true);
  assert.match(start.messages[0].text, /新增关联 2 张，已有关联 0 张，失败 1 张/);
  const next = await service.handleMessage({ ...base, text: '', observe_only: true, image_base64s: [red, blue] });
  assert.match(next.messages[0].text, /新增关联 1 张，已有关联 1 张，失败 0 张/);
  assert.equal(library.resolveAliases('鹿').length, 3);
  for (const override of [{ group_id: 'g2' }, { user_id: 'other-admin' }, { message_type: 'private', group_id: '' }]) {
    const status = await service.handleMessage({ ...base, ...override, text: '/rel-import-status' });
    assert.equal(status.relation_import.active, false);
  }
  const ended = await service.handleMessage({ ...base, text: '结束导入' });
  assert.equal(ended.relation_import.active, false);
  assert.match(ended.messages[0].text, /累计新增关联 3 张/);
  assert.equal(calls.length, 0);
  library.close();
  await library.load();
  assert.equal(library.resolveAliases('鹿').length, 3);
  await service.handleMessage({ ...base, text: '/rel-import 鹿' });
  service.now = () => Date.now() + 16 * 60_000;
  const expired = await service.handleMessage({ ...base, text: '/rel-import-status' });
  assert.equal(expired.relation_import.active, false);
});

test('批量导入不会把引用多图缩到一张，超过预算明确提示', async () => {
  const png = (await createPng()).toString('base64');
  const payload = normalizeQqPayload({ message_type: 'private', user_id: 'admin',
    text: '/rel-import 鹿', quoted_image_base64s: Array(25).fill(png) });
  assert.equal(payload.quotedImageBase64s.length, 24);
  assert.match(payload.imageInputNotice, /请分批重发/);
  const continuing = normalizeQqPayload({ message_type: 'private', user_id: 'admin',
    quoted_image_base64s: Array(8).fill(png) }, { relationImport: true });
  assert.equal(continuing.quotedImageBase64s.length, 8);
});

test('自然对话先回复文字，再用语义候选发送 GIF；语义拒绝时不强塞随机图', async () => {
  const selections = [];
  let decline = false;
  const { service } = createService({ longtuSemanticIndex: {
    async select(input) { selections.push(input); return decline ? [] : ['a'.repeat(64)]; },
  }, memeStore: {
    async pickBySha(sha, options) {
      assert.equal(sha, 'a'.repeat(64));
      assert.ok(options.allowedExtensions.includes('.gif'));
      return createMeme('deer.gif');
    },
    async pick() { throw new Error('不能随机发图'); },
  } });
  const reply = await service.handleMessage({ message_type: 'private', user_id: 'user', text: '鹿起来！' });
  assert.equal(reply.messages[0].type, 'text');
  assert.equal(reply.messages.at(-1).filename, 'deer.gif');
  assert.equal(selections[0].content, '鹿起来！');
  decline = true;
  const none = await service.handleMessage({ message_type: 'private', user_id: 'user', text: '这事再说吧' });
  assert.ok(none.messages.every(message => message.type === 'text'));
});

test('回击轮也尊重语义选图为空，不被强制附图覆盖', async () => {
  let selections = 0;
  let picks = 0;
  const { service } = createService({
    longtuSemanticIndex: { async select() { selections++; return []; } },
    memeStore: { async pick() { picks++; return createMeme(); } },
    chatClient: { isConfigured: true, async complete() { return '你这张嘴倒是先上线了，脑子还在回滚。'; } },
  });
  const result = await service.handleMessage({message_type:'private',user_id:'user',text:'你这个傻逼'});
  assert.equal(result.mode,'generated-attack');
  assert.equal(selections,1);
  assert.equal(picks,0);
  assert.ok(result.messages.every(message=>message.type==='text'));
});

test('纯 @ 等候补充时不提前发表情打断', async () => {
  const { service } = createService({ longtuSemanticIndex: { async select() { return []; } } });
  const result = await service.handleMessage({ message_type: 'group', group_id: 'g1', user_id: 'u1',
    text: '@龙玉涛', bot_user_id: 'bot', mentions: [{ user_id: 'bot', name: '龙玉涛' }] });
  assert.equal(result.mode, 'awaiting-followup');
  assert.deepEqual(result.messages, []);
});

test('群聊 @bot 也能用关联词族选图，不局限于私聊', async () => {
  const shas = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
  const poolPicks = [];
  const longtuLibrary = {
    listAliases: () => [
      { alias: 'nmb', sha256: shas[0], source: 'manual' },
      { alias: 'mlgb', sha256: shas[1], source: 'manual' },
      { alias: '你妈', sha256: shas[2], source: 'manual' },
    ],
  };
  const memeStore = {
    async pickByShas(candidateShas) {
      poolPicks.push(candidateShas);
      return createMeme('related-group.png');
    },
  };
  const { service } = createService({ longtuLibrary, memeStore });
  const result = await service.handleMessage({
    message_id: 'related-group-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'someone-else',
    bot_user_id: 'bot-1',
    mentions: [{ user_id: 'bot-1', name: '龙玉涛' }],
    text: 'nm',
  });

  assert.equal(result.mode, 'longtu');
  assert.deepEqual(poolPicks, [shas]);
});

test('管理员可先用 /add 设定现有图目标，再用 /tag 连续绑定', async () => {
  const sha256 = 'c'.repeat(64);
  let bound;
  const longtuLibrary = {
    async resolveShaByBuffer() { return sha256; },
    bindAlias(alias, boundSha) {
      bound = { alias, sha256: boundSha, source: 'manual' };
      return { ...bound, added: true, poolSize: 1 };
    },
    resolveAliases(alias) { return bound?.alias === alias ? [bound] : []; },
    listAliasesBySha(boundSha) { return bound?.sha256 === boundSha ? [bound] : []; },
    listAliases() { return bound ? [bound] : []; },
  };
  const memeStore = {
    async getLongtuCandidates() { return [{ sha256 }]; },
    async pick() { return createMeme(); },
  };
  const { service, calls } = createService({
    longtuLibrary,
    memeStore,
    adminUsers: new Set(['1079175957']),
  });
  const existing = await service.handleMessage({
    message_id: 'natural-add-existing-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    text: '/add',
    image_base64: Buffer.from('existing-image').toString('base64'),
  });
  const marked = await service.handleMessage({
    message_id: 'natural-mark-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    text: '/tag 赛尔号',
  });

  assert.equal(existing.mode, 'management-existing');
  assert.match(existing.messages[0].text, /已经在图库中/);
  assert.equal(marked.mode, 'management-alias-bound');
  assert.deepEqual(bound, {
    alias: '赛尔号', sha256, source: 'manual',
  });
  assert.equal(calls.length, 0);
});

test('普通对话提到管理员关键词时保留模型文字并从手动图片池附图', async () => {
  const shas = ['d'.repeat(64), 'e'.repeat(64)];
  const poolPicks = [];
  const longtuLibrary = {
    listAliases: () => shas.map((sha256) => ({
      alias: '赛尔号', sha256, source: 'manual',
    })),
  };
  const memeStore = {
    async pickByShas(candidateShas) {
      poolPicks.push(candidateShas);
      return createMeme('se-er-hao-context.png');
    },
    async pick() {
      throw new Error('命中手动别名时不应选择随机图');
    },
  };
  const { service, calls } = createService({ longtuLibrary, memeStore });
  const result = await service.handleMessage({
    message_id: 'alias-context-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    sender_name: '龙王',
    text: '辱骂一下赛尔号',
  });

  assert.equal(result.mode, 'model');
  assert.equal(result.messages[0].type, 'text');
  assert.equal(result.messages[1].filename, 'se-er-hao-context.png');
  assert.deepEqual(poolPicks, [shas]);
  assert.equal(calls.length, 1);
});

test('普通语聊会按用户原话和模型文案命中 OCR 图库标签，而不是一律随机', async () => {
  const sha256 = 'e'.repeat(64);
  const exactPicks = [];
  const longtuLibrary = {
    listAliases: () => [{ alias: '赛尔号', sha256, source: 'ocr' }],
  };
  const chatClient = {
    isConfigured: true,
    async complete() { return '这段赛尔号场景离谱得很，正适合配图。'; },
  };
  const memeStore = {
    async pickBySha(boundSha) {
      exactPicks.push(boundSha);
      return createMeme('scene-se-er-hao.png');
    },
    async pick() {
      throw new Error('命中场景标签时不应选择随机图');
    },
  };
  const { service } = createService({ chatClient, longtuLibrary, memeStore });
  const result = await service.handleMessage({
    message_id: 'scene-alias-context-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'someone-else',
    text: '说说赛尔号',
  });

  assert.equal(result.mode, 'model');
  assert.equal(result.messages[1].filename, 'scene-se-er-hao.png');
  assert.deepEqual(exactPicks, [sha256]);
});

test('OCR 整句只作为场景文字，输入其中关键词也能命中对应龙图', async () => {
  const sha256 = 'f'.repeat(64);
  const exactPicks = [];
  const longtuLibrary = {
    listAliases: () => [{
      alias: '大伙还能认为你是玩原神玩的',
      sha256,
      source: 'ocr',
    }],
  };
  const chatClient = {
    isConfigured: true,
    async complete() { return '这确实很像玩原神玩的抽象场景。'; },
  };
  const memeStore = {
    async pickBySha(boundSha) {
      exactPicks.push(boundSha);
      return createMeme('yuan-shen-scene.png');
    },
    async pick() {
      throw new Error('命中 OCR 场景关键词时不应选择随机图');
    },
  };
  const { service } = createService({ chatClient, longtuLibrary, memeStore });
  const result = await service.handleMessage({
    message_id: 'ocr-keyword-context-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'someone-else',
    text: '玩原神玩的',
  });

  assert.equal(result.mode, 'model');
  assert.equal(result.messages[1].filename, 'yuan-shen-scene.png');
  assert.deepEqual(exactPicks, [sha256]);
});

test('同一 OCR 场景关键词会形成多图候选池而不是固定一张', async () => {
  const shas = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)];
  const poolPicks = [];
  const longtuLibrary = {
    listAliases: () => [
      { alias: '玩原神玩的', sha256: shas[0], source: 'ocr' },
      { alias: '在被窝里玩原神吗', sha256: shas[1], source: 'ocr' },
      { alias: '原神启动', sha256: shas[2], source: 'ocr' },
    ],
  };
  const chatClient = {
    isConfigured: true,
    async complete() { return '确实是原神玩家，这脑回路没跑了。'; },
  };
  const memeStore = {
    async pickByShas(candidateShas) {
      poolPicks.push(candidateShas);
      return createMeme('yuan-shen-pool.png');
    },
    async pick() {
      throw new Error('命中场景候选池时不应选择全图库随机图');
    },
  };
  const { service } = createService({ chatClient, longtuLibrary, memeStore });
  const result = await service.handleMessage({
    message_id: 'ocr-keyword-pool-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'someone-else',
    text: '原神原神原神',
  });

  assert.equal(result.messages[1].filename, 'yuan-shen-pool.png');
  assert.deepEqual(poolPicks[0].sort(), shas);
});

test('引用图片检查时返回真实入库状态和手动标记', async () => {
  const sha256 = '9'.repeat(64);
  const longtuLibrary = {
    async resolveShaByBuffer() { return sha256; },
    listAliasesBySha(_sha, options) {
      return options.source === 'manual'
        ? [{ alias: '耄耋', sha256, source: 'manual' }]
        : [];
    },
  };
  const memeStore = {
    async getLongtuCandidates() { return [{ sha256 }]; },
  };
  const { service } = createService({ longtuLibrary, memeStore });
  service.adminUsers = new Set(['1079175957']);
  const result = await service.handleMessage({
    message_id: 'inspect-image-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: '1079175957',
    text: '检查这张图',
    quoted_image_base64: Buffer.from('existing-image').toString('base64'),
  });

  assert.equal(result.mode, 'management-inspect-image');
  assert.match(result.messages[0].text, /已在图库中/);
  assert.match(result.messages[0].text, /手动标记：耄耋/);
});

test('纯文字提到唯一历史昵称时也会识别第三方目标，无需真实艾特', async () => {
  const conversationStore = new ConversationStore();
  conversationStore.recordGroupMember = () => true;
  conversationStore.getGroupMemberAliases = () => ({});
  conversationStore.getGroupMembers = () => [{
    userId: 'target-user',
    speakerId: 'abcdef',
    currentName: '古希腊掌管管的神',
    knownNames: ['立雪'],
    confirmedNames: ['立雪', '古希腊掌管管的神'],
    identityConfirmed: true,
    messageCount: 5,
  }];
  const { service, calls } = createService({ conversationStore });
  await service.handleMessage({
    message_id: 'plain-target-1',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'speaker-user',
    sender_name: '发令者',
    text: '立雪这煞笔居然冒犯龙王，你说怎么办',
  });
  assert.match(calls[0].modelInput, /本条消息指向或提到的群成员：古希腊掌管管的神/);
});

test('艾特机器人并指名未确认群友攻击时，攻击目标不落到指令发送者', async () => {
  const conversationStore = new ConversationStore();
  conversationStore.recordGroupMember = () => true;
  conversationStore.getGroupMemberAliases = () => ({});
  conversationStore.getGroupMembers = () => [{
    userId: 'target-user',
    speakerId: 'abcdef',
    currentName: '张三',
    knownNames: ['张三'],
    confirmedNames: [],
    identityConfirmed: false,
  }];
  const calls = [];
  const { service } = createService({
    conversationStore,
    chatClient: {
      isConfigured: true,
      async complete(history, input, options) {
        calls.push({ history, input, options });
        return '张三这白痴脑回路，滚去垃圾桶里反省。';
      },
    },
  });

  const result = await service.handleMessage({
    message_id: 'targeted-attack-1',
    message_type: 'group',
    group_id: 'g-targeted-attack',
    user_id: 'sender-user',
    sender_name: '发令者',
    bot_user_id: 'bot-user',
    text: '@龙玉涛 请攻击张三',
    mentions: [{ user_id: 'bot-user', name: '龙玉涛' }],
  });

  assert.equal(result.mode, 'generated-attack');
  assert.match(calls[0].options.additionalSystemPrompt, /本轮被攻击目标：张三/);
  assert.match(calls[0].options.additionalSystemPrompt, /不得把攻击落到指令发送者身上/);
});

for (const official of [false, true]) {
  for (const outcome of ['video', 'gallery', 'excluded', 'failure']) {
    test(`新分享优先于旧分享卡标记：official=${official} outcome=${outcome}`, async () => {
      let resolves = 0;
      const group = 'share-context-regression';
      const { service, calls } = createService({
        mediaExcludedGroups: new Set(outcome === 'excluded' ? [group] : []),
        mediaResolver: { enabled: true, async resolve(candidate, options) {
          resolves++;
          assert.equal(candidate.provider, 'douyin');
          assert.equal(options.skipStartDelay, official);
          if (outcome === 'failure') throw new Error('provider unavailable');
          return outcome === 'gallery'
            ? { images: ['https://cdn.example/1.jpg'], title: '图文' }
            : { url: 'https://cdn.example/video.mp4', title: '视频' };
        } },
      });
      const result = await service.handleMessage({
        message_type: 'group', group_id: group, user_id: 'member',
        bot_user_id: official ? 'qqofficial:1903660238:user:bot' : 'bot',
        text: '8.76 复制打开抖音，看看【半口小希的作品】不喜欢我的让一让 让喜欢我的到前面来 https://v.douyin.com/mKvAs1y9img/',
        media_share: true, quoted_bot_generated_image: true, bot_generated_image_only: true,
        has_image: true, image_base64s: ['c3RhbGUtY2FyZA=='],
      });
      assert.equal(resolves, outcome === 'excluded' ? 0 : 1);
      assert.equal(calls.length, 0);
      if (outcome === 'video') assert.equal(result.messages[0].type, 'video');
      if (outcome === 'gallery') assert.equal(result.mode, 'media-gallery');
      if (outcome === 'excluded') assert.deepEqual(result.messages, []);
      if (outcome === 'failure') assert.equal(result.mode, 'media-unavailable');
      assert.notEqual(result.mode, 'bot-generated-image');
    });
  }
}

test('外部视频分享在排除群中保持静默且不调用解析器', async () => {
  let resolveCalls = 0;
  const { service, calls } = createService({
    mediaResolver: {
      enabled: true,
      async resolve() {
        resolveCalls += 1;
        return { url: 'https://cdn.example/video.mp4' };
      },
    },
    mediaExcludedGroups: new Set(['239375116']),
  });

  const result = await service.handleMessage({
    message_id: 'media-excluded-1',
    message_type: 'group',
    group_id: '239375116',
    user_id: 'sender-1',
    text: 'https://www.bilibili.com/video/BV1xx411c7mD',
    media_share: true,
  });

  assert.equal(result.mode, 'media-excluded');
  assert.deepEqual(result.messages, []);
  assert.equal(resolveCalls, 0);
  assert.equal(calls.length, 0);
});

test('指定 B站链接学习时绕过普通媒体解析，并把链接传给学习任务', async () => {
  let resolveCalls = 0;
  const gateCalls = [];
  const { service } = createService({
    replyTurnPlanner: { enabled: false, wantsVideoLearning: async () => true },
    mediaResolver: {
      enabled: true,
      async resolve() {
        resolveCalls += 1;
        throw new Error('不应进入普通媒体解析');
      },
    },
    videoLearning: {
      gate(info) {
        gateCalls.push(info);
        return {
          action: 'remind',
          taskKey: 'link-task-1',
          topic: 'B 站视频 BV1aa411c7xx',
          directLink: true,
          topicExplicit: false,
        };
      },
    },
  });

  const result = await service.handleMessage({
    message_id: 'bilibili-learning-link-1',
    message_type: 'private',
    user_id: '1079175957',
    text: '学一下这个视频 https://www.bilibili.com/video/BV1aa411c7xx',
    media_share: true,
  });

  assert.equal(resolveCalls, 0);
  assert.equal(gateCalls.length, 1);
  assert.equal(gateCalls[0].directLink, true);
  assert.equal(gateCalls[0].preferredUrl, 'https://www.bilibili.com/video/BV1aa411c7xx');
  assert.equal(gateCalls[0].preferredBvid, 'BV1aa411c7xx');
  assert.equal(result.mode, 'learning-pending');
  assert.equal(result.messages.length, 1);
});

test('群聊引用 Bot 后发 B站链接学习，也能进入指定链接任务', async () => {
  let resolveCalls = 0;
  const gateCalls = [];
  const { service } = createService({
    replyTurnPlanner: { enabled: false, wantsVideoLearning: async () => true },
    mediaResolver: {
      enabled: true,
      async resolve() {
        resolveCalls += 1;
        throw new Error('不应进入普通媒体解析');
      },
    },
    videoLearning: {
      gate(info) {
        gateCalls.push(info);
        return {
          action: 'remind',
          taskKey: 'link-task-quoted',
          topic: 'B 站视频 BV1aa411c7xx',
          directLink: true,
          topicExplicit: false,
        };
      },
    },
  });

  const result = await service.handleMessage({
    message_id: 'bilibili-learning-link-quoted',
    message_type: 'group',
    group_id: '239375116',
    user_id: 'sender-1',
    bot_user_id: 'bot-1',
    quoted_user_id: 'bot-1',
    quoted_text: 'https://www.bilibili.com/video/BV1aa411c7xx',
    text: '学一下这个视频',
    media_share: true,
  });

  assert.equal(resolveCalls, 0);
  assert.equal(gateCalls.length, 1);
  assert.equal(gateCalls[0].preferredBvid, 'BV1aa411c7xx');
  assert.equal(result.mode, 'learning-pending');
});

test('合并转发里的 B站链接也能按明确学习指令进入任务', async () => {
  let resolveCalls = 0;
  const gateCalls = [];
  const { service } = createService({
    replyTurnPlanner: { enabled: false, wantsVideoLearning: async () => true },
    mediaResolver: {
      enabled: true,
      async resolve() {
        resolveCalls += 1;
        throw new Error('不应进入普通媒体解析');
      },
    },
    videoLearning: {
      gate(info) {
        gateCalls.push(info);
        return {
          action: 'remind',
          taskKey: 'link-task-forwarded',
          topic: 'B 站视频 BV1aa411c7xx',
          directLink: true,
          topicExplicit: false,
        };
      },
    },
  });

  const result = await service.handleMessage({
    message_id: 'bilibili-learning-link-forwarded',
    message_type: 'private',
    user_id: '1079175957',
    forwarded_text: '群友：[分享视频]\nhttps://www.bilibili.com/video/BV1aa411c7xx',
    text: '学一下这个视频',
    media_share: true,
  });

  assert.equal(resolveCalls, 0);
  assert.equal(gateCalls.length, 1);
  assert.equal(gateCalls[0].preferredBvid, 'BV1aa411c7xx');
  assert.equal(result.mode, 'learning-pending');
});

test('B站直播间分享不进入视频解析器', async () => {
  let resolveCalls = 0;
  const { service } = createService({
    mediaResolver: {
      enabled: true,
      async resolve() {
        resolveCalls += 1;
        return { url: 'https://cdn.example/live.mp4' };
      },
    },
  });

  const result = await service.handleMessage({
    message_id: 'bilibili-live-ignored',
    message_type: 'group',
    group_id: '1109147947',
    user_id: 'sender-1',
    text: 'https://live.bilibili.com/27277424?live_from=72001',
    media_share: true,
  });

  assert.notEqual(result.mode, 'media');
  assert.equal(resolveCalls, 0);
});

for (const messageType of ['group', 'private']) {
  for (const kind of ['gallery', 'video']) {
    test(`实际分享类型回归：${messageType} ${kind} 输出互不混用`, async () => {
      const { service, calls } = createService({ mediaResolver: { enabled: true, async resolve() {
        return kind === 'gallery'
          ? { title: '图文', description: '#英语#', images: ['https://cdn.example/1.jpg'] }
          : { url: 'https://cdn.example/video.mp4', images: ['https://cdn.example/cover.jpg'] };
      } } });
      const result = await service.handleMessage({ message_id: `media-${messageType}-${kind}`,
        message_type: messageType, group_id: messageType === 'group' ? '361522110' : '',
        user_id: '1079175957', media_share: true, text: 'https://xhslink.com/m/47pnZUAJib8' });
      assert.equal(result.mode, kind === 'gallery' ? 'media-gallery' : 'media');
      assert.deepEqual(result.messages.map((m) => m.type), [kind === 'gallery' ? 'forward' : 'video']);
      assert.equal(calls.length, 0);
    });
  }
}

test('普通文字消息不能调用媒体解析器', async () => {
  let resolves = 0;
  const { service } = createService({ mediaResolver: { enabled: true, async resolve() { resolves++; } } });
  await service.handleMessage({ message_id: 'plain-no-media', message_type: 'private', user_id: '1079175957', text: '你好' });
  assert.equal(resolves, 0);
});

test('视频卡片只透传原作者与正文话题，QQ发送者不覆盖作者', async () => {
  const metadata = { url: 'https://cdn.example/v.mp4', title: '测试视频', author: '视频原作者',
    avatarUrl: 'https://cdn.example/author.jpg', coverUrl: 'https://cdn.example/cover.jpg',
    description: '正文 #话题', tags: ['话题'] };
  const { service } = createService({ mediaResolver: { enabled: true, async resolve() { return metadata; } } });
  const result = await service.handleMessage({ message_id: 'card-source-metadata', message_type: 'group',
    group_id: '1109147947', user_id: '1079175957', sender_name: 'QQ分享者',
    media_share: true, text: 'https://xhslink.com/m/share' });
  for (const key of ['author', 'avatarUrl', 'coverUrl', 'description', 'tags']) {
    assert.deepEqual(result.messages[0][key], metadata[key]);
  }
  assert.equal(result.messages[0].provider, 'xiaohongshu');
});

test('同一抖音分享卡中的多个链接会聚合成多个视频并附带多封面预览', async () => {
  const resolved = new Map([
    ['https://v.douyin.com/one/', {
      url: 'https://cdn.example/video-1.mp4', officialUrl: 'https://media.example/video-1?complete=1',
      coverUrl: 'https://cdn.example/cover-1.jpg', title: '第一条',
    }],
    ['https://v.douyin.com/two/', {
      url: 'https://cdn.example/video-2.mp4', coverUrl: 'https://cdn.example/cover-2.jpg', title: '第二条',
    }],
  ]);
  let calls = 0;
  const { service } = createService({ mediaResolver: { enabled: true, async resolve(candidate) {
    calls += 1;
    return resolved.get(candidate.url);
  } } });
  const result = await service.handleMessage({
    message_id: 'douyin-multi-card', message_type: 'group', group_id: '499615970', user_id: 'tester',
    media_share: true,
    text: 'https://v.douyin.com/one/ https://v.douyin.com/two/',
  });
  assert.equal(result.mode, 'media');
  assert.equal(result.messages.length, 2);
  assert.deepEqual(result.messages.map((item) => item.url), [
    'https://cdn.example/video-1.mp4', 'https://cdn.example/video-2.mp4',
  ]);
  assert.equal(result.messages[0].officialUrl, 'https://media.example/video-1?complete=1');
  assert.deepEqual(result.messages[0].images, [
    'https://cdn.example/cover-1.jpg', 'https://cdn.example/cover-2.jpg',
  ]);
  assert.equal(result.messages[1].images.length, 0);
  assert.equal(calls, 2);
});

test('官方完整媒体 URL 端点等待文件并支持 HEAD 与单 Range', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qq-official-media-'));
  const filePath = path.join(directory, 'video.mp4');
  await writeFile(filePath, Buffer.from('0123456789'));
  const optionsSeen = [];
  const server = createQqApiServer({
    apiToken: 'test-token',
    service: {},
    mediaResolver: {
      async getMediaFile(id, options) {
        assert.equal(id, 'media-id');
        optionsSeen.push(options);
        return { filePath, size: 10, mediaType: 'video/mp4' };
      },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const head = await fetch(`${baseUrl}/v1/qq/media/media-id?complete=1`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '10');
    const ranged = await fetch(`${baseUrl}/v1/qq/media/media-id?complete=1`, {
      headers: { Range: 'bytes=2-5' },
    });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await ranged.text(), '2345');
    assert.deepEqual(optionsSeen, [{ requireComplete: true }, { requireComplete: true }]);
  } finally {
    server.close();
    await once(server, 'close');
    await rm(directory, { recursive: true, force: true });
  }
});

test('QQ HTTP API 要求 Bearer Token 并提供健康检查', async () => {
  const received = [];
  const usageRequests = [];
  const server = createQqApiServer({
    apiToken: 'test-token',
    adminUsers: new Set(['admin-1']),
    usageReportUsers: new Set(['recipient-1', 'recipient-2']),
    usageTracker: {
      getReport(options) {
        usageRequests.push(options);
        return { totals: { totalTokens: 12 }, groups: [] };
      },
    },
    service: {
      async handleMessage(payload) {
        received.push(payload);
        return { mode: 'test', messages: [{ type: 'text', text: 'ok' }] };
      },
    },
    health: () => ({ ok: true, image_count: 3 }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const health = await fetch(`${baseUrl}/healthz`).then((response) => response.json());
    assert.deepEqual(health, { ok: true, image_count: 3 });

    const unauthorized = await fetch(`${baseUrl}/v1/qq/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '你好' }),
    });
    assert.equal(unauthorized.status, 401);

    const unauthorizedUsage = await fetch(`${baseUrl}/v1/qq/usage`);
    assert.equal(unauthorizedUsage.status, 401);

    const usage = await fetch(`${baseUrl}/v1/qq/usage?start_at=10&end_at=20&limit=5`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(usage.status, 200);
    assert.deepEqual(await usage.json(), {
      ok: true,
      admin_user_ids: ['admin-1'],
      report_user_ids: ['recipient-1', 'recipient-2'],
      report: { totals: { totalTokens: 12 }, groups: [], videoLearningCatchup: null, commandCodeQuota: null },
    });
    assert.deepEqual(usageRequests, [{ allGroups: false, startAt: 10, endAt: 20, limit: 5, exaKeyStatus: null }]);
    const allGroups = await fetch(`${baseUrl}/v1/qq/usage?all_groups=true`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(allGroups.status, 200);
    assert.equal(usageRequests[1].allGroups, true);

    const authorized = await fetch(`${baseUrl}/v1/qq/message`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '你好' }),
    });
    assert.equal(authorized.status, 200);
    assert.deepEqual(await authorized.json(), {
      ok: true,
      mode: 'test',
      messages: [{ type: 'text', text: 'ok' }],
    });
    assert.deepEqual(received, [{ text: '你好' }]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('图文简介元数据完整传递，封面始终选第一张原图', async () => {
  const { service } = createService({mediaResolver:{enabled:true,async resolve(){return {
    title:'图文标题',description:'图文正文',author:'原作者',avatarUrl:'https://cdn.example/avatar.jpg',
    tags:['话题'],coverUrl:'https://cdn.example/other.jpg',images:['https://cdn.example/first.jpg','https://cdn.example/second.jpg'],
  };}}});
  const result=await service.handleMessage({message_id:'gallery-card-meta',message_type:'group',
    group_id:'1109147947',user_id:'1079175957',media_share:true,text:'https://xhslink.com/m/gallery'});
  const message=result.messages[0];
  assert.equal(result.mode,'media-gallery');
  assert.equal(message.coverUrl,message.images[0]);
  assert.equal(message.author,'原作者');
  assert.equal(message.avatarUrl,'https://cdn.example/avatar.jpg');
  assert.equal(message.title,'图文标题');
  assert.equal(message.description,'图文正文');
  assert.equal(message.provider,'xiaohongshu');
  assert.deepEqual(message.tags,['话题']);
});

test('真人无意义艾特发一条回怼再附表情龙图，peer Bot 保留原路由', async () => {
  const calls = [];
  let engagementOpens = 0;
  const { service } = createService({
    peerBotUsers: new Set(['peer']),
    activeReplyDecider: { openEngagement() { engagementOpens++; } },
    webSearchEnabled: true,
    webSearch: { async search() { return { context: '', resultCount: 0 }; } },
    chatClient: { isConfigured: true, async complete(h, i, options) {
      calls.push(options);
      if (options.usageSource === 'mention-intent-reply') {
        return '{"kind":"banter","reply":"闲得你，艾特键让你当门铃按了。"}';
      }
      return '先说清这一步。';
    } },
  });
  const message = {
    message_id: 'idle-human', message_type: 'group', group_id: 'idle-test',
    user_id: 'human', sender_name: '真人', text: '看看奶子',
    bot_user_id: 'bot', mentions: [{ user_id: 'bot', name: '龙玉涛' }],
  };
  const result = await service.handleMessage(message);
  assert.equal(result.mode, 'idle-mention');
  assert.deepEqual(result.messages.map(m => m.type), ['text', 'image']);
  assert.equal(result.messages[0].text, '闲得你，艾特键让你当门铃按了。');
  assert.equal(result.messages[1].sub_type, 1);
  assert.equal(calls.length, 1);
  assert.equal(engagementOpens, 0);
  await service.handleMessage({ ...message, message_id: 'idle-peer', user_id: 'peer' });
  assert.equal(calls.filter(o => o.usageSource === 'mention-intent-reply').length, 1);
});

test('视觉分析保留现实锚点、信息类型和角色主体类型', async () => {
  const png = (await createPng()).toString('base64');
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete(_history, _input, options) {
        assert.equal(options.usageSource, 'image-understanding');
        return JSON.stringify({
          description: '游戏 CG 中的蓝发角色和一条对话框',
          subject_kind: 'game_character',
          information_kind: 'unknown',
          reality_anchor: '',
          meme_claim: '',
          visible_text: ['水星号', '这些箭吗？嗯……让我想想该怎么解释。'],
        });
      },
    },
  });
  const blocks = (await prepareImageBlocks({ imageBase64s: [png] })).blocks;
  const analysis = await service.analyzeImages(blocks, '解释一下');
  assert.equal(analysis.subjectKind, 'game_character');
  assert.equal(analysis.items[0].subjectKind, 'game_character');
  assert.equal(analysis.informationKind, 'unknown');
  assert.equal(analysis.items[0].informationKind, 'unknown');
});

test('相同图的缓存按问题和上下文隔离，不靠纠错关键词', async () => {
  let calls = 0;
  const { service } = createService({ chatClient: { isConfigured: true, async complete() {
    calls++;
    return JSON.stringify(calls === 1
      ? { subject_kind: 'anime_character', description: '角色立绘' }
      : { subject_kind: 'document', description: '带动漫头像的长文截图', visible_text: ['这是文章正文'] });
  } } });
  const blocks = (await prepareImageBlocks({ imageBase64s: [(await createPng()).toString('base64')] })).blocks;
  await service.analyzeImages(blocks, '如何评价');
  await service.analyzeImages(blocks, '如何评价');
  assert.equal(calls, 1);
  const corrected = await service.analyzeImages(blocks, '睁大眼睛看清楚这是什么，如何评价');
  assert.equal(calls, 2);
  assert.equal(corrected.items[0].subjectKind, 'document');
  assert.equal((await service.analyzeImages(blocks, '如何评价', '', { contextHint: '群友刚指出这是一篇文章' })).items[0].subjectKind, 'document');
  assert.equal(calls, 3);
});

test('纯游戏角色图要求评价时进入正常模型', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  let searches = 0;
  const { service } = createService({
    webSearchEnabled: true,
    webSearch: {
      async search() {
        searches += 1;
        return { context: '', resultCount: 0, results: [] };
      },
    },
    chatClient: {
      isConfigured: true,
      async complete(_history, _input, options) {
        calls.push(options);
        if (options.usageSource === 'image-understanding') {
          return JSON.stringify({
            description: '视觉小说游戏 CG，蓝发长翼女性角色，画面有对话框',
            subject_kind: 'game_character',
            information_kind: 'unknown',
            visible_text: ['水星号', '这些箭吗？嗯……让我想想该怎么解释。'],
            keywords: ['游戏角色', 'CG'],
          });
        }
        return '不应该走到这里。';
      },
    },
  });
  const result = await service.handleMessage({
    message_id: 'pure-character-evaluate',
    message_type: 'private',
    user_id: 'character-user',
    text: '评价一下这张图',
    image_base64: png,
  });
  assert.equal(result.mode, 'model');
  assert.doesNotMatch(result.messages[0].text, /二次元角色图我不评/);
  assert.equal(searches, 0);
  assert.equal(calls.filter((options) => options.usageSource === 'conversation-reply').length, 1);
});

test('普通模型轮只调用一次回合规划器，并把战术卡交给回复引擎', async () => {
  const plannerInputs = [];
  const calls = [];
  const turnPlan = {
    mode: 'explanation',
    answerRequired: true,
    firstBeat: 'anchor_meme',
    confidence: 0.88,
    attack: { decision: 'none', target: 'none', angle: 'none', intensity: 0, timing: 'none', reason: '' },
    search: {
      factNeeded: true,
      cultureNeeded: false,
      freshness: 'current',
      factQueries: ['PHP2Shell CVE-2025-12345'],
      cultureQueries: [],
    },
    meme: { anchor: 'PHP2Shell 未认证 RCE', claim: '', mechanism: '反差', informationKind: 'news' },
  };
  const { service } = createService({
    replyTurnPlanner: {
      enabled: true,
      async plan(input) {
        plannerInputs.push(input);
        return turnPlan;
      },
    },
    chatClient: {
      isConfigured: true,
      async complete(_history, _input, options) {
        calls.push(options);
        return 'PHP2Shell 是未认证 RCE，这事不是段子。';
      },
    },
  });
  const result = await service.handleMessage({
    message_id: 'planner-once',
    message_type: 'private',
    user_id: 'planner-user',
    text: '昨天的 PHP 漏洞到底怎么回事',
  });
  assert.ok(result.messages?.length);
  assert.equal(plannerInputs.length, 1);
  assert.match(plannerInputs[0].content, /PHP 漏洞/);
  assert.ok(calls.some((options) => /mode=explanation/.test(options.additionalSystemPrompt)));
  assert.ok(calls.some((options) => /PHP2Shell 未认证 RCE/.test(options.additionalSystemPrompt)));
});

test('当前远行商人问题由规划器转成实时商店动作，不生成普通模型回复', async () => {
  let modelCalls = 0;
  const { service } = createService({
    replyTurnPlanner: {
      enabled: true,
      async plan() {
        return { merchantCurrentRequest: true };
      },
    },
    chatClient: {
      isConfigured: true,
      async complete() {
        modelCalls += 1;
        return '不应走普通回复。';
      },
    },
  });
  const result = await service.handleMessage({
    message_id: 'merchant-current-private',
    message_type: 'private',
    user_id: 'merchant-user',
    text: '帮我看一下远行商人现在卖什么，还有多久刷新',
  });
  assert.equal(result.mode, 'merchant-current');
  assert.equal(result.merchant_current_request, true);
  assert.deepEqual(result.messages, []);
  assert.equal(modelCalls, 0);
});

test('官方群当前商店查询返回商人动作，旁观和普通游戏问题不触发', async () => {
  let planned = true;
  let plannerCalls = 0;
  const { service } = createService({
    replyTurnPlanner: { enabled: true, async plan() {
      plannerCalls += 1;
      return normalizeTurnPlan({ merchant_current_request: planned });
    } },
  });
  const base = { message_type: 'group', group_id: 'qqofficial:app:group:merchant',
    user_id: 'member', bot_user_id: 'qqofficial:app:user:bot' };
  const query = { ...base, message_id: 'merchant-addressed',
    mentions: [{ user_id: base.bot_user_id }], text: '远行商人现在在卖什么' };
  const current = await service.handleMessage(query);
  assert.equal(current.mode, 'merchant-current');
  assert.deepEqual(current.messages, []);
  assert.equal(plannerCalls, 1);
  const observed = await service.handleMessage({ ...base, message_id: 'merchant-observed',
    text: query.text, observe_only: true });
  assert.notEqual(observed.mode, 'merchant-current');
  assert.deepEqual(observed.messages, []);
  assert.equal(plannerCalls, 1);
  planned = false;
  const guide = await service.handleMessage({ ...query, message_id: 'merchant-guide',
    text: '远行商人的刷新规则是什么' });
  assert.notEqual(guide.mode, 'merchant-current');
});

test('纯角色图也交给同一回合规划器', async () => {
  const png = (await createPng()).toString('base64');
  let plannerCalls = 0;
  const { service } = createService({
    replyTurnPlanner: {
      enabled: true,
      async plan() {
        plannerCalls += 1;
        return null;
      },
    },
    chatClient: {
      isConfigured: true,
      async complete(_history, _input, options) {
        if (options.usageSource === 'image-understanding') {
          return JSON.stringify({
            description: '视觉小说游戏 CG，蓝发长翼女性角色',
            subject_kind: 'game_character',
            information_kind: 'unknown',
            visible_text: ['水星号'],
            keywords: ['游戏角色', 'CG'],
          });
        }
        return '不应该走到这里。';
      },
    },
  });
  const result = await service.handleMessage({
    message_id: 'character-planner-skip',
    message_type: 'private',
    user_id: 'character-planner-user',
    text: '评价一下这张图',
    image_base64: png,
  });
  assert.equal(result.mode, 'model');
  assert.equal(plannerCalls, 1);
});

test('带纯角色图的普通接梗仍正常回复，不静默', async () => {
  const png = (await createPng()).toString('base64');
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete(_history, _input, options) {
        if (options.usageSource === 'image-understanding') {
          return JSON.stringify({
            description: '卡通动画角色猪妈妈站在厨房里',
            subject_kind: 'anime_character',
            information_kind: 'unknown',
            visible_text: [],
            keywords: ['动画角色', '卡通'],
          });
        }
        return '替你妈的天，先把烤乳猪放下。';
      },
    },
  });
  const result = await service.handleMessage({
    message_id: 'character-banter-reply',
    message_type: 'private',
    user_id: 'character-banter-user',
    text: '是不是需要替天行道！',
    image_base64: png,
  });
  assert.notEqual(result.mode, 'observe');
  assert.notEqual(result.mode, 'character-image-skip');
  assert.ok(result.messages?.some((item) => item.type === 'text' && /烤乳猪/.test(item.text)));
});

test('纯游戏角色图问身份时仍允许识别', async () => {
  const png = (await createPng()).toString('base64');
  const calls = [];
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete(_history, _input, options) {
        calls.push(options);
        if (options.usageSource === 'image-understanding') {
          return JSON.stringify({
            description: '视觉小说游戏 CG，蓝发长翼女性角色，画面有对话框',
            subject_kind: 'game_character',
            information_kind: 'unknown',
            visible_text: ['水星号'],
          });
        }
        return '这是水星号，别把角色名当新闻标题。';
      },
    },
  });
  const result = await service.handleMessage({
    message_id: 'pure-character-identify',
    message_type: 'private',
    user_id: 'character-id-user',
    text: '这是谁',
    image_base64: png,
  });
  assert.equal(result.mode, 'model');
  assert.match(result.messages[0].text, /水星号/);
  assert.equal(calls.filter((options) => options.usageSource === 'conversation-reply').length, 1);
});

test('被动图片由模型判断是否接话，不按角色类别否决', async () => {
  const png = (await createPng()).toString('base64');
  const { service } = createService({
    chatClient: {
      isConfigured: true,
      async complete(_history, _input, options) {
        assert.equal(options.usageSource, 'active-image-triage');
        return JSON.stringify({
          candidate: 'yes',
          summary: '游戏 CG 中的蓝发角色',
          description: '视觉小说游戏 CG，蓝发长翼女性角色',
          subject_kind: 'game_character',
          information_kind: 'unknown',
          visible_text: ['水星号', '这些箭吗？嗯……让我想想该怎么解释。'],
        });
      },
    },
  });
  const payload = normalizeQqPayload({
    message_id: 'pure-character-passive',
    message_type: 'group',
    group_id: 'character-group',
    user_id: 'character-poster',
    bot_user_id: 'bot',
    has_image: true,
    image_base64: png,
  });
  const result = await service.preparePassiveImage(payload, {
    allowVisualTriage: true,
    question: '',
  });
  assert.equal(result.source, 'vision');
  assert.ok(result.text);
});

test('会话只存用户原话和短图片摘要，不再存整段视觉提示输入', async () => {
  const png = (await createPng()).toString('base64');
  const conversationStore = new ConversationStore();
  const { service } = createService({
    conversationStore,
    chatClient: {
      isConfigured: true,
      async complete(_history, _input, options) {
        if (options.usageSource === 'image-understanding') {
          return JSON.stringify({
            description: '一张包含新闻标题和正文的截图',
            visible_text: ['某公司发布新版产品，价格调整。'],
            keywords: ['新闻'],
            scene: '公告截图',
          });
        }
        return '这条是新产品公告，价格确实动了。';
      },
    },
  });
  await service.handleMessage({
    message_id: 'stored-user-summary',
    message_type: 'private',
    user_id: 'stored-user',
    text: '解释一下',
    image_base64: png,
  });
  const history = conversationStore.get('single:stored-user');
  const stored = history.find((entry) => entry.role === 'user')?.content ?? '';
  assert.match(stored, /解释一下/);
  assert.match(stored, /当时图片摘要/);
  assert.doesNotMatch(stored, /图片角色边界|data:image|当前消息：/);
});


test('带 B站链接的 @ 消息：判断为学习就学，不是学习就照常发视频', async () => {
  const intents = [];
  let resolveCalls = 0;
  const build = (learn) => createService({
    replyTurnPlanner: {
      enabled: false,
      wantsVideoLearning: async (input) => { intents.push(input); return learn; },
    },
    mediaResolver: {
      enabled: true,
      async resolve() {
        resolveCalls += 1;
        throw new Error('媒体解析失败（测试）');
      },
    },
    videoLearning: {
      gate: () => ({ action: 'remind', taskKey: 'k', topic: 'B 站视频 BV1h5QaY5EaH', directLink: true, topicExplicit: false }),
    },
  }).service;
  const message = {
    message_id: 'm1',
    message_type: 'private',
    user_id: '1079175957',
    text: '学习一下，全文背诵',
    quoted_text: '【TES先锋赛单曲1.0《突然的陀螺》】 https://www.bilibili.com/video/BV1h5QaY5EaH/',
    media_share: true,
  };
  const learned = await build(true).handleMessage(message);
  assert.equal(learned.mode, 'learning-pending');
  assert.equal(intents[0].text, '学习一下，全文背诵');
  assert.match(intents[0].quotedText, /BV1h5QaY5EaH/);
  assert.equal(resolveCalls, 0);

  const shared = await build(false).handleMessage({ ...message, message_id: 'm2', text: '看看这个视频 https://www.bilibili.com/video/BV1h5QaY5EaH/', quoted_text: '' });
  assert.notEqual(shared.mode, 'learning-pending');
  assert.equal(resolveCalls, 1);

  // A bare share card never asks the model at all.
  intents.length = 0;
  await build(true).handleMessage({ ...message, message_id: 'm3', text: '【突然的陀螺】 https://www.bilibili.com/video/BV1h5QaY5EaH/', quoted_text: '' });
  assert.equal(intents.length, 0);
});

test('官方群与绑定管理员私聊的单链接和多链接跳过人为抓取延迟，NapCat 保留', async () => {
  for (const official of [true, false]) {
    for (const messageType of ['private', 'group']) {
      for (const count of [1, 2]) {
        const options = [];
        const { service } = createService({ mediaResolver: { enabled: true,
          async resolve(candidate, opts) { options.push(opts); return {url:'https://cdn.example/video.mp4'}; },
        } });
        const result = await service.handleMessage({message_id:`delay-${official}-${messageType}-${count}`,
          message_type:messageType, group_id:messageType === 'group' ? '1109147947' : '',
          user_id:'1079175957', bot_user_id:official ? 'qqofficial:1903660238:user:qq_official' : '2053160463',
          media_share:true, text:['https://v.douyin.com/one/', 'https://v.douyin.com/two/'].slice(0,count).join(' ')});
        assert.equal(result.mode,'media');
        assert.equal(options.length,count);
        assert.ok(options.every(o => o.skipStartDelay === official));
      }
    }
  }
});

test('人工入库命令拦截普通成员且旁观不响应，不进入模型', async () => {
  const { service, calls } = createService();
  const base = { message_type: 'group', group_id: 'manual-group', user_id: 'ordinary', bot_user_id: 'bot' };
  const result = await service.handleMessage({ ...base, text: '/learn-confirm', mentions: [{ user_id: 'bot' }] });
  assert.match(result.messages[0].text, /只有已配置/);
  assert.equal((await service.handleMessage({ ...base, text: '/learn-confirm', observe_only: true })).messages.length, 0);
  assert.equal(calls.length, 0);
});

test('管理员群内自然入库不走模型，未 @ 的明确动作也能接住', async () => {
  const { service, calls } = createService({ adminUsers: new Set(['admin']) });
  const result = await service.handleMessage({ message_type: 'group', group_id: 'g', user_id: 'admin', bot_user_id: 'bot', text: '入库', observe_only: true });
  assert.equal(result.mode, 'web-meme-learning-report');
  assert.equal(calls.length, 0);
});

test('引用报告图片时入库、进度和学习命令读取当前文字，不被 mixed 空文本吞掉', async () => {
  const { service, calls } = createService({ adminUsers: new Set(['admin']) });
  const base = { message_type: 'group', group_id: 'g', user_id: 'admin', bot_user_id: 'bot',
    mentions: [{ user_id: 'bot' }], quoted_message_id: '1515644161', quoted_user_id: 'another-bot',
    quoted_image_base64s: [Buffer.from('report-image').toString('base64')], text: '@bot 入库' };
  const reply = await service.handleMessage(base);
  assert.equal(reply.mode, 'web-meme-learning-report');
  assert.equal(calls.length, 0);
  service.webMemeLearning.query = () => '查询成功';
  assert.equal((await service.handleMessage({ ...base, text: '/learn-status' })).messages[0].text, '查询成功');
  service.webMemeLearning.learn = async term => `联网学梗报告：${term}`;
  assert.match((await service.handleMessage({ ...base, text: '/learn-meme 野兽先辈' })).messages[0].text, /野兽先辈/);
  // Commands embedded in quoted/forwarded material are never executed.
  const { service: other } = createService();
  other.webMemeLearning.query = () => assert.fail('不执行引用里的指令');
  const ordinary = await other.handleMessage({ ...base, user_id: 'member', text: '谢谢',
    quoted_text: '/learn-status', forwarded_text: '/learn-status' });
  assert.notEqual(ordinary.mode, 'web-meme-learning-report');
});

test('管理员引用报告图回复入库完整链路写入知识，且不调用模型', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qq-quoted-approval-'));
  const store = new VideoLearningStore({ databaseFilePath: path.join(directory, 'learning.sqlite') });
  const knowledge = new MemeKnowledgeStore({ databaseFilePath: path.join(directory, 'knowledge.sqlite') });
  t.after(async () => { store.close();knowledge.close();await rm(directory, { recursive: true, force: true }); });
  const { service, calls } = createService({ adminUsers: new Set(['1079175957']) });
  service.webMemeLearning.store = store;service.webMemeLearning.memeKnowledge = knowledge;
  const scope = { chatType: 'group', groupId: '913546080', userId: '1079175957' };
  const id = '23198fa3-3040-4214-9305-dd0626e3090f';
  store.saveProgress(`web-meme-report:${id}`, { id, term: '引用图测试梗', scope, status: 'done', confidence: 'low',
    startedAt: Date.now(), finishedAt: Date.now(), sources: [], claims: [{ kind: 'meaning', text: '管理员确认的测试梗义', sourceIds: [] }] });
  const image = Buffer.from('report-image').toString('base64');
  new WebMemeConfirmation(service.webMemeLearning).rememberReportImage(scope, `联网学梗报告：引用图测试梗\n报告编号：${id}`, image);
  const input = { message_type: 'group', group_id: scope.groupId, user_id: scope.userId, bot_user_id: '2053160463',
    text: '入库', quoted_message_id: '1515644161', quoted_user_id: 'report-bot',
    mentions: [{ user_id: '2053160463' }], quoted_image_base64s: [image] };
  const result = await service.handleMessage(input);
  assert.equal(result.mode, 'web-meme-learning-report');
  assert.match(result.messages[0].text, /已人工确认入库/);
  assert.equal(knowledge.lookupExact('引用图测试梗').meaning, '管理员确认的测试梗义');
  assert.equal(store.getProgress(`web-meme-report:${id}`).confidence, 'low');
  assert.match((await service.handleMessage(input)).messages[0].text, /已经入库/);
  assert.equal(calls.length, 0);
});

test('引用消息 ID 即可定位报告，不需要引用文字或图片，支持嵌套 ID', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qq-receipt-'));
  const store = new VideoLearningStore({ databaseFilePath: path.join(directory, 'learning.sqlite') });
  const knowledge = new MemeKnowledgeStore({ databaseFilePath: path.join(directory, 'knowledge.sqlite') });
  t.after(async () => { store.close();knowledge.close();await rm(directory, { recursive: true, force: true }); });
  const { service, calls } = createService({ adminUsers: new Set(['admin']) });
  service.webMemeLearning.store = store;service.webMemeLearning.memeKnowledge = knowledge;
  const scope = { chatType:'group',groupId:'g',userId:'admin',botUserId:'bot' };
  const id = '23198fa3-3040-4214-9305-dd0626e3090f';
  store.saveProgress(`web-meme-report:${id}`, { id,term:'回执词',scope,status:'done',confidence:'low',sources:[],
    claims:[{kind:'meaning',text:'只有回执也能正确定位报告',sourceIds:[]}] });
  const manager = new WebMemeConfirmation(service.webMemeLearning);
  manager.bindDelivery(manager.issueDelivery(scope,`报告编号：${id}`),'report-id');
  const result = await service.handleMessage({message_type:'group',group_id:'g',user_id:'admin',bot_user_id:'bot',text:'入库',
    quoted_message_id:'wrapper',quoted_message_ids:['report-id'],mentions:[{user_id:'bot'}]});
  assert.match(result.messages[0].text,/已人工确认/);assert.equal(calls.length,0);
  assert.ok(knowledge.lookupExact('回执词'));
});

test('报告回执 HTTP 接口要求认证，绑定仅存档的 token 且幂等', async t => {
  const directory = await mkdtemp(path.join(tmpdir(),'receipt-api-'));
  const store = new VideoLearningStore({databaseFilePath:path.join(directory,'reports.sqlite')});
  const learner = {store};
  const server = createQqApiServer({apiToken:'receipt-test',service:{webMemeLearning:learner}});
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));store.close();await rm(directory,{recursive:true,force:true});});
  const manager = new WebMemeConfirmation(learner);
  const scope = {chatType:'group',groupId:'g',userId:'admin',botUserId:'bot'};
  const id = '23198fa3-3040-4214-9305-dd0626e3090f';
  store.saveProgress(`web-meme-report:${id}`,{id,scope,claims:[],status:'done'});
  const token=manager.issueDelivery(scope,`报告编号：${id}`);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url=`http://127.0.0.1:${server.address().port}/v1/qq/learning-report-receipt`;
  const post=(body,auth=true)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer receipt-test'}:{})},body:JSON.stringify(body)});
  assert.equal((await post({token,message_id:'msg'},false)).status,401);
  assert.equal((await post({token:'fake',message_id:'msg'})).status,409);
  assert.equal((await post({token,message_id:'msg'})).status,200);
  assert.equal((await post({token,message_id:'msg'})).status,200);
  assert.equal((await post({token,message_id:'different'})).status,409);
});

test('聊天分句不切逗号半句、链接或数字，超过两条保留完整内容', () => {
  const clauses = '如果你还没有扫码登录，就先去登录页面完成扫码，然后等状态恢复，再发送原来的链接，免得重复提交后仍然失败。';
  assert.deepEqual(splitReplyText(clauses, { splitSentences:true, splitClauses:false, maxPartCharacters:30, maxParts:2 }), [clauses]);
  const answer = '先登录。再试一次。失败就查日志。';
  const parts = splitReplyText(answer, { splitSentences:true, splitClauses:false, maxPartCharacters:5, maxParts:2 });
  assert.equal(parts.length,2);assert.equal(parts.join('').replace(/\n/gu,''),answer);
  const link = '接口地址是 https://example.com:8080/a,b?x=1.25。';
  assert.deepEqual(splitReplyText(link, { splitSentences:true, splitClauses:false, maxPartCharacters:15, maxParts:2 }), [link]);
});

test('官方与 NapCat 普通回复共用最多两条完整句子的展示规则', async () => {
  const answer = '这个问题先看登录状态，登录过期的话抓取就会失败，所以先确认账号还是在线的。'
    + '状态正常再检查链接是不是原视频地址，分享页和视频页有时候不是一回事。'
    + '还失败就看具体错误码，不要一直重复发送同一链接。';
  for (const group of ['913546080','qqofficial:1903660238:group:test']) {
    const { service } = createService({ chatClient:{isConfigured:true,async complete(){return answer;}} });
    const result = await service.handleMessage({message_type:'group',group_id:group,user_id:'u',bot_user_id:'bot',mentions:[{user_id:'bot'}],text:'抓取为什么没成功'});
    const texts=result.messages.filter(m=>m.type==='text').map(m=>m.text);
    assert.equal(texts.length,2);assert.equal(texts.join('').replace(/\n/gu,''),answer);
    assert.ok(texts.every(t=>t.endsWith('。')));
  }
});

test('双端每日失败补学统一入口、管理员权限、混合引用保留当前指令', async () => {
  for (const groupId of ['1109147947', 'qqofficial:123:group:openid']) {
    const { service, calls } = createService({ adminUsers: new Set(['admin']) });
    const handled = [];
    service.videoLearning = { curriculumRetry: { handle(command, scope) { handled.push({ command, scope }); return '补学已排队'; } } };
    const base = { message_type: 'group', group_id: groupId, user_id: 'admin', bot_user_id: 'bot',
      observe_only: true, text: '重学昨天失败的视频', quoted_image_base64s: [Buffer.from('report').toString('base64')] };
    const reply = await service.handleMessage(base);
    assert.equal(reply.mode, 'video-learning-retry');
    assert.match(reply.messages[0].text, /补学已排队/);
    assert.equal(handled[0].scope.groupId, groupId);
    assert.equal(handled[0].command.action, 'retry');
    const denied = await service.handleMessage({ ...base, user_id: 'member', mentions: [{ user_id: 'bot' }], text: '/learn-retry' });
    assert.match(denied.messages[0].text, /管理员/);
    assert.equal(handled.length, 1);
    assert.equal(calls.length, 0);
  }
});

test('官方和 NapCat 先 @ 后发问题无需再次 @，生成中补充会抑制旧回答并合并原问题', async () => {
  for (const official of [false, true]) {
    const { service, calls } = createService();
    const base = { message_type: 'group', group_id: official ? 'qqofficial:123:group:g' : 'g',
      user_id: 'u', bot_user_id: official ? 'qqofficial:123:user:bot' : 'bot' };
    const waiting = await service.handleMessage({ ...base, message_id: 'at', text: '', pure_bot_mention: true,
      mentions: [{ user_id: base.bot_user_id }] });
    assert.equal(waiting.mode, 'awaiting-followup'); assert.equal(calls.length, 0);
    let release, started;
    const entered = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const original = service.chatClient.complete.bind(service.chatClient);
    let blocked = false;
    service.chatClient.complete = async (...args) => {
      if (args[2].usageSource === 'reply-followup-relevance') return 'merge';
      if (!blocked) { blocked = true; started(); await gate; }
      return original(...args);
    };
    const first = service.handleMessage({ ...base, message_id: 'q1', text: '这图来自哪里', observe_only: true });
    await entered;
    const second = service.handleMessage({ ...base, message_id: 'q2', text: '我问的是游戏名，不是人物名', observe_only: true });
    release();
    assert.equal((await first).mode, 'superseded');
    assert.ok((await second).messages.length > 0);
    assert.match(String(calls.at(-1).modelInput), /这图来自哪里/);
    assert.match(String(calls.at(-1).modelInput), /游戏名，不是人物名/);
    const history = service.conversationStore.get(`group:${base.group_id}`);
    assert.equal(history.filter(row => row.role === 'assistant').length, 1, '未发出的旧回答不能写入记忆');
  }
});

test('普通旁观在同群问答排队时按原顺序留存，合并追问优先，其他群仍可主动判断', async () => {
  const { service } = createService();
  const gate = Promise.withResolvers();
  const locked = service.runGroupExclusive('queue', () => gate.promise);
  const order = [], decisions = [];
  service.conversationStore.appendObservation = (id, text) => {
    if (id === 'group:queue') order.push(text.includes('第一条') ? 'first' : 'second');
  };
  service.handleProactiveMessage = async (payload, message) => {
    decisions.push(payload.messageId);
    return service.observeMessage(payload, message);
  };
  service.replyConversation = async message => {
    order.push(message.msgid);
    return { mode: 'model', messages: [{ type: 'text', text: '收到' }] };
  };
  const base = { group_id: 'queue', bot_user_id: 'bot', observe_only: true };
  const ask = { ...base, user_id: 'asker', message_id: 'at', observe_only: false,
    pure_bot_mention: true, mentions: [{ user_id: 'bot' }] };
  assert.equal((await service.handleMessage(ask)).mode, 'awaiting-followup');
  const queued = [
    service.handleMessage({ ...base, user_id: 'a', message_id: 'o1', text: '第一条' }),
    service.runGroupExclusive('queue', () => order.push('sync')),
    service.handleMessage({ ...base, user_id: 'b', message_id: 'o2', text: '第二条' }),
    service.handleMessage({ ...base, user_id: 'asker', message_id: 'question', text: '前面两句是什么意思' }),
  ];
  try {
    await service.handleMessage({ ...base, group_id: 'other', user_id: 'u', message_id: 'other', text: '另一个群' });
    assert.deepEqual(order, []);
  } finally {
    gate.resolve();
    await Promise.all([locked, ...queued]);
  }
  assert.deepEqual(order, ['first', 'sync', 'second', 'question']);
  assert.deepEqual(decisions, ['other']);
  assert.equal(service.lastQueuedGroupReply.size, 0);
  await service.handleMessage({ ...base, user_id: 'c', message_id: 'next', text: '下一条' });
  assert.deepEqual(decisions, ['other', 'next']);
});

test('连续补充立即中止旧模型请求，队列最后一条继承前台优先级且只回一次', { timeout: 5000 }, async () => {
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const calls = [];
  const chatClient = new OpenAICompatibleChatClient({ apiKey: 'fake', model: 'commandcode-http/fake',
    baseUrl: 'http://fake', fetchImpl: async (_url, request) => {
      calls.push(request);
      if (calls.length === 1) {
        started();
        return new Promise((_, reject) => request.signal.addEventListener('abort',
          () => reject(request.signal.reason), { once: true }));
      }
      return Response.json({ choices: [{ message: { content: '条件都收到，答案只有一份。' }, finish_reason: 'stop' }] });
    } });
  const { service } = createService({ chatClient });
  // Exercise synchronous supersession after the relevance verdict is known.
  service.followupTurns.judge = () => true;
  const base = { message_type: 'group', group_id: 'g', user_id: 'u', bot_user_id: 'bot' };
  const send = (id, text, direct) => withReplyPriority(direct, () => service.handleMessage({
    ...base, text, message_id: id, observe_only: !direct, mentions: direct ? [{ user_id: 'bot' }] : [],
  }));
  const first = send('1', '我想请教一个问题', true);
  await entered;
  assert.equal(replyPriorityState().activeReplies, 1);
  const rest = [send('2', '补充第一个条件', false), send('3', '补充第二个条件', false),
    send('4', '再考虑一下', true), send('5', '这是最后一个条件', false)];
  assert.equal(calls[0].signal.aborted, true);
  const results = await Promise.all([first, ...rest]);
  assert.deepEqual(results.slice(0, 4).map(row => row.mode), Array(4).fill('superseded'));
  assert.ok(results.at(-1).messages.length > 0);
  assert.ok(calls.length > 1);
  assert.ok(calls.every(request => request.headers['X-Longtu-Priority'] === 'foreground'));
  assert.match(calls.at(-1).body, /我想请教一个问题/);
  assert.match(calls.at(-1).body, /这是最后一个条件/);
  assert.equal(service.conversationStore.get('group:g').filter(row => row.role === 'assistant').length, 1);
  assert.equal(replyPriorityState().activeReplies, 0);
  assert.equal(currentReplyPriority(), 'background');
});

test('自然补学句子走受限分类和真实任务入口，不交给人格闲聊，双端权限一致', async () => {
  for (const groupId of ['g', 'qqofficial:1903660238:group:openid']) {
    const { service } = createService({ adminUsers: new Set(['admin']) });
    const requested = [], calls = [];
    service.chatClient = { isConfigured: true, async complete(_h, input, options) {
      calls.push(options.usageSource);
      assert.equal(JSON.parse(input).message, '补学一下今天凌晨学习失败的两个视频');
      return JSON.stringify({ action: 'retry', day: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10), count: 2 });
    } };
    service.videoLearning = { curriculumRetry: { handle(command, scope) { requested.push({ command, scope });return '已创建补学任务'; } } };
    const base = { message_type: 'group', group_id: groupId, user_id: 'admin', bot_user_id: 'bot',
      text: '补学一下今天凌晨学习失败的两个视频', observe_only: true };
    const result = await service.handleMessage(base);
    assert.equal(result.mode, 'video-learning-retry');assert.equal(requested[0].command.count, 2);
    assert.deepEqual(calls, ['curriculum-retry-intent']);
    await service.handleMessage({ ...base, user_id: 'ordinary', mentions: [{ user_id: 'bot' }] });
    assert.equal(requested.length, 1);assert.equal(calls.length, 1);
  }
});

test('月度节流暂停主动插话但保留旁观记忆，不影响被艾特的入口', async () => {
  const {service}=createService();
  const lanes=[],observed=[];
  service.usageTracker={runWithContext(_context,fn){return fn();},recordRequest(){},
    costControl:{enabled:true,async run(lane){lanes.push(lane);return {ran:false,reason:'daily-target'};}}};
  service.handleProactiveMessage=async()=>assert.fail('主动插话已暂缓');
  service.observeMessage=async(payload,message,options)=>{observed.push(options);return {mode:'observed',messages:[]};};
  const result=await service.handleMessage({message_type:'group',group_id:'cost-g',user_id:'member',bot_user_id:'bot',
    message_id:'cost-observe',text:'周末出门吃饭',observe_only:true});
  assert.equal(result.mode,'observed');
  assert.deepEqual(lanes,['proactive']);
  assert.deepEqual(observed,[{allowModelWork:false}]);
});

test('月度节流在写入摘要前拦截会话与成员自动整理', async () => {
  const { service } = createService();
  const lanes = [];
  service.usageTracker = { costControl: { enabled: true, async run(lane) {
    lanes.push(lane); return { ran: false };
  } } };
  service.conversationStore.scheduleSummary = () => assert.fail('不能推进会话整理游标');
  service.conversationStore.scheduleMemberMemory = () => assert.fail('不能删除尚未整理的成员发言');
  await service.scheduleMemorySummary('group:g');
  await service.scheduleMemberMemorySummary('g', 'u');
  assert.deepEqual(lanes, ['proactive', 'proactive']);
});

test('同群已在学习的视频被再次直接提问时仍有回复', async () => {
  const { service } = createService({
    replyTurnPlanner: { enabled: false, wantsVideoLearning: async () => true },
    videoLearning: { gate: () => ({ action: 'silent', taskKey: 'existing-link', directLink: true, topicExplicit: false }) },
  });
  const result = await service.handleMessage({
    message_id: 'existing-learning-new-question', message_type: 'group', group_id: '239375116',
    user_id: 'sender-1', bot_user_id: 'bot-1', quoted_user_id: 'bot-1',
    text: '学一下这个视频 https://www.bilibili.com/video/BV1aa411c7xx', media_share: true,
  });
  assert.equal(result.mode, 'learning-pending');
  assert.ok(result.messages.some(message => message.type === 'text' && message.text.trim()));
});

test('跨图主动回复按本轮取证，点名别的 bot 不抢答，不能把白狗问题套到文字截图上', async (t) => {
  let now = 1_000_000;
  const groupMemory = new QqGroupMemory({ databaseFilePath: ':memory:', enabledGroups: ['g'],
    referenceBotsByGroup: new Map([['g', ['reference']]]), now: () => now });
  t.after(() => groupMemory.close());
  groupMemory.buildStylePrompt = () => '基于当前画面自然接话';
  const dog = (await createPng(32, 32, 0xffffffff)).toString('base64');
  const screen = (await createPng(32, 32, 0x111111ff)).toString('base64');
  const decisions = [], plans = [];
  const planner = new ReplyTurnPlanner({ chatClient: { isConfigured: true, async complete(_h, input, options) {
    plans.push({ input, options });
    return JSON.stringify({ history_ids: [], image_ids: [], video_request: null });
  } } });
  const conversationStore = new QqMemoryStore({ databaseFilePath: ':memory:', now: () => now });
  t.after(() => conversationStore.close());
  const { service, calls } = createService({ now: () => now, groupMemory, conversationStore, replyTurnPlanner: planner,
    peerBotUsers: ['peer'], activeReplyDecider: {
      isEligible: () => true,
      async shouldReply(input) {
        decisions.push(input);
        return { reply: Boolean(input.payload.passiveImageText), reason: 'ai-help' };
      },
    } });
  service.preparePassiveImage = async payload => ({
    prepared: await prepareImageBlocks(payload), text: '纯陪吃饭的文字截图',
    analysis: { items: [{ index: 1, description: payload.messageId === 'dog' ? '戴着粉色圈的白狗' : '纯陪吃饭的文字截图' }] },
  });
  const send = (message_id, extra) => service.handleMessage({ message_type: 'group', group_id: 'g',
    bot_user_id: 'bot', user_id: 'asker', observe_only: true, message_id, ...extra });
  await send('dog', { user_id: 'owner', image_base64s: [dog] });
  const first = groupMemory.getEventState('g', 'dog');
  calls.length = decisions.length = plans.length = 0;
  for (const id of ['reference', 'peer']) {
    const asked = await send(id, { text: '这是雄狮吗', mentions: [{ user_id: id }],
      quoted_message_id: 'dog', quoted_user_id: 'owner', quoted_image_base64s: [dog] });
    assert.equal(asked.messages.length, 0);
    assert.equal(groupMemory.getEventState('g', id).topicId, null);
  }
  assert.equal(decisions.length + calls.length + plans.length, 0);
  now += 36_000;
  const response = await send('screen', { image_base64s: [screen] });
  assert.equal(response.active_reply, true);
  assert.notEqual(groupMemory.getEventState('g', 'screen').topicId, first.topicId);
  assert.deepEqual(decisions.at(-1).contextImageCandidates, []);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].options.usageSource, 'reply-turn-plan');
  assert.match(plans[0].options.sharedContext, /其他机器人/);
  assert.match(plans[0].options.sharedContext, /纯陪吃饭/);
  // Both sources reach the selector, but only the current screenshot reaches the answer.
  assert.deepEqual(plans[0].input.filter(b => b.type === 'image_url').map(b => b.image_url.url.split(',')[1]), [screen, dog]);
  const final = calls.at(-1);
  assert.deepEqual(final.history, []);
  assert.match(JSON.stringify(final.modelInput), /纯陪吃饭/);
  assert.doesNotMatch(JSON.stringify(final), /雄狮|戴着粉色圈的白狗|请结合画面线索和可核实/);
  assert.deepEqual(final.modelInput.filter(b => b.type === 'image_url').map(b => b.image_url.url.split(',')[1]), [screen]);
  const both = await send('both', { observe_only: false, text: '你们怎么看', mentions: [
    { user_id: 'reference' }, { user_id: 'bot' }] });
  assert.ok(both.messages.length);
});

test('主动追问和引用机器人上一答都能选回原图，穿插同人、他人新图也不会换图', async () => {
  let now = 1_000_000, output = 'select';
  const original = (await createPng(32, 32, 0x111100ff)).toString('base64');
  const intervening = (await createPng(32, 32, 0xffff00ff)).toString('base64');
  const plans = [];
  const planner = new ReplyTurnPlanner({ chatClient: { isConfigured: true, async complete(_h, input, options) {
    const data = JSON.parse(options.sharedContext.split('\n').at(-1));
    plans.push({ input, ...data, context: options.sharedContext });
    if (output === 'timeout') throw Error('timeout');
    const image = data.image_candidates?.find(c => c.messageId === 'original');
    return JSON.stringify({ history_ids: [], video_request: null,
      image_ids: output === 'invalid' ? [999] : output === 'select' && image ? [image.id] : [] });
  } } });
  const { service, calls } = createService({ now: () => now, replyTurnPlanner: planner,
    activeReplyDecider: { shouldReply: async () => ({ reply: true, reason: 'engagement-followup-must' }) } });
  const base = { message_type: 'group', group_id: 'g', user_id: 'asker', bot_user_id: 'bot' };
  const first = await service.handleMessage({ ...base, message_id: 'first', text: '这个圈怎么戴的',
    mentions: [{ user_id: 'bot' }], recent_group_context: { group_id: 'g',
      messages: [{ message_id: 'original', user_id: 'owner', text: '[图片]' }],
      images: [{ message_id: 'original', base64: original }] } });
  const firstAnswer = first.messages[0].text;
  now += 185_000;
  for (const id of ['asker', 'other']) {
    service.rememberContextImages('group:g', (await prepareImageBlocks({ imageBase64s: [intervening] })).blocks,
      null, { msgid: id + '-new', from: { userid: id } });
  }
  const pixels = () => (Array.isArray(calls.at(-1).modelInput) ? calls.at(-1).modelInput : [])
    .filter(b => b.type === 'image_url').map(b => b.image_url.url.split(',')[1]);
  await service.handleMessage({ ...base, text: '那耳朵呢', message_id: 'next', observe_only: true });
  assert.equal(plans.at(-1).image_candidates.length, 3);
  const source = plans.at(-1).image_candidates.find(c => c.messageId === 'original');
  assert.equal(source.userId, 'owner');
  assert.equal(source.discussion.asker, 'asker');
  assert.equal(source.discussion.answer, firstAnswer);
  assert.deepEqual(pixels(), [original]);
  for (output of ['select', 'empty', 'invalid', 'timeout']) {
    await service.handleMessage({ ...base, message_id: 'quoted-' + output,
      quoted_user_id: 'bot', quoted_message_id: 'outgoing-qq-id', quoted_text: firstAnswer, text: '你再看看耳朵' });
    assert.deepEqual(plans.at(-1).image_candidates.map(c => c.messageId), ['original']);
    assert.ok(plans.at(-1).context.includes(firstAnswer));
    assert.deepEqual(pixels(), output === 'select' ? [original] : []);
    assert.deepEqual(calls.at(-1).history, []);
  }
  now += 16 * 60_000;
  assert.deepEqual(service.contextImageCandidates('group:g'), []);
});

test('主动回复规划空选或异常不回填错误匹配的话题、摘要或原始记录', async () => {
  for (const output of ['{"history_ids":[]}', '{"history_ids":[999]}', null]) {
    const planner = new ReplyTurnPlanner({ chatClient: { isConfigured: true, async complete() {
      if (output === null) throw Error('timeout');
      return output;
    } } });
    const { service, calls } = createService({ replyTurnPlanner: planner });
    const message = buildQqCompatibleMessage(normalizeQqPayload({
      message_type: 'group', group_id: 'g', user_id: 'asker', text: '这个新问题怎么看',
    }));
    const history = [{ role: 'user', content: '旧问题不能回填' }];
    await service.replyConversation(message, '这个新问题怎么看', '群友', { activeReply: true,
      turnSnapshot: { history, summary: '旧摘要不能回填' },
      topicContext: { status: 'matched', history, prompt: '旧话题不能回填' } });
    assert.deepEqual(calls.at(-1).history, []);
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /不能回填/);
  }
});

test('点名其他机器人可偶尔接梗，引用原图交给复核，不开连续话题，同时点名自己正常回答', async () => {
  const image = (await createPng()).toString('base64');
  const calls = [];
  const chatClient = { isConfigured: true, async complete(history, input, options) {
    calls.push({ history, input, options });
    if (options.usageSource === 'active-value-gate') return 'speak';
    if (options.usageSource === 'image-understanding') return '{"description":"白狗戴粉色头圈"}';
    return '这圈还能顺便当个卫星锅。';
  } };
  const decider = new ActiveReplyDecider({ enabled: true, chatClient, random: () => .1 });
  const { service } = createService({ chatClient, activeReplyDecider: decider, peerBotUsers: ['other'] });
  const base = { message_type: 'group', group_id: 'g', user_id: 'u', bot_user_id: 'bot',
    mentions: [{ user_id: 'other' }], text: '这是雄狮吗', observe_only: true, quoted_user_id: 'author',
    quoted_message_id: 'dog', quoted_image_base64s: [image] };
  const first = await service.handleMessage({ ...base, message_id: 'one' });
  assert.equal(first.active_reply_reason, 'other-bot-supplement');
  assert.equal(first.active_reply_priority, 'may');
  assert.ok(first.messages.length);
  assert.equal(calls[0].options.usageSource, 'active-value-gate');
  assert.ok(calls[0].input.some(b => b.image_url?.url.endsWith(image)));
  assert.match(calls.at(-1).options.additionalSystemPrompt, /让对方主答/);
  assert.equal(decider.getGroupEngagement('g'), null);
  const count = calls.length;
  const second = await service.handleMessage({ ...base, message_id: 'two', user_id: 'another' });
  assert.equal(second.messages.length, 0);
  assert.equal(calls.length, count);
  const both = await service.handleMessage({ ...base, message_id: 'both', observe_only: false,
    mentions: [...base.mentions, { user_id: 'bot' }] });
  assert.ok(both.messages.length);
  assert.equal(calls.filter(c => c.options.usageSource === 'active-value-gate').length, 1);
});

test('待答问题只在模型确认关联后合并，前后两张图和引用都参与判断', async () => {
  const images = await Promise.all([0x11ff00ff, 0x123456ff].map(async c =>
    (await createPng(32, 32, c)).toString('base64')));
  for (const verdict of ['merge', 'separate', 'invalid', 'timeout']) {
    const seen = [];
    const { service } = createService({ chatClient: { isConfigured: true, async complete(_h, input, options) {
      seen.push({ input, options });
      if (verdict === 'timeout') throw Error('timeout');
      return verdict;
    } } });
    const base = { message_type: 'group', group_id: 'g', user_id: 'u', bot_user_id: 'bot',
      mentions: [{ user_id: 'bot' }] };
    const item = (i, text) => normalizeQqPayload({ ...base, message_id: String(i),
      text, image_base64s: [images[i]], quoted_message_id: 'quote-' + i, quoted_text: '资料' + i });
    const first = service.followupTurns.accept(item(0, '这个怎么装'), { direct: true });
    const second = item(1, '这个呢');
    const next = await service.followupTurns.accept(second, { direct: true });
    assert.equal(seen[0].options.usageSource, 'reply-followup-relevance');
    assert.deepEqual(seen[0].input.filter(b => b.image_url).map(b => b.image_url.url.split(',')[1]), images);
    assert.match(JSON.stringify(seen[0].input), /资料0.*资料1/);
    assert.equal(first.stale(), verdict === 'merge');
    assert.equal(second.text, verdict === 'merge' ? '这个怎么装\n这个呢' : '这个呢');
    first.finish(); next.finish();
  }
});

test('主动回答生成中收到补充，只有关联才合并，保持主动身份且无关消息不顶掉原答', async () => {
  for (const related of [true, false]) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), reviewed = Promise.withResolvers();
    const calls = [];
    let decisions = 0;
    const { service } = createService({
      activeReplyDecider: { shouldReply: async () => ({ reply: ++decisions === 1, reason: 'ai-help' }) },
      chatClient: { isConfigured: true, async complete(_h, input, options) {
        if (options.usageSource === 'reply-followup-relevance') {
          reviewed.resolve();
          return related ? 'merge' : 'separate';
        }
        calls.push({ input, source: options.usageSource });
        if (calls.length === 1) { entered.resolve(); await release.promise; }
        return '画框挂在客厅就行。';
      } },
    });
    const base = { message_type: 'group', group_id: 'g', user_id: 'u', bot_user_id: 'bot', observe_only: true };
    const first = service.handleMessage({ ...base, message_id: 'one', text: '画框挂哪里呢' });
    await entered.promise;
    const next = service.handleMessage({ ...base, message_id: 'two', text: related ? '客厅没窗户' : '今晚去吃面' });
    await reviewed.promise;
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    const [previous, current] = await Promise.all([first, next]);
    assert.equal(previous.mode === 'superseded', related);
    assert.equal(previous.messages.length, related ? 0 : 1);
    assert.equal(current.messages.length, related ? 1 : 0);
    assert.equal(calls.at(-1).source, 'active-reply');
    const final = JSON.stringify(calls.at(-1).input);
    assert.match(final, /画框挂哪里呢/);
    assert.equal(final.includes('客厅没窗户'), related);
    assert.doesNotMatch(final, /今晚去吃面|真实 @ 关系已确认/);
    assert.equal(service.followupTurns.turns.size, 0);
  }
});

test('合并不同引用的关联图保留原作者和原消息编号', async () => {
  const { service } = createService();
  service.followupTurns.judge = () => true;
  const make = async (n, color) => normalizeQqPayload({ message_type: 'group', group_id: 'g', user_id: 'u',
    bot_user_id: 'bot', mentions: [{ user_id: 'bot' }], message_id: 'question' + n, text: '比较两张',
    quoted_message_id: 'pic' + n, quoted_user_id: 'owner' + n,
    quoted_image_base64s: [(await createPng(32, 32, color)).toString('base64')] });
  const first = service.followupTurns.accept(await make(1, 0x11ff00ff), { direct: true });
  const next = await make(2, 0x123456ff);
  const merged = service.followupTurns.accept(next, { direct: true });
  service.rememberPayloadContextImages('group:g', next, buildQqCompatibleMessage(next));
  assert.deepEqual(service.contextImageCandidates('group:g').map(c => [c.messageId, c.senderUserId]),
    [['pic1', 'owner1'], ['pic2', 'owner2']]);
  first.finish(); merged.finish();
});
