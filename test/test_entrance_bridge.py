"""Exercise registered OneBot handlers in the installed AstrBot environment with fake sends."""
import asyncio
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
