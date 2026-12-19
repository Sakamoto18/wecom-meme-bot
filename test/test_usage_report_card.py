from __future__ import annotations

import ast
import asyncio
import base64
import io
import logging
import sys
import unittest
from datetime import datetime, timedelta, time as datetime_time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from astrbot_plugin_longtu_bridge.usage_report_card import exa_key_lines, render_usage_report, report_rows, parts, total
from astrbot_plugin_longtu_bridge.usage_report_card import (model_channel_rows, model_channel_lines,
    channel_call_summary, exa_key_header, exa_key_note, money, commandcode_quota_lines, commandcode_quota_panel)


def sample():
    groups = [dict(groupId=str(913546080 + i), estimatedCostCny=1.8 / (i + 1),
                   uncachedInputCostCny=1 / (i + 1), cachedInputCostCny=.2 / (i + 1),
                   outputCostCny=.6 / (i + 1), searchEstimatedCostCny=.4 / (i + 1),
                   inputTokens=10000, cachedInputTokens=8000, searchCalls=8, searchCacheHits=3)
              for i in range(5)]
    return dict(startAt=1792857600000, endAt=1792944000000, groups=groups,
                pricing=dict(estimatedCostCny=sum(g['estimatedCostCny'] for g in groups),
                             search=dict(searchEstimatedCostCny=sum(g['searchEstimatedCostCny'] for g in groups),
                                         searchExchangeRates=[7.2])),
                totals=dict(requests=1800, llmCalls=320, searchCalls=40, searchCacheHits=15,
                            inputTokens=50000, cachedInputTokens=40000))


def channel_sample():
    report = sample()
    report['modelChannels'] = [
        dict(id='official-api', label='官方 API', calls=9, succeededCalls=9, failedCalls=0,
             inputTokens=10000, cachedInputTokens=8000, outputTokens=200, totalTokens=10200,
             estimatedCostCny=.03, billingStatus='estimated'),
        dict(id='commandcode-go', label='Command Code Go', calls=4, succeededCalls=3, failedCalls=1,
             inputTokens=20000, outputTokens=600, totalTokens=20600, cachedInputTokens=10000,
             estimatedCostCny=None, allowanceCostUsd=None, billingStatus='unavailable', usageMissingCalls=1),
    ]
    report['groups'][0]['modelChannels'] = report['modelChannels']
    report['privateUsage'] = dict(llmCalls=13, modelChannels=report['modelChannels'])
    report['costBreakdown'] = dict(totalCostCny=.03, items=[dict(label='贴吧学习与审核',
        modelChannelCalls={'official-api': 9, 'commandcode-go': 4}, tokens=30800, totalCostCny=.03)])
    return report


def quota_sample():
    return dict(enabled=True, status='ready', fetchedAt=1796726400000, windows=[
        dict(id='five-hour', status='reported', used=.027718662, cap=3, remaining=2.972281338, resetAt=1796737780532),
        dict(id='daily', status='not-reported', used=None, cap=None, remaining=None),
        dict(id='weekly', status='reported', used=.027718662, cap=6, remaining=5.972281338, resetAt=1797324580532),
        dict(id='monthly', status='reported', used=.027718662, cap=10, remaining=9.972281338,
             resetAt=1799397128000, capBasis='balance-plus-period-usage'),
    ], localDaily=dict(used=28, cap=1000, remaining=972, resetAt=1796774400000))


