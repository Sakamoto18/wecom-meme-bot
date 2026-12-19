import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyReportResponse, parseDailyReportCommand } from '../src/daily-report-request.js';
import { normalizeTurnPlan } from '../src/reply-turn-planner.js';
import { renderWebLearningResponse } from '../src/learning-report-image.js';
import { createSmileyPng } from '../src/png.js';
import { QqBotService } from '../src/qq-service.js';

const now = Date.parse('2026-12-16T00:30:00+08:00');
const scope = { userId: 'admin', messageType: 'private', adminUsers: new Set(['admin']), mid: 'mid', now };
test('日期按北京时间跨日，学习默认今天、用量默认昨天，双方日期明确', () => {
  const seen = [];
  const result = dailyReportResponse({ kind: 'both' }, { ...scope, store: { curriculumReport(mid, day) {
    seen.push([mid, day]); return { error: '保存的学习报告', items: [{ status: 'learned' }] };
  } } });
  assert.deepEqual(seen, [['mid', '2026-12-16']]);
  assert.deepEqual(result.daily_reports.map(r => [r.kind, r.day]), [['learning', '2026-12-16'], ['usage', '2026-12-15']]);
  assert.equal(dailyReportResponse({ kind: 'usage', day: '今天' }, scope).daily_reports[0].day, '2026-12-16');
});
test('权限与群聊限制先于读取；非法日期、未来日期不能生成报告', () => {
  const store = { curriculumReport() { assert.fail('不得读取'); } };
  for (const changed of [{ userId: 'other' }, { messageType: 'group' }]) {
    const result = dailyReportResponse({ kind: 'learning' }, { ...scope, store, ...changed });
    assert.equal(result.mode, 'daily-report-notice'); assert.equal(result.daily_reports, undefined);
  }
  for (const day of ['2026-02-30', '2026-12-17', '12月15日']) {
    assert.match(dailyReportResponse({ kind: 'usage', day }, scope).messages[0].text, /日期/);
  }
});
test('明确命令不替代语义判断；模型必须明确发出补发动作', () => {
  assert.deepEqual(parseDailyReportCommand('/补发日报 学习 今天'), { kind: 'learning', day: '今天' });
  assert.deepEqual(parseDailyReportCommand('/daily-report usage 2026-12-15'), { kind: 'usage', day: '2026-12-15' });
  for (const text of ['补发今天学习日报', '不要补发今天日报', '他说补发昨天的', '帮我重学失败的视频']) assert.equal(parseDailyReportCommand(text), null);
  assert.equal(normalizeTurnPlan({ daily_report_request: { action: 'decline', kind: 'usage' } }).dailyReportRequest, null);
  assert.deepEqual(normalizeTurnPlan({ daily_report_request: { action: 'resend', kind: 'learning', day: '2026-12-16' } }).dailyReportRequest,
    { kind: 'learning', day: '2026-12-16' });
});
test('缺失日报不会重跑学习；已有结果复用原记录生成卡片', async () => {
  const missing = dailyReportResponse({ kind: 'learning' }, scope);
  assert.match(missing.daily_reports[0].messages[0].text, /还没有已完成/);
  const result = dailyReportResponse({ kind: 'learning' }, { ...scope, store: { curriculumReport: () => ({ error: '当天结果', items: [{ term: '梗' }] }) } });
  const rendered = await renderWebLearningResponse(result, async (text, items) => {
    assert.equal(text, '当天结果'); assert.equal(items[0].term, '梗');
    return 'base64://' + createSmileyPng(8, 8).toString('base64');
  });
  assert.equal(rendered.daily_reports[0].messages[0].type, 'image');
  const failed = await renderWebLearningResponse(result, async () => { throw Error('offline'); });
  assert.match(failed.daily_reports[0].messages[0].text, /学习已完成.*出图失败/);
});

