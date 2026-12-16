"""Real bridge delivery with mocked QQ I/O; run in the AstrBot environment."""
import copy
from contextlib import closing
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
        for text, allowed in [('/补发日报 学习 今天', True), ('/daily-report usage yesterday', True),
                              ('/usage-report 2026-12-15', True), ('/补发日报外泄', False), ('/help', False)]:
            event.message_str = text
            event.message_obj.raw_message = {'message': [{'type': 'text', 'data': {'text': text}}]}
            self.assertEqual(fixtures.main.LongtuQqBridge._is_allowed_bridge_slash_command(event), allowed)
