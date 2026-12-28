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
    assert.equal(prior.stale(), true);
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
  const turns = new QqFollowupTurns();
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
  const turns = new QqFollowupTurns();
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

test('同人换图、改引用或转问别的机器人时不拼接旧任务，原回答仍可发送', () => {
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
