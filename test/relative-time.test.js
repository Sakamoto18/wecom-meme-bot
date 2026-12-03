import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calendarReferenceFacts,
  buildCalendarReferencePrompt,
  buildRelativeDatePrompt,
  extractRelativeDateFacts,
  recentRelativeDateHint,
  recentSearchWindowHint,
  relativeDateContradiction,
  repairRelativeDateAnswer,
} from '../src/relative-time.js';
import { generateConversationReply } from '../src/reply-engine.js';

const NOW = Date.parse('2026-10-21T12:00:00+08:00');
const QUESTION = '图片可见文字：三个月后人类将进入2027年。这是真的假的？';

test('日历参照独立于措辞，覆盖跨年、闰月和月末', () => {
  const cases = [
    ['2026-12-03T16:00:00+08:00', '2026-12-03', '2027-01-01', 29, 29, '2027-01-03'],
    ['2026-12-31T15:59:59Z', '2026-12-31', '2027-01-01', 1, 1, '2027-01-31'],
    ['2026-12-31T16:00:00Z', '2027-01-01', '2027-02-01', 31, 365, '2027-02-01'],
    ['2028-01-31T12:00:00+08:00', '2028-01-31', '2028-02-01', 1, 336, '2028-02-29'],
    ['2028-02-29T12:00:00+08:00', '2028-02-29', '2028-03-01', 1, 307, '2028-03-29'],
    ['2026-01-31T12:00:00+08:00', '2026-01-31', '2026-02-01', 1, 335, '2026-02-28'],
  ];
  for (const [date, sourceDate, nextMonthDate, daysUntilNextMonth, daysUntilNextYear, oneMonthLaterDate] of cases) {
    const facts = calendarReferenceFacts(Date.parse(date));
    assert.deepEqual(facts, { sourceDate, nextMonthDate, daysUntilNextMonth,
      nextYearDate: `${Number(sourceDate.slice(0, 4)) + 1}-01-01`, daysUntilNextYear, oneMonthLaterDate });
  }
  assert.equal(calendarReferenceFacts(Number.NaN), null);
  assert.equal(buildCalendarReferencePrompt(Number.NaN), '');
});

test('闲聊、纯 At 和攻击入口共用指定回合时间，不依赖日期关键词', async () => {
  for (const route of [{}, { pureBotMention: true }, { turnPlan: {
    mode: 'attack', answerRequired: false, attack: { decision: 'reply', target: 'current_speaker',
      angle: 'logic', intensity: 0.8, timing: 'standalone' },
  } }]) {
    const calls = [];
    await generateConversationReply({ content: '你是不是傻逼', currentQuestion: '你是不是傻逼',
      modelInput: '当前消息：你是不是傻逼', now: Date.parse('2026-12-03T16:00:00+08:00'),
      webSearchEnabled: false, ...route,
      chatClient: { isConfigured: true, async complete(_history, _input, options) {
        calls.push(options); return '你这句话倒是挺省脑子的。';
      } },
    });
    assert.ok(calls.length);
    for (const call of calls) {
      assert.match(call.additionalSystemPrompt, /北京时间 2026-12-03/);
      assert.match(call.additionalSystemPrompt, /下一年首日 2027-01-01，相隔 29 天/);
      assert.doesNotMatch(String(call.cachePrefixSystemPrompt ?? '') + String(call.stableSystemPrompt ?? ''), /2027-01-01/);
    }
  }
});

test('相对时间按北京时间计算月末截断并输出目标年份', () => {
  assert.deepEqual(extractRelativeDateFacts(NOW, QUESTION), [{
    phrase: '三个月后',
    amount: 3,
    unit: 'month',
    sourceDate: '2026-10-21',
    targetDate: '2027-01-21',
    targetYear: 2027,
    targetMonth: 1,
  }]);
  assert.match(buildRelativeDatePrompt(NOW, QUESTION), /2027-01-21/);
  assert.match(buildRelativeDatePrompt(NOW, QUESTION), /目标年份是 2027/);
});

test('近期时间词换算成北京时间绝对日期', () => {
  assert.equal(recentRelativeDateHint(NOW, '昨天的 PHP 漏洞'), '2026-10-20 北京时间');
  assert.equal(recentRelativeDateHint(NOW, '前天的新闻'), '2026-10-19 北京时间');
  assert.equal(recentRelativeDateHint(NOW, '刚刚发的'), '2026-10-21 北京时间');
  assert.equal(recentRelativeDateHint(NOW, '普通闲聊'), '');
});

test('这两天和最近会生成可检索的绝对时间窗', () => {
  assert.equal(
    recentSearchWindowHint(NOW, '这两天的 PHP 漏洞'),
    '2026-10-19 2026-10-21 北京时间',
  );
  assert.equal(
    recentSearchWindowHint(NOW, '最近 PHP 出了什么事'),
    '2026-10-19 2026-10-21 北京时间',
  );
  assert.equal(
    recentSearchWindowHint(NOW, '昨天的 PHP 漏洞'),
    '2026-10-20 北京时间',
  );
  assert.equal(recentSearchWindowHint(NOW, '普通闲聊'), '');
});

test('错误年份和“差着俩月”会被识别并本地修复', () => {
  const facts = extractRelativeDateFacts(NOW, QUESTION);
  const wrong = '假的，三个月后还是2027年1月，离进入2027年差着俩月。';
  assert.equal(relativeDateContradiction(wrong, facts), 'relative-date-contradiction');
  const repaired = repairRelativeDateAnswer(wrong, facts, NOW);
  assert.match(repaired, /2027-01-21/);
  assert.doesNotMatch(repaired, /差着俩月/);
});

test('生成回复会把相对时间纠错提示送入重写，并在最终发送前兜底', async () => {
  const calls = [];
  const result = await generateConversationReply({
    content: '真的假的',
    currentQuestion: QUESTION,
    modelInput: QUESTION,
    now: NOW,
    webSearchEnabled: false,
    chatClient: {
      isConfigured: true,
      async complete(_history, _input, options) {
        calls.push(options);
        if (calls.length === 1) {
          return '假的，三个月后还是2027年1月，离进入2027年差着俩月。';
        }
        return '按日历算，三个月后就是2027年1月，图里的说法字面成立。';
      },
    },
  });
  assert.match(calls[0].additionalSystemPrompt, /2027-01-21/);
  assert.match(calls[0].additionalSystemPrompt, /程序计算的相对时间/);
  assert.match(calls[1].revisionSystemPrompt, /相对时间纠错/);
  assert.match(result.answer, /2027/);
  assert.doesNotMatch(result.answer, /差着俩月/);
});

test('重写仍然算错时发送前本地修复', async () => {
  const result = await generateConversationReply({
    content: '真的假的',
    currentQuestion: QUESTION,
    modelInput: QUESTION,
    now: NOW,
    webSearchEnabled: false,
    chatClient: {
      isConfigured: true,
      async complete() {
        return '假的，还是2026年，离2027年差着俩月。';
      },
    },
  });
  assert.match(result.answer, /2027-01-21/);
  assert.doesNotMatch(result.answer, /差着俩月/);
  assert.equal(result.relativeDateCorrectionApplied, true);
});