test('私聊原样复现补发口令，默认取两份，指定类型或日期时不改写，也不调用模型', async () => {
  let calls = 0;
  const seen = [];
  const service = new QqBotService({
    now: () => Date.parse('2026-12-19T12:41:59+08:00'),
    adminUsers: scope.adminUsers, videoLearning: { curriculum: { mid: 'guide' } },
    videoLearningStore: { curriculumReport(mid, day) {
      seen.push([mid, day]); return { error: '已完成的学习结果', items: [] };
    } },
    chatClient: { isConfigured: true, async complete() { calls++; } },
    replyTurnPlanner: { enabled: true, async plan() { calls++; } },
  });
  const today = ['learning', '2026-12-19'];
  const yesterday = ['usage', '2026-12-18'];
  for (const [text, expected] of [
    ['/补发日报', [today, yesterday]], ['补发日报', [today, yesterday]],
    ['/日报补发', [today, yesterday]], ['日报补发', [today, yesterday]], ['/daily-report', [today, yesterday]],
    ['/补发日报 今天', [today, ['usage', '2026-12-19']]],
    ['/补发日报 2026-12-18', [['learning', '2026-12-18'], yesterday]],
    ['/补发用量日报 今天', [['usage', '2026-12-19']]], ['/补发用量日报 2026-12-18', [yesterday]],
    ['用量日报补发', [yesterday]], ['补发用量日报', [yesterday]], ['/用量日报补发', [yesterday]],
    ['学习日报补发', [today]], ['补发学习日报', [today]], ['/学习日报补发', [today]],
    ['/补发日报 学习 今天', [today]], ['/补发学习日报', [today]], ['/补发用量日报', [yesterday]],
  ]) {
    seen.length = 0;
    const result = await service.handleMessage({ message_type: 'private', user_id: 'admin', text });
    assert.equal(result.mode, 'daily-report', text);
    assert.deepEqual(result.daily_reports.map(r => [r.kind, r.day]), expected, text);
    assert.deepEqual(seen, expected.filter(([k]) => k === 'learning').map(([, d]) => ['guide', d]), text);
  }
  assert.equal(calls, 0);
});

test('北京时间元旦零点默认跨年，拒绝多余参数和非命令语句', () => {
  const atMidnight = { ...scope, now: Date.parse('2026-12-31T16:00:00Z') };
  const result = dailyReportResponse(parseDailyReportCommand('/补发日报'), atMidnight);
  assert.deepEqual(result.daily_reports.map(r => r.day), ['2027-01-01', '2026-12-31']);
  for (const text of ['/补发日报 全部 今天 昨天', '/补发用量日报 今天 昨天', '/补发日报 错误', '/补发学习日报 2027-02-30']) {
    const notice = dailyReportResponse(parseDailyReportCommand(text), atMidnight);
    assert.equal(notice.mode, 'daily-report-notice');
    assert.match(notice.messages[0].text, /\/补发日报/);
  }
  for (const text of ['不要用量日报补发', '用量日报补发了吗', '他说“补发日报”', '/补发日报外泄', '补发日报 明天']) {
    assert.equal(parseDailyReportCommand(text), null);
  }
});

test('学习读取或出图失败会给出提示，仍保留昨天的用量请求', async () => {
  for (const curriculumReport of [
    () => { throw Error('private error'); }, () => ({ error: '  ' }), () => ({ error: '日报数据' }),
  ]) {
    const result = dailyReportResponse({ kind: 'both' }, { ...scope, store: { curriculumReport } });
    const rendered = await renderWebLearningResponse(result, async () => { throw Error('private error'); });
    const [learning, usage] = rendered.daily_reports;
    assert.equal(learning.preparation_failed, true);
    assert.match(learning.messages[0].text, /无法读取|出图失败/);
    assert.doesNotMatch(learning.messages[0].text, /private error/);
    assert.deepEqual(usage, { kind: 'usage', day: '2026-12-15' });
  }
});
