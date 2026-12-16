"""Execute the bridge pacing methods without requiring a running QQ adapter."""
import ast
import asyncio
import logging
import os
from pathlib import Path
import random
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

source = ast.parse((Path(__file__).resolve().parents[1] / 'astrbot_plugin_longtu_bridge/main.py').read_text())
bridge = next(n for n in source.body if isinstance(n, ast.ClassDef) and n.name == 'LongtuQqBridge')
methods = [n for n in bridge.body if getattr(n, 'name', '') in ('_reply_delay_window', '_sleep_before_reply')]
namespace = dict(asyncio=asyncio, os=os, random=random, time=time, AstrMessageEvent=object, logger=logging.getLogger('delay-test'))
exec(compile(ast.fix_missing_locations(ast.Module(body=[ast.ClassDef(
    name='Bridge', bases=[], keywords=[], body=methods, decorator_list=[],
)], type_ignores=[])), '<bridge-delay>', 'exec'), namespace)


class ReplyDelayTests(unittest.IsolatedAsyncioTestCase):
    async def test_official_chat_never_uses_napcat_delay(self):
        with patch.object(asyncio, 'sleep', new_callable=AsyncMock) as sleep:
            for platform in ('qq_official', 'qq_official_webhook'):
                self.event.get_platform_name = lambda: platform
                await self.bridge._sleep_before_reply(self.event, {'mode':'chat','messages':[{'type':'text'}]})
            sleep.assert_not_awaited()

    def setUp(self):
        self.bridge = namespace['Bridge']()
        self.bridge.config = {}
        self.event = SimpleNamespace(is_private_chat=lambda: False, get_group_id=lambda: 'one')
        env = patch.dict(os.environ, {}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    async def test_fresh_and_cached_media_and_error_notices_skip_random_delay(self):
        with patch.object(asyncio, 'sleep', new_callable=AsyncMock) as sleep:
            for mode in ('media', 'media-gallery', 'media-unavailable', 'management-relation-import'):
                for cached in (False, True):
                    await self.bridge._sleep_before_reply(self.event, {
                        'mode': mode, 'cached': cached, 'active_reply': True, 'messages': [{'type': 'text', 'text': 'result'}],
                    })
            sleep.assert_not_awaited()

    async def test_proactive_chat_keeps_delay_and_silent_observations_do_not_sleep(self):
        with patch.object(asyncio, 'sleep', new_callable=AsyncMock) as sleep, patch.object(random, 'uniform', return_value=5) as sample:
            await self.bridge._sleep_before_reply(self.event, {'mode': 'chat', 'active_reply': True, 'messages': [{'type': 'text'}]})
            sample.assert_called_once_with(3, 6)
            sleep.assert_awaited_once_with(5)
            sleep.reset_mock()
            await self.bridge._sleep_before_reply(self.event, {'messages': []})
            self.bridge.config['reply_delay_enabled'] = False
            await self.bridge._sleep_before_reply(self.event, {'active_reply': True, 'messages': [{'type': 'text'}]})
            sleep.assert_not_awaited()

    async def test_generation_time_counts_toward_total_and_slow_replies_do_not_wait(self):
        self.event._longtu_reply_started_at = 100
        response = {'mode': 'chat', 'active_reply': True, 'messages': [{'type': 'text'}]}
        with patch.object(asyncio, 'sleep', new_callable=AsyncMock) as sleep, patch.object(random, 'uniform', return_value=5):
            for now, remaining in ((102, 3), (105, 0), (130, 0)):
                with self.subTest(now=now), patch.dict(namespace, time=SimpleNamespace(monotonic=lambda: now)):
                    await self.bridge._sleep_before_reply(self.event, response)
                    if remaining:
                        sleep.assert_awaited_once_with(remaining)
                    else:
                        sleep.assert_not_awaited()
                    sleep.reset_mock()

    async def test_timed_direct_replies_use_total_floor_on_both_qq_channels(self):
        self.event._longtu_reply_started_at = 100
        response = {'mode': 'model', 'messages': [{'type': 'text'}],
                    'reply_timing': {'backend_ms': 1000, 'min_ms': 3100, 'target_ms': 20000}}
        with patch.object(asyncio, 'sleep', new_callable=AsyncMock) as sleep, patch.object(random, 'uniform', return_value=3.5) as sample:
            for platform in ('aiocqhttp', 'qq_official', 'qq_official_webhook'):
                self.event.get_platform_name = lambda: platform
                for now, remaining in ((101, 2.5), (119, 0), (125, 0)):
                    with self.subTest(platform=platform, now=now), patch.dict(namespace, time=SimpleNamespace(monotonic=lambda: now)):
                        await self.bridge._sleep_before_reply(self.event, response)
                        sample.assert_called_with(3.1, 6)
                        if remaining:
                            sleep.assert_awaited_once_with(remaining)
                        else:
                            sleep.assert_not_awaited()
                        sleep.reset_mock()

    async def test_group_repeat_waits_two_seconds_independent_of_proactive_settings(self):
        with patch.dict(os.environ, {
            'LONGTU_QQ_REPLY_DELAY_ENABLED': 'true',
            'LONGTU_QQ_REPLY_DELAY_MIN_SECONDS': '60',
            'LONGTU_QQ_REPLY_DELAY_MAX_SECONDS': '60',
        }), patch.object(asyncio, 'sleep', new_callable=AsyncMock) as sleep:
            for text in ('+1', '这也太巧了'):
                with self.subTest(text=text):
                    await self.bridge._sleep_before_reply(self.event, {
                        'mode': 'repeat-reply',
                        'messages': [{'type': 'text', 'text': text}],
                        'active_reply': True,
                        'active_reply_priority': 'may',
                    })
                    sleep.assert_awaited_once_with(2)
                    sleep.reset_mock()
            await self.bridge._sleep_before_reply(self.event, {
                'mode': 'chat',
                'messages': [{'type': 'text', 'text': '+1'}],
                'active_reply': True,
                'active_reply_priority': 'may',
            })
            sleep.assert_awaited_once_with(60)
            sleep.reset_mock()
            with patch.dict(os.environ, {'LONGTU_QQ_REPLY_DELAY_ENABLED': 'false'}):
                await self.bridge._sleep_before_reply(self.event, {
                    'mode': 'repeat-reply', 'active_reply': True, 'messages': [{'type': 'text', 'text': '+1'}],
                })
            sleep.assert_awaited_once_with(2)

    async def test_three_media_groups_finish_while_chat_waits(self):
        started, finish = asyncio.Event(), asyncio.Event()
        async def sleep(delay):
            started.set()
            await finish.wait()
        with patch.object(asyncio, 'sleep', side_effect=sleep):
            chat = asyncio.create_task(self.bridge._sleep_before_reply(self.event, {'mode': 'chat', 'active_reply': True, 'messages': [{}]}))
            try:
                await asyncio.wait_for(started.wait(), .5)
                await asyncio.wait_for(asyncio.gather(*[
                    self.bridge._sleep_before_reply(
                        SimpleNamespace(is_private_chat=lambda: False, get_group_id=lambda: group),
                        {'mode': 'media', 'messages': [{'type': 'video'}]},
                    ) for group in ('one', 'two', 'three')
                ]), .5)
                self.assertFalse(chat.done())
            finally:
                finish.set()
                await chat

    async def test_direct_group_and_private_answers_never_wait_even_when_delay_enabled(self):
        self.bridge.config = {'reply_delay_enabled': True, 'reply_delay_min_seconds': 60, 'reply_delay_max_seconds': 60}
        with patch.object(asyncio, 'sleep', new_callable=AsyncMock) as sleep:
            for private in (False, True):
                self.event.is_private_chat = lambda: private
                for mode in ('model', 'chat', 'longtu', 'grounded-knowledge'):
                    await self.bridge._sleep_before_reply(self.event, {'mode': mode, 'messages': [{'type': 'text', 'text': 'answer'}]})
            sleep.assert_not_awaited()