class RenderTests(unittest.TestCase):
    def test_historical_charges_remain_in_total_bars_and_private_rows(self):
        legacy = dict(legacyCalls=2, legacyEstimatedCostCny=1.25,
                      legacyUncachedInputCostCny=.8, legacyCachedInputCostCny=.05,
                      legacyOutputCostCny=.4)
        report = dict(startAt=1792857600000, endAt=1792944000000,
                      pricing={'legacy': legacy}, privateUsage=legacy)
        self.assertEqual(total(legacy), 1.25)
        self.assertAlmostEqual(sum(parts(legacy)), 1.25)
        self.assertEqual(len(report_rows(report, {})), 1)
        import astrbot_plugin_longtu_bridge.usage_report_card as card
        with patch.object(card, 'draw_rich_text', wraps=card.draw_rich_text) as draw:
            pages = render_usage_report(report)
        labels = [str(call.args[2]) for call in draw.call_args_list]
        self.assertIn('历史模型', labels)
        self.assertIn('¥1.25', labels)
        self.assertEqual(len(pages), 1)
        Image.open(io.BytesIO(pages[0])).verify()

    def test_progress_bars_match_dashboard_rounding_without_hiding_unknown_values(self):
        quota = quota_sample()
        for window, used in zip([quota['windows'][0], quota['windows'][2], quota['windows'][3]],
                                [.083298168, .434686602, .434686602]):
            window['used'] = used
        panel = commandcode_quota_panel({'commandCodeQuota': quota})
        self.assertEqual([row['percentage'] for row in panel['bars']], ['3%', '7%', '4%'])
        self.assertEqual([row['id'] for row in panel['bars']], ['five-hour', 'weekly', 'monthly'])
        self.assertEqual(len(panel['details']), 2)
        self.assertIn('快照', panel['subtitle'])
        quota['windows'][0]['used'] = None
        self.assertIsNone(commandcode_quota_panel({'commandCodeQuota': quota})['bars'][0]['ratio'])
        quota['windows'][0].update(used=0)
        self.assertEqual(commandcode_quota_panel({'commandCodeQuota': quota})['bars'][0]['percentage'], '0%')
        quota['windows'][0].update(used=3, exceeded=True)
        self.assertEqual(commandcode_quota_panel({'commandCodeQuota': quota})['bars'][0]['percentage'], '100%')
        quota['windows'][0].update(used=float('nan'))
        self.assertEqual(commandcode_quota_panel({'commandCodeQuota': quota})['bars'][0]['percentage'], '—')

    def test_cancelled_local_cap_does_not_render_as_zero_allowance(self):
        report = channel_sample()
        report['commandCodeQuota'] = quota_sample()
        report['commandCodeQuota']['localDaily'].update(cap=None, remaining=None)
        text = '\n'.join(commandcode_quota_lines(report))
        self.assertIn('已用 28 次 · 未设本地次数上限', text)
        self.assertNotIn('上限 0 次', text)
        self.assertIn('5 小时窗口', text)

    def test_account_quotas_show_actual_windows_and_daily_guard_only_on_last_page(self):
        import astrbot_plugin_longtu_bridge.usage_report_card as card
        report = channel_sample()
        names = {str(i): f'群 {i}' for i in range(12)}
        before = render_usage_report(report, names)
        report['commandCodeQuota'] = quota_sample()
        with patch.object(card, 'draw_rich_text', wraps=card.draw_rich_text) as draw:
            pages = render_usage_report(report, names)
        self.assertEqual(len(pages), len(before))
        self.assertEqual(Image.open(io.BytesIO(pages[0])).height, Image.open(io.BytesIO(before[0])).height)
        text = '\n'.join(str(call.args[2]) for call in draw.call_args_list)
        for expected in ['5 小时限额', '每周限额', '每月限额', '上限 $3.00', '上限 $6.00',
                         '上限约 $10.00', '平台未返回独立日限额', '上限 1,000 次', '剩余 972 次',
                         '短窗口重置不返还月度额度', '非额外现金消费', '账户额度见下方', '按 UTC 日统计', 'USD 套餐额度']:
            self.assertIn(expected, text)
        self.assertEqual(text.count('Command Code Go · 用量与限额'), 1)
        for page in pages:
            Image.open(io.BytesIO(page)).verify()

    def test_quota_missing_and_stale_are_distinct_from_exhausted(self):
        report = {'commandCodeQuota': quota_sample()}
        report['commandCodeQuota']['status'] = 'stale'
        self.assertIn('刷新失败，显示旧值', '\n'.join(commandcode_quota_lines(report)))
        report['commandCodeQuota']['windows'][0].update(used=3, remaining=0, exceeded=True)
        text = '\n'.join(commandcode_quota_lines(report))
        self.assertIn('剩余 $0.00', text); self.assertIn('额度已耗尽', text)
        report['commandCodeQuota'] = dict(enabled=True, status='unavailable', windows=[])
        text = '\n'.join(commandcode_quota_lines(report))
        self.assertIn('用量 / 限额未获取', text); self.assertNotIn('$0', text)
        self.assertIsNone(commandcode_quota_panel({}))

    def test_model_channels_visible_in_card_and_usage_billing_do_not_conflate(self):
        import astrbot_plugin_longtu_bridge.usage_report_card as card
        report = channel_sample()
        with patch.object(card, 'draw_rich_text', wraps=card.draw_rich_text) as draw:
            pngs = render_usage_report(report)
        image = Image.open(io.BytesIO(pngs[0]))
        image.verify()
        text = '\n'.join(str(call.args[2]) for call in draw.call_args_list)
        for expected in ['官方 API', 'Command Code Go', '官方 9 次 / Go 4 次',
                         '20,600 Token', '1 次无 Token 回执', '套餐额度消耗：未获取',
                         '已计价费用', '贴吧学习与审核', '套餐费与额度消耗未计入人民币合计']:
            self.assertIn(expected, text)
        # Every drawn line fits vertically, including the new summary panel.
        self.assertTrue(all(call.args[1][1] + 22 < image.height for call in draw.call_args_list))
        go = model_channel_rows(report)[1]
        self.assertNotIn('¥', go['billing'])
        self.assertNotIn('$0', go['billing'])
        report['modelChannels'][0].update(calls=0, billingStatus='no-calls')
        self.assertEqual(model_channel_rows(report)[0]['billing'], '本时段未调用')

    def test_channel_panel_preserves_group_pagination_and_optional_channels(self):
        report = channel_sample()
        report['groups'] = []
        report['modelChannels'].append(dict(id='commandcode-cli', label='Command Code CLI', calls=1,
                                             estimatedCostCny=None))
        for count, expected in ((0, 1), (12, 1), (24, 2)):
            pages = render_usage_report(report, {str(i): f'群 {i}' for i in range(count)})
            self.assertEqual(len(pages), expected)
            for page in pages:
                Image.open(io.BytesIO(page)).verify()

    def test_official_group_name_and_subtitle_never_expose_internal_route(self):
        key = 'qqofficial:1903660238:group:OPENID'
        report = {'groups':[{'groupId':key, 'requests':1}]}
        row = report_rows(report, {key:'真实测试群'})[0]
        self.assertEqual(row['label'], '真实测试群')
        self.assertEqual(row['displayId'], 'QQ 官方 Bot')
        row = report_rows(report, {})[0]
        self.assertEqual(row['label'], '官方 QQ 群')
        self.assertNotIn('OPENID', row['displayId'])

    def test_monthly_soft_budget_is_visible_and_preserves_render(self):
        import astrbot_plugin_longtu_bridge.usage_report_card as card
        report = sample()
        report['costBudget'] = dict(enabled=True, monthlyTargetCny=100, monthCny=51.69,
            monthRemainingCny=48.31, backgroundDailyCny=.62, backgroundCny=8.15, optionalPaused=True)
        with patch.object(card, 'draw_rich_text', wraps=card.draw_rich_text) as draw:
            pages = render_usage_report(report)
        Image.open(io.BytesIO(pages[0])).verify()
        text = '\n'.join(str(call.args[2]) for call in draw.call_args_list)
        self.assertIn('100.00', text)
        self.assertIn('51.69', text)
        self.assertIn('正常提问继续', text)
        self.assertIn('后台金额预算（不含梗百科）', text)
        self.assertIn('梗百科独立续学', text)

    def test_png_and_empty_report(self):
        for report in (sample(), {}):
            pngs = render_usage_report(report)
            self.assertEqual(len(pngs), 1)
            image = Image.open(io.BytesIO(pngs[0]))
            self.assertEqual(image.width, 1200)
            self.assertLess(image.height, 2500)
            self.assertEqual(image.format, 'PNG')

    def test_all_groups_zero_usage_and_private_are_preserved_and_paginated(self):
        report = sample()
        report['privateUsage'] = dict(searchCalls=1, searchEstimatedCostCny=.05)
        names = {str(i): '很长的群名称📸' * 12 for i in range(30)}
        rows = report_rows(report, names)
        self.assertEqual(len(rows), 36)
        self.assertEqual(rows[-1]['label'], '私聊 / 后台学习 / 未归属群')
        for row in rows:
            self.assertAlmostEqual(sum(parts(row)), total(row))
        pngs = render_usage_report(report, names)
        self.assertEqual(len(pngs), 3)
        self.assertTrue(all(Image.open(io.BytesIO(png)).height < 2500 for png in pngs))

    def test_cost_panel_includes_every_purpose_on_last_page(self):
        report = sample()
        names = {str(i): f'群 {i}' for i in range(20)}
        plain = render_usage_report(report, names)
        report['costBreakdown'] = dict(totalCostCny=7, items=[
            dict(id=str(i), label=label, modelCostCny=.8, searchCostCny=.2,
                 totalCostCny=1, llmCalls=4, searchCalls=1, tokens=300, unpricedCalls=1)
            for i, label in enumerate(['贴吧学习与审核','梗研究与续查','视频学习与每日补课',
                                      '梗与风格召回、选图','知识问答与联网检索','调试验收','聊天、上下文与其他'])])
        result = render_usage_report(report, names)
        self.assertEqual(len(result), len(plain))
        self.assertEqual(Image.open(io.BytesIO(result[0])).height, Image.open(io.BytesIO(plain[0])).height)
        self.assertEqual(Image.open(io.BytesIO(result[-1])).height - Image.open(io.BytesIO(plain[-1])).height, 136 + 7 * 76)

    def test_private_summary_does_not_create_its_own_page_at_group_boundary(self):
        for count, expected in ((0, 1), (12, 1), (24, 2)):
            report = {'privateUsage': {'searchCalls': 1, 'searchEstimatedCostCny': .05}}
            names = {str(i): f'测试群 {i}' for i in range(count)}
            pngs = render_usage_report(report, names)
            self.assertEqual(len(pngs), expected)
            # The private row still occupies real space on the final image.
            if count:
                without_private = render_usage_report({}, names)
                self.assertEqual(Image.open(io.BytesIO(pngs[-1])).height,
                                 Image.open(io.BytesIO(without_private[-1])).height + 112)


