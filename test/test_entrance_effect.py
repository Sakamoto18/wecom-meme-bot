"""No QQ traffic. Exercise the real sliding clock, original GIF and OneBot segments."""
import asyncio
import base64
from io import BytesIO
import os
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from PIL import Image

from astrbot_plugin_longtu_bridge.entrance_effect import Entrances, segments


PAIR = ('10001', '20002')
CAPTION = '热烈欢迎回来！'


def picture(animated=True, color='red'):
    buffer = BytesIO()
    first = Image.new('RGB', (8, 8), color)
    first.save(buffer, format='GIF', save_all=animated,
               append_images=[Image.new('RGB', (8, 8), 'blue')] if animated else [],
               loop=0, duration=100)
    return buffer.getvalue()


class EntranceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / 'test.sqlite'
        self.store = Entrances(self.path)
        self.t = int(time.time())
        self.gif = picture()
        self.store.configure(PAIR, 1800, CAPTION, self.gif, self.t - 1800)
        self.logger = Mock()
        self.bridge = SimpleNamespace(
            _group_is_allowed=lambda e: True, _allowed_groups=lambda: {PAIR[0]},
            _image_base64s=AsyncMock(return_value=[base64.b64encode(self.gif).decode()]),
            _send_onebot_segments=AsyncMock(return_value={'message_id': 123}))
        self.event = SimpleNamespace(
            get_self_id=lambda: '50005', is_private_chat=lambda: False,
            get_group_id=lambda: PAIR[0], get_sender_id=lambda: PAIR[1], get_messages=lambda: [],
            message_obj=SimpleNamespace(message_id='7', raw_message={
                'post_type': 'message', 'message_type': 'group', 'time': self.t,
                'message': [{'type': 'image', 'data': {}}]}))

    async def asyncTearDown(self):
        await self.store.close()
        self.tmp.cleanup()

    def test_every_message_restarts_window_and_exact_boundary_is_inclusive(self):
        last = self.t - 1800
        self.assertEqual(self.store.record(PAIR, last, 'first', last), (CAPTION, self.gif))
        for i, gap in enumerate([1740, 60, 1740, 1799, 10, 1, 1799]):
            last += gap
            self.assertIsNone(self.store.record(PAIR, last, str(i), last))
        last += 1800
        self.assertEqual(self.store.record(PAIR, last, '8', last), (CAPTION, self.gif))
        self.assertIsNone(self.store.record(PAIR, last + 1, '9', last + 1))
        self.assertIsNone(self.store.record(PAIR, last + 1800, '10', last + 1800))
        self.assertIsNotNone(self.store.record(PAIR, last + 3600, '11', last + 3600))

    def test_duplicate_old_newer_and_delayed_events(self):
        self.assertIsNotNone(self.store.record(PAIR, self.t, 'a', self.t))
        self.assertIsNone(self.store.record(PAIR, self.t + 1800, 'a', self.t + 1800))
        self.assertIsNone(self.store.record(PAIR, self.t - 4000, 'old', self.t))
        self.assertIsNone(self.store.record(PAIR, self.t + 100, 'b', self.t + 100))
        self.assertIsNone(self.store.record(PAIR, self.t + 2000, 'c', self.t + 2120))
        self.assertIsNone(self.store.record(PAIR, self.t + 2121, 'd', self.t + 2121))

    async def test_configured_member_only_and_restart(self):
        self.assertIsNone(self.store.record(('10000', PAIR[1]), self.t - 5, 'other', self.t))
        self.assertIsNone(self.store.record((PAIR[0], '30003'), self.t - 5, 'other', self.t))
        self.assertIsNotNone(self.store.record(PAIR, self.t, 'first', self.t))
        await self.store.close()
        self.store = Entrances(self.path)
        self.assertIsNone(self.store.record(PAIR, self.t + 1799, 'next', self.t + 1799))
        self.assertEqual(self.store.record(PAIR, self.t + 3599, 'later', self.t + 3599), (CAPTION, self.gif))

    async def test_image_only_and_burst_send_one_original_gif_caption_and_one_real_at(self):
        for i in range(5):
            self.event.message_obj.message_id = str(i)
            self.store.observe(self.bridge, self.event, self.logger)
        await asyncio.gather(*self.store.tasks)
        self.bridge._send_onebot_segments.assert_awaited_once()
        event, parts = self.bridge._send_onebot_segments.call_args.args
        self.assertIs(event, self.event)
        self.assertEqual([p['type'] for p in parts], ['image', 'text', 'at'])
        self.assertEqual(base64.b64decode(parts[0]['data']['file'].split('://')[1]), self.gif)
        self.assertEqual(parts[1]['data']['text'], '\n' + CAPTION + '\n')
        self.assertEqual(parts[2]['data']['qq'], PAIR[1])

    async def test_failed_send_is_not_retried_and_activity_finishes(self):
        self.bridge._send_onebot_segments.side_effect = asyncio.TimeoutError()
        self.store.observe(self.bridge, self.event, self.logger)
        await asyncio.gather(*self.store.tasks)
        self.store.observe(self.bridge, self.event, self.logger)
        self.bridge._send_onebot_segments.assert_awaited_once()
        self.logger.warning.assert_called_once()
        self.assertEqual(self.bridge._reply_activity.active, 0)

    async def test_nonmessage_self_private_and_disabled_group_do_not_move_clock(self):
        raw = self.event.message_obj.raw_message
        raw['post_type'] = 'notice'
        self.store.observe(self.bridge, self.event, self.logger)
        raw['post_type'] = 'message'
        for change in [dict(get_self_id=lambda: PAIR[1]), dict(is_private_chat=lambda: True)]:
            with patch.multiple(self.event, **change):
                self.store.observe(self.bridge, self.event, self.logger)
        self.bridge._group_is_allowed = lambda e: False
        self.store.observe(self.bridge, self.event, self.logger)
        self.assertFalse(self.store.tasks)
        self.assertIsNotNone(self.store.record(PAIR, self.t, 'msg', self.t))

    async def test_management_admin_permissions_allowlist_and_preview(self):
        self.event.is_private_chat = lambda: True
        run = lambda text: self.store.manage(self.bridge, self.event, text)
        cmd = '/进场添加 10001 30003 30m 你好 {at} 欢迎！'
        with patch.dict(os.environ, LONGTU_QQ_ADMIN_USERS='999'):
            self.assertIn('只有超级管理员', await run(cmd))
            self.bridge._image_base64s.assert_not_awaited()
        with patch.dict(os.environ, LONGTU_QQ_ADMIN_USERS='999, 20002'):
            self.assertIn('未开启', await run(cmd.replace('10001', '10002')))
            self.assertIn('30 分钟', await run(cmd))
            self.assertEqual(await run('/进场列表 10001'), '')
            self.assertIn('30003', self.bridge._send_onebot_segments.call_args.args[1][0]['data']['text'])
            self.assertIn('360 分钟', await run(cmd.replace('30m', '6h')))
            self.assertEqual(await run('/进场预览 10001 30003'), '')
            parts = self.bridge._send_onebot_segments.call_args.args[1]
            self.assertEqual(''.join(p['data']['text'] for p in parts[1:]), '\n你好 @30003 欢迎！')
            self.assertNotIn('at', [p['type'] for p in parts])
            self.assertIn('已删除', await run('/进场删除 10001 30003'))
            self.assertNotIn(('10001', '30003'), self.store.targets)
            self.assertIsNone(self.store.content(('10001', '30003')))

    def test_explicit_at_position_and_no_loss_from_invalid_replacement(self):
        parts = segments(PAIR[1], '欢迎 {at} 归来', self.gif)
        self.assertEqual([p['type'] for p in parts], ['image', 'text', 'at', 'text'])
        for gif in (picture(False), b'not a gif'):
            with self.assertRaises(ValueError):
                self.store.configure(PAIR, 1800, 'replacement', gif, self.t)
        with self.assertRaises(ValueError):
            self.store.configure(PAIR, 1800, '{at} {at}', self.gif, self.t)
        self.assertEqual(self.store.content(PAIR), (CAPTION, self.gif))
        self.assertIsNotNone(self.store.record(PAIR, self.t, 'new', self.t))

    async def test_external_import_refreshes_on_group_traffic_without_restart(self):
        self.store.remove(PAIR)
        importer = Entrances(self.path)
        importer.configure(PAIR, 1800, CAPTION, self.gif, self.t - 1800)
        await importer.close()
        self.store.refresh_at = 0
        self.assertFalse(await self.store.handle(self.bridge, self.event, '在吗', self.logger))
        await asyncio.gather(*self.store.tasks)
        self.bridge._send_onebot_segments.assert_awaited_once()

    async def test_management_is_consumed_only_as_a_command_and_never_runs_in_group(self):
        self.event.stop_event = Mock()
        cmd = '/进场删除 10001 20002'
        with patch.dict(os.environ, LONGTU_QQ_ADMIN_USERS=PAIR[1]):
            self.event.message_obj.raw_message['time'] -= 1
            self.assertTrue(await self.store.handle(self.bridge, self.event, cmd, self.logger))
            self.assertIn(PAIR, self.store.targets)
            self.assertFalse(self.store.tasks)
            self.bridge._send_onebot_segments.assert_not_awaited()
            self.assertFalse(await self.store.handle(self.bridge, self.event, '看看 ' + cmd, self.logger))
            await asyncio.gather(*self.store.tasks)
            self.bridge._send_onebot_segments.assert_awaited_once()
            self.bridge._send_onebot_segments.reset_mock()
            self.event.is_private_chat = lambda: True
            self.assertTrue(await self.store.handle(self.bridge, self.event, cmd, self.logger))
            self.assertNotIn(PAIR, self.store.targets)
            self.bridge._send_onebot_segments.assert_awaited_once()
            self.assertEqual(self.event.stop_event.call_count, 2)

    def snapshot(self):
        return self.store.db.execute(
            'SELECT caption, seconds, gif, last_at, last_id FROM rules JOIN activity USING(gid,uid) '
            'WHERE gid=? AND uid=?', PAIR).fetchone()

    async def private_command(self, text, admin=True):
        self.event.is_private_chat = lambda: True
        self.event.stop_event = Mock()
        self.bridge._send_onebot_segments.reset_mock()
        with patch.dict(os.environ, LONGTU_QQ_ADMIN_USERS=PAIR[1] if admin else '88888'):
            self.assertTrue(await self.store.handle(self.bridge, self.event, text, self.logger))
        self.event.stop_event.assert_called_once()
        self.bridge._send_onebot_segments.assert_awaited_once()
        return self.bridge._send_onebot_segments.call_args.args[1][0]['data']['text']

    async def test_edit_text_and_duration_independently_from_actual_last_message(self):
        self.store.record(PAIR, self.t, 'first', self.t)
        caption = '欢迎 {at} 回来！\n一起  玩 👏🏻'
        self.assertIn('已更新', await self.private_command('/进场文案 10001 20002 ' + caption))
        self.assertEqual(self.snapshot(), (caption, 1800, self.gif, self.t, 'first'))
        self.assertIn('60 分钟', await self.private_command('/进场冷却 10001 20002 1小时'))
        self.assertEqual(self.snapshot(), (caption, 3600, self.gif, self.t, 'first'))
        self.assertIsNone(self.store.record(PAIR, self.t + 1800, 'second', self.t + 1800))
        self.assertIn('5 分钟', await self.private_command('/进场冷却 10001 20002 5m'))
        self.assertEqual(self.snapshot(), (caption, 300, self.gif, self.t + 1800, 'second'))
        self.assertEqual(self.store.record(PAIR, self.t + 2100, 'third', self.t + 2100),
                         (caption, self.gif))
        self.bridge._image_base64s.assert_not_awaited()

    async def test_replace_gif_preserves_edits_and_activity_during_download(self):
        other = picture(color='green')
        self.assertNotEqual(other, self.gif)

        async def download(*args, **kwargs):
            self.store.record(PAIR, self.t, 'during', self.t)
            await self.store.manage(self.bridge, self.event, '/进场文案 10001 20002 新文案')
            await self.store.manage(self.bridge, self.event, '/进场冷却 10001 20002 2h')
            return [base64.b64encode(other).decode()]

        self.bridge._image_base64s.side_effect = download
        self.assertIn('已更新动图', await self.private_command('/进场换图 10001 20002'))
        self.assertEqual(self.snapshot(), ('新文案', 7200, other, self.t, 'during'))
        await self.store.close()
        self.store = Entrances(self.path)
        self.assertEqual(self.snapshot(), ('新文案', 7200, other, self.t, 'during'))

    async def test_invalid_edits_do_not_touch_rule_or_clock(self):
        before = self.snapshot()
        for cmd in ('/进场文案 10001 20002  ', '/进场文案 10001 20002 {at}{at}',
                    '/进场文案 10001 20002 ' + '哈' * 501, '/进场冷却 10001 20002 0m',
                    '/进场冷却 10001 20002 999999h', '/进场冷却 10001 20002 15m 多余参数',
                    '/进场换图 10001 20002 不需要文字', '/进场列表 10001 20002'):
            self.assertNotIn('已更新', await self.private_command(cmd))
            self.assertEqual(self.snapshot(), before)
        self.bridge._image_base64s.assert_not_awaited()
        for images in ([], ['bad'], ['one', 'two'], [base64.b64encode(picture(False)).decode()]):
            self.bridge._image_base64s.return_value = images
            self.assertNotIn('已更新', await self.private_command('/进场换图 10001 20002'))
            self.assertEqual(self.snapshot(), before)

    async def test_edits_require_admin_private_existing_rule_and_enabled_group(self):
        before = self.snapshot()
        for cmd in ('/进场文案 10001 20002 新的文字', '/进场冷却 10001 20002 90分钟', '/进场换图 10001 20002'):
            self.assertIn('只有超级管理员', await self.private_command(cmd, admin=False))
            self.assertIn('未找到', await self.private_command(cmd.replace('20002', '30003')))
            self.assertIn('未开启', await self.private_command(cmd.replace('10001', '40004')))
            self.event.is_private_chat = lambda: False
            self.event.message_obj.raw_message['time'] = self.t - 1800
            self.bridge._send_onebot_segments.reset_mock()
            with patch.dict(os.environ, LONGTU_QQ_ADMIN_USERS=PAIR[1]):
                self.assertTrue(await self.store.handle(self.bridge, self.event, cmd, self.logger))
            self.bridge._send_onebot_segments.assert_not_awaited()
            self.assertEqual(self.snapshot(), before)
        self.bridge._image_base64s.assert_not_awaited()
        self.assertEqual(self.store.targets, {PAIR})

    async def test_gif_download_does_not_recreate_a_deleted_rule(self):
        async def download(*args, **kwargs):
            self.store.remove(PAIR)
            return [base64.b64encode(self.gif).decode()]

        self.bridge._image_base64s.side_effect = download
        self.assertIn('已删除', await self.private_command('/进场换图 10001 20002'))
        self.assertIsNone(self.snapshot())

    async def test_list_shows_matching_originals_in_private_without_real_mentions_or_writes(self):
        before = self.snapshot()
        other = picture(color='green')
        self.store.configure(('10002', '30003'), 600, '欢迎 {at}', other, self.t)
        self.event.is_private_chat = lambda: True
        self.event.stop_event = Mock()
        with patch.dict(os.environ, LONGTU_QQ_ADMIN_USERS=PAIR[1]):
            await self.store.handle(self.bridge, self.event, '/进场列表', self.logger)
        calls = self.bridge._send_onebot_segments.call_args_list
        self.assertEqual(len(calls), 2)
        for call, label, data in zip(calls, ['群 10001 · QQ 20002 · 30 分钟\n' + CAPTION,
                                              '群 10002 · QQ 30003 · 10 分钟\n欢迎 {at}'], [self.gif, other]):
            event, msg = call.args
            self.assertTrue(event.is_private_chat())
            self.assertEqual([p['type'] for p in msg], ['text', 'image'])
            self.assertEqual(msg[0]['data']['text'], label + '\n')
            self.assertEqual(base64.b64decode(msg[1]['data']['file'].split('://')[1]), data)
        self.assertIn('30003', await self.private_command('/进场列表 10002'))
        self.assertIn('没有进场', await self.private_command('/进场列表 88888'))
        self.assertIn('只有超级管理员', await self.private_command('/进场列表', admin=False))
        self.assertEqual(self.snapshot(), before)

    async def test_list_pages_and_filtered_next_command(self):
        for i in range(6):
            self.store.configure(('10002', str(30000 + i)), 600, str(i), self.gif, self.t)
        self.event.is_private_chat = lambda: True
        with patch.dict(os.environ, LONGTU_QQ_ADMIN_USERS=PAIR[1]):
            self.assertIn('/进场列表 10002 第2页', await self.store.manage(
                self.bridge, self.event, '/进场列表 10002'))
            self.assertEqual(self.bridge._send_onebot_segments.await_count, 5)
            self.assertIn('30005', await self.private_command('/进场列表 10002 第2页'))
            self.assertIn('这一页没有', await self.private_command('/进场列表 第3页'))
            self.assertIn('超管私聊', await self.private_command('/进场列表 第0页'))

    async def test_list_unconfirmed_image_offers_preview_without_resending(self):
        self.event.is_private_chat = lambda: True
        self.bridge._send_onebot_segments.side_effect = asyncio.TimeoutError()
        with patch.dict(os.environ, LONGTU_QQ_ADMIN_USERS=PAIR[1]):
            result = await self.store.manage(self.bridge, self.event, '/进场列表')
        self.assertIn('/进场预览 10001 20002', result)
        self.bridge._send_onebot_segments.assert_awaited_once()

    async def test_new_private_rule_welcomes_immediately_then_requires_rolling_silence(self):
        self.store.remove(PAIR)
        with patch('astrbot_plugin_longtu_bridge.entrance_effect.time.time', return_value=self.t):
            reply = await self.private_command('/进场添加 10001 20002 30m 欢迎 {at}')
        self.assertIn('首次发言立即', reply)
        self.assertIn('30 分钟', reply)
        self.assertIsNone(self.store.record(PAIR, self.t - 1, 'older', self.t))
        self.assertEqual(self.store.record(PAIR, self.t, 'first', self.t), ('欢迎 {at}', self.gif))
        for gap, mid in [(0, 'first'), (0, 'burst'), (1740, 'second'), (1800, 'third'), (3599, 'fourth')]:
            self.assertIsNone(self.store.record(PAIR, self.t + gap, mid, self.t + gap))
        self.assertIsNotNone(self.store.record(PAIR, self.t + 5399, 'fifth', self.t + 5399))

    async def test_pending_first_survives_restart_edit_and_delayed_history(self):
        self.store.remove(PAIR)
        self.store.configure(PAIR, 1800, CAPTION, self.gif, self.t)
        await self.private_command('/进场文案 10001 20002 新欢迎词')
        await self.private_command('/进场冷却 10001 20002 3h')
        await self.store.close()
        self.store = Entrances(self.path)
        self.assertIsNone(self.store.record(PAIR, self.t + 1, 'late', self.t + 80))
        self.assertIsNone(self.store.record(PAIR, self.t + 81, '', self.t + 81))
        self.assertEqual(self.store.record(PAIR, self.t + 82, 'live', self.t + 82), ('新欢迎词', self.gif))
        await self.store.close()
        self.store = Entrances(self.path)
        self.assertIsNone(self.store.record(PAIR, self.t + 83, 'next', self.t + 83))

    async def test_overwrite_does_not_rearm_first_but_delete_and_readd_does(self):
        self.assertIsNotNone(self.store.record(PAIR, self.t, 'first', self.t))
        with patch('astrbot_plugin_longtu_bridge.entrance_effect.time.time', return_value=self.t + 120):
            result = await self.private_command('/进场添加 10001 20002 30m 新欢迎词')
        self.assertNotIn('首次发言立即', result)
        self.assertIsNone(self.store.record(PAIR, self.t + 1800, 'still-cooling', self.t + 1800))
        self.store.remove(PAIR)
        self.store.configure(PAIR, 1800, CAPTION, self.gif, self.t + 1801)
        self.assertIsNotNone(self.store.record(PAIR, self.t + 1802, 'again', self.t + 1802))

    async def test_pending_first_is_unique_across_connections_and_scoped_to_pair(self):
        other = ('99999', PAIR[1])
        self.store.configure(other, 3600, '另一个群', self.gif, self.t)
        second = Entrances(self.path)
        try:
            self.assertIsNotNone(second.record(PAIR, self.t - 1799, 'one', self.t - 1799))
            self.assertIsNone(self.store.record(PAIR, self.t - 1798, 'two', self.t - 1798))
            self.assertEqual(self.store.record(other, self.t + 1, 'other', self.t + 1), ('另一个群', self.gif))
        finally:
            await second.close()
