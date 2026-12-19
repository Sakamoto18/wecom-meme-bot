"""Real bridge delivery with mocked QQ I/O; run in the AstrBot environment."""
import copy
from contextlib import closing
import json
import sqlite3
import tempfile
from pathlib import Path
from unittest.mock import AsyncMock, patch
import unittest

from test import test_gallery_reaction as fixtures
from test.test_transport_bridge_integration import RegisteredAdapter
from astrbot_plugin_longtu_bridge import daily_reports


REPORT = {'mode': 'daily-report', 'messages': [], 'daily_reports': [
    {'kind': 'learning', 'day': '2026-12-16', 'messages': [{'type': 'text', 'text': '已完成的学习结果'}]},
]}
USAGE = {'kind': 'usage', 'day': '2026-12-15'}


class DailyReportTests(unittest.IsolatedAsyncioTestCase):
    def build(self, response=REPORT, mode='legacy'):
        cls = RegisteredAdapter if mode == 'adapter' else fixtures.main.LongtuQqBridge
        with patch.object(fixtures, 'LongtuQqBridge', cls):
            bridge, event, _, _ = fixtures.build(copy.deepcopy(response))
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        bridge._learning_receipt_db = str(Path(temp.name) / 'receipts.sqlite')
        event.is_private_chat = lambda: True
        event.get_platform_name = lambda: 'aiocqhttp'
        event.send = AsyncMock()
        event.bot.call_action = AsyncMock(return_value={'message_id': 42})
        if hasattr(bridge, 'video_delivery_cache'):
            self.addAsyncCleanup(bridge.video_delivery_cache.close)
        return bridge, event

    def assert_delivery(self, bridge, state, receipts):
        with closing(sqlite3.connect(bridge._learning_receipt_db)) as db:
            rows = db.execute('SELECT state,receipts FROM daily_report_requests').fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0][0], json.loads(rows[0][1])), (state, receipts))

    async def test_usage_preparation_failure_still_delivers_learning_once_and_identifies_failure(self):
        response = {**REPORT, 'daily_reports': [USAGE, *REPORT['daily_reports']]}
        bridge, event = self.build(response)
        bridge._prepare_usage_report = AsyncMock(side_effect=RuntimeError('sensitive internal detail'))
        await fixtures.drive(bridge, event)
        await fixtures.drive(bridge, event)
        event.bot.call_action.assert_awaited_once()
        self.assertIn('已完成的学习结果', str(event.bot.call_action.call_args.kwargs['message']))
        self.assert_delivery(bridge, 'uncertain', ['42'])
        event.send.assert_awaited_once()
        notice = event.send.call_args.args[0].chain[0].text
        self.assertIn('2026-12-15 用量日报制作失败', notice)
        self.assertNotIn('sensitive internal detail', notice)
        event.message_obj.message_id = 'same-report-new-request'
        await fixtures.drive(bridge, event)
        event.bot.call_action.assert_awaited_once()
        self.assertIn('尚未确认', event.send.call_args.args[0].chain[0].text)

    async def test_failed_learning_delivery_still_sends_usage_with_prepared_group_names(self):
        response = {**REPORT, 'daily_reports': [*REPORT['daily_reports'], USAGE]}
        for first_result in ({}, TimeoutError(), {'status': 'failed', 'retcode': 1200}):
            with self.subTest(first_result=first_result):
                bridge, event = self.build(response, mode='adapter')
                async def prepare(day, *, end_at, group_names):
                    group_names['123'] = '群名'
                    return {'report': {}}, '用量统计'
                bridge._prepare_usage_report = AsyncMock(side_effect=prepare)
                bridge._group_catalog = AsyncMock()
                event.bot.call_action.side_effect = [first_result, {'message_id': 43}]
                with patch.object(daily_reports, 'render_usage_report', return_value=[b'png']) as render:
                    await fixtures.drive(bridge, event)
                render.assert_called_once_with({}, {'123': '群名'})
                bridge._group_catalog.assert_not_awaited()
                self.assertEqual(event.bot.call_action.await_count, 2)
                self.assertIn('用量日报', str(event.bot.call_action.call_args.kwargs['message']))
                self.assert_delivery(bridge, 'uncertain', ['43'])
                event.send.assert_awaited_once()
                self.assertIn('2026-12-16 学习日报未全部确认送达', event.send.call_args.args[0].chain[0].text)

    async def test_partial_usage_send_keeps_confirmed_pages_and_continues_with_learning(self):
        response = {**REPORT, 'daily_reports': [USAGE, *REPORT['daily_reports']]}
        bridge, event = self.build(response)
        bridge._prepare_usage_report = AsyncMock(return_value=({'report': {}}, '用量统计'))
        event.bot.call_action.side_effect = [{'message_id': 1}, {}, {'message_id': 3}]
        with patch.object(daily_reports, 'render_usage_report', return_value=[b'a', b'b', b'c']):
            await fixtures.drive(bridge, event)
        self.assertEqual(event.bot.call_action.await_count, 3)
        self.assertIn('学习日报', str(event.bot.call_action.call_args.kwargs['message']))
        self.assert_delivery(bridge, 'uncertain', ['1', '3'])
        self.assertIn('用量日报未全部确认送达', event.send.call_args.args[0].chain[0].text)

    async def test_backend_failure_notice_is_delivered_once_and_does_not_count_as_success(self):
        learning = {**REPORT['daily_reports'][0], 'preparation_failed': True,
                    'messages': [{'type': 'text', 'text': '学习日报出图失败，请稍后重取。'}]}
        response = {**REPORT, 'daily_reports': [learning, USAGE]}
        bridge, event = self.build(response)
        bridge._prepare_usage_report = AsyncMock(return_value=({'report': {}}, '用量统计'))
        event.bot.call_action.side_effect = [{'message_id': 1}, {'message_id': 2}]
        with patch.object(daily_reports, 'render_usage_report', return_value=[b'a']):
            await fixtures.drive(bridge, event)
        self.assertEqual(event.bot.call_action.await_count, 2)
        self.assertIn('学习日报出图失败', str(event.bot.call_action.call_args_list[0].kwargs['message']))
        self.assertIn('用量日报', str(event.bot.call_action.call_args_list[1].kwargs['message']))
        self.assert_delivery(bridge, 'uncertain', ['1', '2'])
        event.send.assert_not_awaited()

    async def test_combined_request_keeps_first_receipt_regardless_of_second_result(self):
        response = {**REPORT, 'daily_reports': [*REPORT['daily_reports'], USAGE]}
        for success in (True, False):
            with self.subTest(success=success):
                bridge, event = self.build(response)
                bridge._prepare_usage_report = AsyncMock(return_value=({'report': {}}, '用量统计'))
                event.bot.call_action.side_effect = [{'message_id': 1}, {'message_id': 2} if success else {}]
                with patch.object(daily_reports, 'render_usage_report', return_value=[b'png']):
                    await fixtures.drive(bridge, event)
                    await fixtures.drive(bridge, event)
                self.assertEqual(event.bot.call_action.await_count, 2)
                for call in event.bot.call_action.call_args_list:
                    self.assertEqual(call.args[0], 'send_private_msg')
                    self.assertEqual(call.kwargs['user_id'], int(event.get_sender_id()))
                if success:
                    self.assert_delivery(bridge, 'sent', ['1', '2'])
                    event.send.assert_not_awaited()
                else:
                    self.assert_delivery(bridge, 'uncertain', ['1'])
                    event.send.assert_awaited_once()
                    self.assertIn('用量日报未全部确认送达', event.send.call_args.args[0].chain[0].text)

    async def test_empty_learning_and_unconfirmed_usage_report_leave_one_combined_notice(self):
        response = {**REPORT, 'daily_reports': [{**REPORT['daily_reports'][0], 'messages': []}, USAGE]}
        bridge, event = self.build(response)
        bridge._prepare_usage_report = AsyncMock(return_value=({'report': {}}, '用量统计'))
        event.bot.call_action.return_value = {}
        with patch.object(daily_reports, 'render_usage_report', return_value=[b'a']):
            await fixtures.drive(bridge, event)
        event.bot.call_action.assert_awaited_once()
        self.assert_delivery(bridge, 'uncertain', [])
        event.send.assert_awaited_once()
        notice = event.send.call_args.args[0].chain[0].text
        self.assertIn('学习日报制作失败', notice)
        self.assertIn('用量日报未全部确认送达', notice)

    async def test_both_transports_deliver_privately_and_persist_duplicate_guard(self):
        for mode in ('legacy', 'adapter'):
            with self.subTest(mode=mode):
                bridge, event = self.build(mode=mode)
                await fixtures.drive(bridge, event)
                await fixtures.drive(bridge, event)
                event.bot.call_action.assert_awaited_once()
                call = event.bot.call_action.call_args
                self.assertEqual(call.args[0], 'send_private_msg')
                self.assertEqual(call.kwargs['user_id'], int(event.get_sender_id()))
                self.assertNotIn('group_id', call.kwargs)
                with closing(sqlite3.connect(bridge._learning_receipt_db)) as db:
                    state, receipts = db.execute('SELECT state,receipts FROM daily_report_requests').fetchone()
                self.assertEqual(state, 'sent')
                self.assertEqual(receipts, '["42"]')
                # A second message asking for the same report immediately gives a notice.
                event.message_obj.message_id = 'second-request'
                await fixtures.drive(bridge, event)
                event.bot.call_action.assert_awaited_once()
                event.send.assert_awaited_once()

    async def test_unknown_receipt_is_not_retried_or_reported_as_success(self):
        bridge, event = self.build()
        event.bot.call_action.return_value = {}
        await daily_reports.deliver_daily_reports(bridge, event, REPORT)
        await daily_reports.deliver_daily_reports(bridge, event, REPORT)
        event.bot.call_action.assert_awaited_once()
        with closing(sqlite3.connect(bridge._learning_receipt_db)) as db:
            self.assertEqual(db.execute('SELECT state FROM daily_report_requests').fetchone()[0], 'uncertain')
        self.assertIn('未全部确认', event.send.call_args.args[0].chain[0].text)

    async def test_group_never_receives_private_report_even_if_backend_is_wrong(self):
        bridge, event = self.build()
        event.is_private_chat = lambda: False
        await daily_reports.deliver_daily_reports(bridge, event, REPORT)
        event.bot.call_action.assert_not_awaited()
        self.assertIn('私聊', event.send.call_args.args[0].chain[0].text)

    async def test_usage_picture_failure_uses_text_once(self):
        bridge, event = self.build()
        bridge._prepare_usage_report = AsyncMock(return_value=({'report': {}}, '原用量统计'))
        bridge._group_catalog = AsyncMock(return_value={})
        response = {'mode': 'daily-report', 'daily_reports': [{'kind': 'usage', 'day': '2026-12-15'}]}
        with patch.object(daily_reports, 'render_usage_report', side_effect=RuntimeError('render unavailable')):
            await daily_reports.deliver_daily_reports(bridge, event, response)
        event.bot.call_action.assert_awaited_once()
        self.assertIn('原用量统计', str(event.bot.call_action.call_args.kwargs['message']))

    def test_chinese_and_english_commands_pass_only_the_explicit_allowlist(self):
        _, event = self.build()
        bridge = fixtures.main.LongtuQqBridge
        for text in ('/补发日报 学习 今天', '/daily-report usage yesterday', '/补发用量日报 今天',
                     '/补发用量日报 2026-12-18', '/补发学习日报', '/日报补发',
                     '/用量日报补发 昨天', '/学习日报补发 今天'):
            for command, allowed in ((text, True), (text.split()[0] + '外泄 今天', False)):
                with self.subTest(command=command):
                    # AstrBot may consume the leading slash before our handler.
                    event.message_str = command[1:]
                    event.message_obj.raw_message = {'message': [{'type': 'text', 'data': {'text': command}}]}
                    self.assertEqual(bridge._is_allowed_bridge_slash_command(event), allowed)
                    self.assertIsNone(bridge._usage_report_command_argument(event))
        for text, allowed, argument in [('/usage-report 2026-12-15', True, '2026-12-15'),
                                        ('/usage-report', True, ''), ('/help', False, None)]:
            event.message_str = text
            event.message_obj.raw_message = {'message': [{'type': 'text', 'data': {'text': text}}]}
            self.assertEqual(bridge._is_allowed_bridge_slash_command(event), allowed)
            self.assertEqual(bridge._usage_report_command_argument(event), argument)
