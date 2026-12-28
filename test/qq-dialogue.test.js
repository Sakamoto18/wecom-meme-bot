import test from 'node:test';
import assert from 'node:assert/strict';
import { Jimp } from 'jimp';
import { ConversationStore } from '../src/conversation-store.js';
import { QqBotService } from '../src/qq-service.js';
import { ReplyTurnPlanner, normalizeTurnPlan } from '../src/reply-turn-planner.js';
import { generateConversationReply } from '../src/reply-engine.js';

const pictures = await Promise.all([0xff0000ff, 0x00ff00ff, 0x0000ffff].map(async color =>
  (await new Jimp({ width: 8, height: 8, color }).getBuffer('image/png')).toString('base64')));
const roles = [
  [{ speaker: '店主', utterance: '明天给大家放假。', role: '宣布放假' }],
  [{ speaker: '小林', utterance: '好耶！', role: '员工' },
    { speaker: '小周', utterance: '那昨天的假条能撤吗？', role: '刚请假' }],
];
const group = { message_type: 'group', group_id: 'g', user_id: 'u', bot_user_id: 'bot',
  mentions: [{ user_id: 'bot' }] };
const quote = { ...group, message_id: 'request', quoted_message_id: 'record',
  quoted_user_id: 'v', quoted_sender_name: '转发人', text: '这里谁最急？',
  quoted_forwarded_text: '群友：[图片#1]\n群友：[图片#2]', quoted_forward_image_base64s: pictures.slice(0, 2) };
const pixels = call => (Array.isArray(call.input) ? call.input : [])
  .filter(b => b.type === 'image_url').map(b => b.image_url.url.split(',')[1]);

function replyEvidence(reply) {
  const shared = reply.options.additionalSystemPrompt.split('\n')
    .find(line => line.startsWith('{') && line.includes('"questionEvidence"'));
  return JSON.parse(shared).questionEvidence;
}

function fixture() {
  let now = Date.now();
  const calls = [];
  const chatClient = { isConfigured: true, async complete(history, input, options) {
    const call = { source: options.usageSource, input, history, options };
    calls.push(call);
    switch (call.source) {
      case 'image-understanding': {
        const i = pictures.indexOf(pixels(call)[0]);
        return JSON.stringify({ description: '一张聊天截图', visible_text: (roles[i] ?? []).map(r => r.utterance),
          dialogue_roles: roles[i] });
      }
      case 'reply-context-relevance': return '{"ids":[]}';
      case 'reply-turn-plan':
        if (this.ids === 'timeout') throw Error('timeout');
        return JSON.stringify({ mode: 'explanation', answer_required: true, video_request: null,
          history_ids: [], image_ids: this.ids ?? [], style_use: false });
      case 'conversation-reply-review': return '{"ok":true}';
      default: return '大家都在欢呼，只有请过假的那个急着撤假条。';
    }
  } };
  const conversationStore = new ConversationStore();
  const service = new QqBotService({ chatClient, conversationStore, logger: { log() {}, warn() {} },
    now: () => now, imageOcrEnabled: false, webSearchEnabled: false,
    replyTurnPlanner: new ReplyTurnPlanner({ chatClient, logger: {} }) });
  let n = 0;
  async function send(input, ids = []) {
    calls.length = 0;
    chatClient.ids = ids;
    await service.handleMessage({ ...group, text: '他在着急什么？', message_id: 'next' + (++n), ...input });
    const find = source => calls.find(c => c.source === source);
    return { plan: find('reply-turn-plan'), reply: find('conversation-reply') };
  }
  return { calls, service, conversationStore, send, expire() { now += 16 * 60_000; } };
}

test('截图对白按图归属，发言人和原话进入规划、正文与短摘要', async () => {
  const { send, conversationStore } = fixture();
  const { plan, reply } = await send(quote);
  const evidence = plan.options.sharedContext.split('\n').find(line => line.startsWith('{"version":1,'));
  assert.deepEqual(JSON.parse(evidence).images.map(item => item.dialogueRoles), roles);
  assert.deepEqual(pixels(reply), pictures.slice(0, 2));
  assert.match(JSON.stringify(reply), /小周：那昨天的假条能撤吗/);
  const turn = conversationStore.get('group:g').find(m => m.role === 'user');
  assert.match(turn.content, /店主：明天给大家放假/);
  assert.match(turn.content, /小周：那昨天的假条能撤吗/);
});

test('同人追问已读引用记录时按原来源选择整组截图，插图不顶替，连续追问不重读记录', async () => {
  const { send, service, calls } = fixture();
  await send(quote);
  service.rememberPayloadContextImages('group:g', { imageBase64s: [pictures[2]] },
    { msgid: 'interrupt', from: { userid: 'w' } });
  for (const text of ['你把说话人搞反了吧？', '所以他在急什么？']) {
    const { plan, reply } = await send({ text }, [0]);
    const ctx = JSON.parse(plan.options.sharedContext.split('\n').at(-1));
    assert.equal(ctx.image_candidates[0].userId, 'v');
    assert.equal(ctx.image_candidates[0].discussion.asker, 'u');
    assert.deepEqual(pixels(reply), pictures.slice(0, 2));
    const { images } = replyEvidence(reply);
    assert.deepEqual(images.map(item => item.dialogueRoles), roles);
    assert.match(JSON.stringify(reply.input), /引用合并转发图片 2/);
    assert.equal(calls.filter(c => c.source === 'image-understanding').length, 0);
  }
});