source = ast.parse((ROOT / 'astrbot_plugin_longtu_bridge/main.py').read_text())
bridge = next(n for n in source.body if isinstance(n, ast.ClassDef) and n.name == 'LongtuQqBridge')
methods = [n for n in bridge.body if getattr(n, 'name', '') in (
    '_send_usage_report', '_send_requested_usage_report', '_send_daily_usage_report',
    '_send_current_usage_report', '_prepare_usage_report', '_format_usage_report')]
ns = dict(asyncio=asyncio, base64=base64, logger=logging.getLogger('test'),
          datetime=datetime, timedelta=timedelta, datetime_time=datetime_time,
          REPORT_TIMEZONE=ZoneInfo('Asia/Shanghai'), render_usage_report=render_usage_report,
          model_channel_lines=model_channel_lines, channel_call_summary=channel_call_summary,
          commandcode_quota_lines=commandcode_quota_lines,
          exa_key_lines=exa_key_lines, exa_key_header=exa_key_header, exa_key_note=exa_key_note,
          catchup_report_lines=lambda run: [],
          Comp=SimpleNamespace(Image=SimpleNamespace(fromBase64=lambda data: ('image', data)), Plain=lambda text: ('plain', text)),
          MessageChain=lambda chain: chain)
exec(compile(ast.fix_missing_locations(ast.Module(body=[ast.ClassDef(name='Bridge', bases=[],
    keywords=[], body=methods, decorator_list=[])], type_ignores=[])), '<bridge>', 'exec'), ns)
