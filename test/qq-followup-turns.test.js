import test from 'node:test';
import assert from 'node:assert/strict';
import { QqFollowupTurns } from '../src/qq-followup-turns.js';
const payload = (patch = {}) => ({ messageType: 'group', groupId: 'g', userId: 'u', botUserId: 'bot',
  mentions: [], imageBase64s: [], quotedImageBase64s: [], text: '', ...patch });

test('合并记录独立处理，保留全部图片及重复节点，不混入待处理发言', () => {
  for (const [textField, imageField] of [
    ['forwardedText', 'forwardImageBase64s'],
    ['quotedForwardedText', 'quotedForwardImageBase64s'],
  ]) {
    const turns = new QqFollowupTurns();
    const prior = turns.accept(payload({ text: '上一条无关发言', messageId: '1' }), { direct: true });
    const images = Array.from({ length: 16 }, (_, i) => `image${i % 8}`);
    const record = payload({ text: '你现在能看到图了吗', messageId: '2',
      [textField]: '已提供的聊天记录', [imageField]: images });
    const before = structuredClone(record);
    assert.equal(turns.accept(record, { direct: true }), null);
    assert.deepEqual(record, before);
    assert.equal(prior.stale(), false);
    assert.equal(turns.turns.size, 0);
    assert.equal(turns.accept(payload({ text: '后续未指定消息', messageId: '3' })), null);
    prior.finish();
    assert.equal(turns.turns.size, 0);
  }
});

test('补充只跟随同人同群同 bot；超时、命令、其他被 @ 者不合并', () => {
  let now = 0;
  const turns = new QqFollowupTurns({ now: () => now });
  turns.accept(payload({ pureBotMention: true }), { direct: true });
  for (const patch of [{ userId: 'other' }, { groupId: 'other' }, { botUserId: 'other' }]) {
    assert.equal(turns.accept(payload({ ...patch, text: '新问题' })), null);
  }
  assert.equal(turns.accept(payload({ text: '/stop' }), { command: true }), null);
  assert.equal(turns.accept(payload({ text: '问别人', mentions: [{ userId: 'other' }] })), null);
  now = 30001;
  assert.equal(turns.accept(payload({ text: '已经过时' })), null);
});

test('原图和引用随补充保留，多段有界，重复消息不抢占', () => {
  const turns = new QqFollowupTurns({ judge: () => true });
  const first = turns.accept(payload({ text: '看这图', messageId: '1', imageBase64s: ['image'], hasImage: true,
    quotedText: '资料', quotedAuthor: { userId: 'bot' } }), { direct: true });
  assert.equal(turns.accept(payload({ messageId: '1' })).duplicate, true);
  assert.equal(first.stale(), false);
  const next = payload({ text: '出自什么游戏', messageId: '2', observeOnly: true });
  const second = turns.accept(next);
  assert.equal(first.stale(), true);
  assert.deepEqual(next.imageBase64s, ['image']);
  assert.equal(next.quotedText, '资料');
  assert.equal(next.text, '看这图\n出自什么游戏');
  assert.equal(next.observeOnly, false);
  first.finish();
  assert.equal(turns.turns.size, 1);
  second.finish();
  assert.equal(turns.turns.size, 0);
});

test('空消息、纯艾特催促和旁观转发不抢占已有答案，真实补充才会中止旧轮', () => {
  const turns = new QqFollowupTurns({ judge: () => true });
  const first = turns.accept(payload({ text: '原问题', messageId: '1' }), { direct: true });
  assert.equal(turns.accept(payload({ pureBotMention: true, messageId: '2' }), { direct: true }).waiting, true);
  assert.equal(turns.accept(payload({ messageId: '3', observeOnly: true })), null);
  assert.equal(turns.accept(payload({ messageId: '4', observeOnly: true, forwardedText: '旁观转发' })), null);
  assert.equal(turns.accept(payload({ messageId: '5', userId: 'other', text: '其他人的问题' })), null);
  assert.equal(first.signal.aborted, false);
  const next = payload({ text: '补充条件', messageId: '6', observeOnly: true });
  const second = turns.accept(next);
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
  assert.equal(next.text, '原问题\n补充条件');
  first.finish();
  second.finish();
  assert.equal(turns.turns.size, 0);
});

test('换图或改引用时未确认关联则分开作答，转问别的机器人不取消原回答', () => {
  for (const next of [{ imageBase64s: ['other'], hasImage: true }, { quotedMessageId: 'another' },
    { addressedToOtherBot: true, mentions: [{ userId: 'elsewhere' }] }]) {
    const turns = new QqFollowupTurns();
    const prior = turns.accept(payload({ text: '这是白狗吗', messageId: '1', hasImage: true,
      imageBase64s: ['dog'], quotedMessageId: 'owner' }), { direct: true });
    const fresh = payload({ text: '新话题', messageId: '2', ...next });
    const current = turns.accept(fresh, { direct: !next.addressedToOtherBot });
    assert.equal(prior.stale(), false);
    assert.equal(fresh.text, '新话题');
    assert.deepEqual(fresh.imageBase64s, next.imageBase64s ?? []);
    prior.finish();
    assert.equal(turns.turns.size, current ? 1 : 0);
    current?.finish();
    assert.equal(turns.accept(payload({ text: '普通后续', messageId: '3' })), null);
  }
});

test('关联判定允许同人换图和改引用后合并，不确定或超时保留原回答', async () => {
  for (const verdict of [true, false, undefined, new Error('timeout')]) {
    const gate = Promise.withResolvers();
    const turns = new QqFollowupTurns({ judge: () => gate.promise });
    const prior = turns.accept(payload({ text: '第一套方案', messageId: '1', hasImage: true,
      imageBase64s: ['first'], quotedMessageId: 'A', quotedText: '旧引用' }), { direct: true });
    const fresh = payload({ text: '第二套方案', messageId: '2', hasImage: true, imageBase64s: ['second'],
      quotedMessageId: 'B', quotedText: '新引用', quotedAuthor: { userId: 'owner' } });
    const reviewing = turns.accept(fresh, { direct: true });
    assert.equal(prior.signal.aborted, false);
    if (verdict instanceof Error) gate.reject(verdict);
    else gate.resolve(verdict);
    const current = await reviewing;
    assert.equal(prior.stale(), verdict === true);
    assert.equal(fresh.text, verdict === true ? '第一套方案\n第二套方案' : '第二套方案');
    assert.deepEqual(fresh.imageBase64s, verdict === true ? ['first', 'second'] : ['second']);
    assert.equal(fresh.quotedText.includes('旧引用'), verdict === true);
    assert.ok(fresh.quotedText.includes('新引用'));
    prior.finish();
    current.finish();
    assert.equal(turns.turns.size + turns.reviews.size, 0);
  }
});

test('关联判定只串行处理同一发言人，先前回答完成后不再拼回原问题', async () => {
  const gate = Promise.withResolvers();
  const turns = new QqFollowupTurns({ judge: () => gate.promise });
  const first = turns.accept(payload({ text: '第一条' }), { direct: true });
  const next = payload({ text: '补充', observeOnly: true });
  const reviewing = turns.accept(next);
  const other = turns.accept(payload({ text: '其他人的问题', userId: 'elsewhere' }), { direct: true });
  assert.ok(other.signal);
  first.finish();
  gate.resolve(true);
  const followup = await reviewing;
  assert.equal(next.text, '补充');
  assert.equal(next.observeOnly, false);
  assert.equal(first.stale(), false);
  followup.finish();
  other.finish();
  assert.equal(turns.turns.size + turns.reviews.size, 0);
});
