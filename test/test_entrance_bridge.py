"""Exercise registered OneBot handlers in the installed AstrBot environment with fake sends."""
import asyncio
import base64
import os
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from astrbot_plugin_longtu_bridge.entrance_effect import Entrances
from test.test_entrance_effect import PAIR, CAPTION, picture
from test.test_transport_bridge_integration import create_bridge


class EntranceBridgeTests(unittest.IsolatedAsyncioTestCase):
    async def test_slow_greeting_does_not_delay_chat_in_either_transport(self):
        for mode in ('legacy', 'adapter'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp, \
                    patch.dict(os.environ, LONGTU_QQ_ALLOWED_GROUPS=PAIR[0]):
                bridge = create_bridge(mode)
                bridge.entrances = Entrances(Path(tmp) / 'db')
                now = int(time.time())
                bridge.entrances.configure(PAIR, 1800, CAPTION, picture(), now - 1800)
                started, release = asyncio.Event(), asyncio.Event()

                async def send(*args, **kwargs):
                    started.set()
                    await release.wait()
                    return {'message_id': 888}

                async def chat(event):
                    yield 'normal chat'

                bridge._handle_onebot_message = chat
                event = SimpleNamespace(
                    is_private_chat=lambda: False, get_group_id=lambda: PAIR[0],
                    get_sender_id=lambda: PAIR[1], get_self_id=lambda: '30003',
                    bot=SimpleNamespace(call_action=AsyncMock(side_effect=send)),
                    stop_event=Mock(), message_str='hello',
                    message_obj=SimpleNamespace(message_id='88', raw_message={
                        'time': now, 'post_type': 'message', 'message_type': 'group',
                        'message': [{'type': 'text', 'data': {'text': 'hello'}}]}))

                async def collect():
                    return [v async for v in bridge.on_qq_message(event)]

                try:
                    self.assertEqual(await asyncio.wait_for(collect(), 2), ['normal chat'])
                    self.assertEqual(await asyncio.wait_for(collect(), 2), ['normal chat'])
                    await asyncio.wait_for(started.wait(), 2)
                    self.assertEqual(bridge._reply_activity.active, 1)
                    event.stop_event.assert_not_called()
                    release.set()
                    await asyncio.gather(*bridge.entrances.tasks)
                    self.assertEqual(bridge._reply_activity.active, 0)
                    event.bot.call_action.assert_awaited_once()
                    call = event.bot.call_action.call_args
                    self.assertEqual(call.args, ('send_group_msg',))
                    self.assertEqual(call.kwargs['group_id'], int(PAIR[0]))
                    self.assertEqual([s['type'] for s in call.kwargs['message']], ['image', 'text', 'at'])
                    self.assertEqual(call.kwargs['message'][-1]['data']['qq'], PAIR[1])
                finally:
                    release.set()
                    await bridge.entrances.close()

    async def test_private_edits_use_original_slash_and_never_call_chat(self):
        for mode in ('legacy', 'adapter'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp, \
                    patch.dict(os.environ, LONGTU_QQ_ALLOWED_GROUPS=PAIR[0], LONGTU_QQ_ADMIN_USERS='44444'):
                bridge = create_bridge(mode)
                bridge.entrances = Entrances(Path(tmp) / 'db')
                now = int(time.time())
                bridge.entrances.configure(PAIR, 1800, CAPTION, picture(), now - 600)
                replacement = picture(color='green')
                bridge._image_base64s = AsyncMock(return_value=[base64.b64encode(replacement).decode()])
                bridge._request_backend = AsyncMock()
                event = SimpleNamespace(
                    is_private_chat=lambda: True, get_sender_id=lambda: '44444', get_self_id=lambda: '30003',
                    get_messages=lambda: [], bot=SimpleNamespace(call_action=AsyncMock(return_value={'message_id': 9})),
                    stop_event=Mock(), message_obj=SimpleNamespace(raw_message={}))
                try:
                    for command in ('/进场文案 10001 20002 欢迎 {at} 归来！', '/进场冷却 10001 20002 15m',
                                    '/进场换图 10001 20002'):
                        event.message_str = command[1:]
                        event.message_obj.raw_message['message'] = [{'type': 'text', 'data': {'text': command}}]
                        self.assertEqual([v async for v in bridge.on_qq_message(event)], [])
                        call = event.bot.call_action.call_args
                        self.assertEqual(call.args, ('send_private_msg',))
                        self.assertEqual(call.kwargs['user_id'], 44444)
                        self.assertIn('已更新', call.kwargs['message'][0]['data']['text'])
                    event.message_str = '进场列表'
                    event.message_obj.raw_message['message'] = [{'type': 'text', 'data': {'text': '/进场列表'}}]
                    self.assertEqual([v async for v in bridge.on_qq_message(event)], [])
                    call = event.bot.call_action.call_args
                    self.assertEqual(call.args, ('send_private_msg',))
                    self.assertEqual(call.kwargs['user_id'], 44444)
                    parts = call.kwargs['message']
                    self.assertEqual([p['type'] for p in parts], ['text', 'image'])
                    self.assertIn('群 10001 · QQ 20002 · 15 分钟', parts[0]['data']['text'])
                    self.assertIn('欢迎 {at} 归来！', parts[0]['data']['text'])
                    self.assertEqual(base64.b64decode(parts[1]['data']['file'][9:]), replacement)
                    self.assertEqual(event.bot.call_action.await_count, 4)
                    self.assertEqual(event.stop_event.call_count, 4)
                    bridge._request_backend.assert_not_awaited()
                    bridge._image_base64s.assert_awaited_once()
                    self.assertEqual(bridge.entrances.record(PAIR, now + 300, 'next', now + 300),
                                     ('欢迎 {at} 归来！', replacement))
                finally:
                    await bridge.entrances.close()