Bridge = ns['Bridge']


class TextReportTests(unittest.IsolatedAsyncioTestCase):
    async def test_resend_reuses_available_names_when_missing_group_lookup_times_out(self):
        b = Bridge()
        b._group_catalog = AsyncMock(return_value={'1': '已知群名'})
        b._group_names = AsyncMock(side_effect=asyncio.TimeoutError)
        b._money = money
        b._number = lambda n: str(n or 0)
        b._fetch_usage_report = AsyncMock(return_value={'report': {'groups': [{'groupId': '1'}, {'groupId': '2'}]}})
        names = {}
        with patch.object(asyncio, 'wait_for', wraps=asyncio.wait_for) as waits:
            _, text = await b._prepare_usage_report(datetime(2026, 12, 18).date(), group_names=names)
        self.assertEqual([call.kwargs['timeout'] for call in waits.await_args_list], [3, 2])
        self.assertEqual(names, {'1': '已知群名'})
        self.assertIn('已知群名', text)
        b._group_catalog.assert_awaited_once()
        b._group_names.assert_awaited_once_with(['2'])

    async def test_text_fallback_preserves_historical_charge(self):
        b = Bridge()
        b._group_catalog = AsyncMock(return_value={})
        b._group_names = AsyncMock(return_value={})
        b._money = money
        b._number = lambda n: str(n or 0)
        report = dict(pricing={'legacy': dict(legacyEstimatedCostCny=1.25, legacyCalls=2)})
        text = await b._format_usage_report({'report': report}, datetime(2026, 12, 15))
        self.assertIn('历史模型已计价约 ¥1.25', text)

    async def test_text_fallback_includes_current_quota_snapshot_and_shared_window_explanation(self):
        b = Bridge()
        b._group_catalog = AsyncMock(return_value={})
        b._group_names = AsyncMock(return_value={})
        b._money = money
        b._number = lambda n: str(n or 0)
        report = channel_sample(); report['commandCodeQuota'] = quota_sample()
        text = await b._format_usage_report({'report': report}, datetime(2026, 12, 7))
        for expected in ['5 小时窗口', '上限 $3.00', '上限 $6.00', '上限约 $10.00', '剩余 $9.972281',
                         '每日（平台）：平台未返回独立日限额', 'bot 每日调用保护', '账户当前快照',
                         '同一笔用量同时计入各窗口', '短窗口重置不返还月度额度']:
            self.assertIn(expected, text)

    async def test_text_fallback_has_channels_learning_and_no_fake_go_fee(self):
        b = Bridge()
        b._group_catalog = AsyncMock(return_value={})
        b._group_names = AsyncMock(return_value={})
        b._money = money
        b._number = lambda n: f'{int(n or 0):,}'
        result = await b._format_usage_report({'report': channel_sample()}, datetime(2026, 12, 8))
        for expected in ['官方 API｜已计价约 ¥0.03', 'Command Code Go｜套餐额度消耗：未获取',
                         '20,600 Token', '1 次无 Token 回执', '官方 9 次 / Go 4 次',
                         '贴吧学习与审核', '私聊 / 后台学习 / 未归属群渠道', '仅汇总已计价费用']:
            self.assertIn(expected, result)
        self.assertNotIn('DeepSeek API', result)
        # Old backend / empty report remains compatible.
        self.assertIn('本期没有群聊上游调用', await b._format_usage_report({'report': {}}, datetime(2026, 12, 8)))