test('转发截图拒选、非法选择、超时均不带入回答，不能跨提问人或过期重用', async () => {
  const { send, expire } = fixture();
  await send(quote);
  for (const ids of [[], [999], 'timeout']) {
    const { plan, reply } = await send({ text: '聊点别的' }, ids);
    assert.deepEqual(pixels(plan), pictures.slice(0, 2));
    assert.deepEqual(pixels(reply), []);
    assert.doesNotMatch(JSON.stringify(reply), /小周：那昨天/);
  }
  assert.deepEqual(pixels((await send({ user_id: 'stranger' })).plan), []);
  assert.deepEqual(pixels((await send({ quoted_user_id: 'v', quoted_text: '新消息', quoted_message_id: 'different' })).plan), []);
  assert.deepEqual(pixels((await send({ group_id: 'other' })).plan), []);
  expire();
  assert.deepEqual(pixels((await send({})).plan), []);
});

test('直接转发和未点名的群消息不建立可追问的转发截图缓存', async () => {
  for (const input of [{ forwarded_text: quote.quoted_forwarded_text, forward_image_base64s: pictures.slice(0, 2) },
    { ...quote, mentions: [] }]) {
    const { send } = fixture();
    await send(input);
    assert.deepEqual(pixels((await send({})).plan), []);
  }
});

test('纠错规划与回怼冲突时保留纠错任务，强烈措辞不会重新打开攻击分支', async () => {
  const attack = { mode: 'attack', speech_act: 'tease', attack: { decision: 'reply', target: 'current_speaker', intensity: 1, reason: '用户骂人' } };
  assert.equal(normalizeTurnPlan(attack).attack.decision, 'reply');
  const turnPlan = normalizeTurnPlan({ ...attack, topic_relation: 'correction',
    current_task: '核对请假的是谁', answer_required: true });
  assert.equal(turnPlan.attack.decision, 'none');
  assert.equal(turnPlan.attack.target, 'none');
  assert.equal(turnPlan.attack.reason, '');
  assert.equal(turnPlan.mode, 'explanation');
  assert.equal(turnPlan.speechAct, 'correction_with_banter');
  const prompts = [];
  const content = '你个傻逼，明明是小周请了假，重新看看。';
  const result = await generateConversationReply({ turnPlan, content, currentQuestion: content,
    modelInput: content, interactionContext: { isBotMentioned: true }, history: [],
    chatClient: { isConfigured: true, async complete(_history, _input, options) {
      prompts.push(options.additionalSystemPrompt);
      return '小周假条白写了，难怪他第一个急着撤。';
    } }, webSearchEnabled: false });
  assert.equal(result.roleReplyHadAttack, false);
  assert.match(prompts.join('\n'), /不能继续维护旧答案/);
  assert.doesNotMatch(prompts.join('\n'), /攻击依据（只供理解，不要复述）：用户骂人/);
});

test('同一引用中的重复截图位置独立，引用机器人追问时保留原图序号', async () => {
  const { send } = fixture();
  await send({ ...quote, quoted_forward_image_base64s: [pictures[0], pictures[0]] });
  const { plan, reply } = await send({ quoted_user_id: 'bot', quoted_message_id: 'reply',
    quoted_text: '大家都在欢呼，只有请过假的那个急着撤假条。' }, [0]);
  assert.deepEqual(pixels(plan), [pictures[0], pictures[0]]);
  assert.deepEqual(pixels(reply), [pictures[0], pictures[0]]);
  assert.match(JSON.stringify(reply.input), /引用合并转发图片 1.*引用合并转发图片 2/);
});

test('转发卡片缩略图与缓存的截图来源分开，与新图比较时不把旧对白归给新图', async () => {
  const { send } = fixture();
  await send(quote);
  const { plan, reply } = await send({ text: '对比之前那段对话', image_base64: pictures[2] }, [0]);
  assert.deepEqual(pixels(plan), [pictures[2], ...pictures.slice(0, 2)]);
  assert.deepEqual(pixels(reply), pictures);
  const { images } = replyEvidence(reply);
  assert.deepEqual(images.map(item => item.dialogueRoles), [...roles, []]);
  const thumb = await send({ text: '第一张里的谁？', recent_group_context: {
    group_id: 'g', messages: [{ message_id: 'record', user_id: 'v', text: '[图片]' }],
    images: [{ message_id: 'record', base64: pictures[2] }],
  } }, []);
  assert.equal(pixels(thumb.plan).filter(image => pictures.slice(0, 2).includes(image)).length, 2);
  assert.deepEqual(pixels(thumb.reply), []);
});