def exa_sample():
    return dict(periodStartAt=1793491200000, resetAt=1796083200000, unattributedCalls=0, keys=[
        dict(number=1, label='测试key甲', budgetUsd=17.1, spentUsd=17.3, monthlyRemainingUsd=0, bonusRemainingUsd=0, remainingUsd=0, calls=2450, state='exhausted', current=True),
        dict(number=2, label='测试key乙', budgetUsd=20, spentUsd=1.23, monthlyRemainingUsd=8.77, bonusRemainingUsd=10, remainingUsd=18.77, calls=177, state='available', current=False),
        dict(number=3, label='测试key丙', budgetUsd=20, spentUsd=0, monthlyRemainingUsd=10, bonusRemainingUsd=10, remainingUsd=20, calls=0, state='available', current=False),
    ])


class ExaKeyTests(unittest.TestCase):
    def test_rows_follow_pool_order_and_move_on_after_exhaustion(self):
        rows = exa_key_lines(exa_sample())
        self.assertEqual([(r['label'], r['status'], r['remaining']) for r in rows], [
            ('测试key甲', '已用完', '$0.00 / $17.10'),
            ('测试key乙', '使用中', '$18.77 / $20.00'),
            ('测试key丙', '待用', '$20.00 / $20.00'),
        ])
        self.assertEqual(exa_key_lines({}), [])

    def test_card_adds_catchup_panel_on_last_page(self):
        report = sample()
        plain = Image.open(io.BytesIO(render_usage_report(report)[-1]))
        report['videoLearningCatchup'] = {'day': '2026-11-04', 'status': 'done', 'items': [
            {'term': '似了', 'source': 'group', 'status': 'learned', 'meaning': '死了的谐音', 'seconds': 120},
            {'term': '黑猫鼓掌', 'source': 'bilibili', 'status': 'failed', 'error': '证据不足', 'seconds': 60},
        ]}
        with_run = Image.open(io.BytesIO(render_usage_report(report)[-1]))
        self.assertEqual(with_run.height - plain.height, 84 + 2 * 34)

    def test_card_adds_key_panel_on_last_page(self):
        report = sample()
        plain = Image.open(io.BytesIO(render_usage_report(report)[-1]))
        report['exaKeys'] = exa_sample()
        with_keys = Image.open(io.BytesIO(render_usage_report(report)[-1]))
        self.assertEqual(with_keys.height - plain.height, 112 + 3 * 58)


class DeliveryTests(unittest.IsolatedAsyncioTestCase):
    def setup_bridge(self):
        b = Bridge()
        b._qq_platform = lambda: SimpleNamespace(meta=lambda: SimpleNamespace(id='qq'))
        b.context = SimpleNamespace(send_message=AsyncMock(return_value=True))
        b._group_catalog = AsyncMock(return_value={})
        b._group_names = AsyncMock(return_value={})
        b._send_usage_report_text = AsyncMock(return_value=1)
        b._format_usage_report = AsyncMock(return_value='fallback')
        b._fetch_usage_report = AsyncMock(return_value=dict(report=sample(),
            report_user_ids=['111'], admin_user_ids=['111', '839388355']))
        return b

    async def test_current_and_dated_commands_send_images_to_expected_recipients(self):
        b = self.setup_bridge()
        self.assertEqual(await b._send_current_usage_report('839388355'), 1)
        self.assertEqual(await b._send_requested_usage_report(datetime(2026, 10, 25).date(), '839388355'), 1)
        calls = b.context.send_message.call_args_list
        self.assertEqual([c.args[0] for c in calls], ['qq:FriendMessage:111', 'qq:FriendMessage:839388355'])
        for call in calls:
            self.assertEqual(call.args[1][0][0], 'image')
            Image.open(io.BytesIO(base64.b64decode(call.args[1][0][1]))).verify()
        b._send_usage_report_text.assert_not_awaited()

    async def test_permissions_precede_render_and_send(self):
        b = self.setup_bridge()
        with self.assertRaises(PermissionError):
            await b._send_requested_usage_report(datetime(2026, 10, 25).date(), 'unauthorized')
        b.context.send_message.assert_not_awaited()

    async def test_generation_failure_falls_back_and_failed_delivery_is_not_counted(self):
        b = self.setup_bridge()
        b._group_catalog.side_effect = RuntimeError('font/catalog unavailable')
        self.assertEqual(await b._send_usage_report({'report': sample()}, 'fallback', ['111']), 1)
        b._send_usage_report_text.assert_awaited_once_with('fallback', ['111'])
        b._group_catalog.side_effect = None
        b.context.send_message.return_value = False
        self.assertEqual(await b._send_usage_report({'report': sample()}, 'fallback', ['111']), 0)


    async def test_image_rejected_for_one_account_falls_back_to_text_for_that_account(self):
        b = self.setup_bridge()

        async def send(target, chain):
            if target.endswith(':222') and chain[0][0] == 'image':
                raise RuntimeError("rich media transfer failed")
            return True
        b.context.send_message.side_effect = send
        self.assertEqual(await b._send_usage_report({'report': sample()}, 'fallback text', ['111', '222']), 2)
        sent = [(c.args[0], c.args[1][0][0]) for c in b.context.send_message.call_args_list]
        self.assertIn(('qq:FriendMessage:111', 'image'), sent)
        self.assertIn(('qq:FriendMessage:222', 'plain'), sent)


if __name__ == '__main__':
    unittest.main()
