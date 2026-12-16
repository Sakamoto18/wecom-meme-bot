"""Run in the installed AstrBot Python environment; all external I/O is fake.

LONGTU_BRIDGE_TEST_PLUGIN_ROOT must point at the isolated candidate checkout.
The production plugin/services are never loaded or restarted by these tests.
"""
import asyncio
import copy
import os
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from test import test_gallery_reaction as fixtures
from astrbot_plugin_longtu_bridge import main
from astrbot_plugin_longtu_bridge.adapter_bridge import AdapterBridge
from astrbot_plugin_longtu_bridge.adapters import DeliveryError


def create_bridge(mode):
    with patch.dict(os.environ, {'LONGTU_QQ_TRANSPORT_MODE': mode}), \
            patch.object(main.Star, '__init__', return_value=None):
        return main.LongtuQqBridge(SimpleNamespace(), {})


class RegisteredAdapter:
    def __new__(cls):
        return create_bridge('adapter')


class AdapterRegressionTests(fixtures.GalleryReactionTests):
    """Run existing complete handler scenarios via the real adapter selector."""
    def setUp(self):
        selection = patch.object(fixtures, 'LongtuQqBridge', RegisteredAdapter)
        selection.start()
        self.addCleanup(selection.stop)


class IntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_proactive_pacing_counts_backend_time_in_both_transports(self):
        response = {'mode': 'chat', 'active_reply': True,
                    'messages': [{'type': 'text', 'text': '主动回复'}]}
        for mode in ('legacy', 'adapter'):
            for generated, remaining in ((2, 3), (8, 0)):
                with self.subTest(mode=mode, generated=generated):
                    bridge, event, _, _ = self.build(response, mode)
                    del bridge._sleep_before_reply
                    bridge.config.update(reply_delay_min_seconds=5, reply_delay_max_seconds=5)
                    now = 100.0

                    async def backend(payload):
                        nonlocal now
                        now += generated
                        return copy.deepcopy(response)

                    bridge._request_backend = backend
                    clock = SimpleNamespace(monotonic=lambda: now, time=main.time.time)
                    with patch.object(main, 'time', clock), patch.object(main.asyncio, 'sleep', new_callable=AsyncMock) as sleep:
                        sent = await fixtures.drive(bridge, event)
                    self.assertEqual(event._longtu_reply_started_at, 100)
                    self.assertEqual(sent[0].chain[0].text, '主动回复')
                    if remaining:
                        sleep.assert_awaited_once_with(remaining)
                    else:
                        sleep.assert_not_awaited()

    async def test_cold_card_and_upload_get_separate_deadlines_and_precede_video(self):
        wait_for = asyncio.wait_for
        for mode in ('legacy', 'adapter'):
            bridge, event, _, _ = self.build(fixtures.VIDEO, mode)
            sent = []

            async def cold_card(message):
                # Scaled time reproduces a 17-second cold start plus a 14-second
                # QQ upload, both of which the old shared 12-second limit cut off.
                await asyncio.sleep(.17)
                return 'cold-card'

            async def send(action, **kwargs):
                kind = kwargs['message'][0]['type']
                if kind == 'image':
                    await asyncio.sleep(.14)
                sent.append(kind)
                return {'message_id': len(sent)}

            bridge._video_card = cold_card
            event.bot.call_action = send
            async def scaled_wait(task, timeout):
                return await wait_for(task, timeout * .01)
            with patch.object(main.asyncio, 'wait_for', side_effect=scaled_wait):
                await fixtures.drive(bridge, event)
            self.assertEqual(sent, ['image', 'video'])

    async def test_card_upload_timeout_does_not_retry_or_block_video(self):
        for mode in ('legacy', 'adapter'):
            bridge, event, _, _ = self.build(fixtures.VIDEO, mode)
            bridge._video_card = AsyncMock(return_value='card')
            sent = []

            async def send(action, **kwargs):
                kind = kwargs['message'][0]['type']
                sent.append(kind)
                if kind == 'image':
                    await asyncio.Event().wait()
                return {'message_id': 1}

            event.bot.call_action = send
            with patch.object(main, 'CARD_SEND_TIMEOUT_SECONDS', .01):
                await fixtures.drive(bridge, event)
            self.assertEqual(sent, ['image', 'video'])

    async def test_missing_card_receipt_is_not_success(self):
        bridge, event, _, _ = self.build(fixtures.VIDEO, 'legacy')
        bridge._video_card = AsyncMock(return_value='card')
        event.bot.call_action = AsyncMock(return_value={})
        self.assertFalse(await bridge._send_media_card(event, fixtures.VIDEO['messages'][0]))
        event.bot.call_action.assert_awaited_once()

    async def test_repeat_sends_after_two_seconds_while_same_group_model_reply_continues(self):
        from astrbot_plugin_longtu_bridge.reply_activity import activity_for
        for mode in ('legacy', 'adapter'):
            bridge, question, _, _ = self.build({}, mode)
            del bridge._sleep_before_reply
            question.message_str = '原来的问题'
            repeated = copy.copy(question)
            repeated.message_str = '复读内容'
            repeated.message_obj = SimpleNamespace(message_id='556', self_id='2170902293')
            bridge._raw_text = lambda event: event.message_str
            bridge._text_for_backend = lambda event, *a, **kw: event.message_str
            bridge._should_reply = lambda event: event is question
            bridge._should_observe = lambda event: True
            bridge._media_group_enabled = lambda *a: False
            entered, release = asyncio.Event(), asyncio.Event()
            repeat_waiting, release_repeat = asyncio.Event(), asyncio.Event()
            delays = []

            async def backend(payload):
                if payload['text'] == question.message_str:
                    entered.set()
                    await release.wait()
                    return {'mode': 'chat', 'messages': [{'type': 'text', 'text': '原来的模型回复'}]}
                return {'mode': 'repeat-reply', 'active_reply': True,
                        'messages': [{'type': 'text', 'text': repeated.message_str}]}

            async def sleep(delay):
                delays.append(delay)
                repeat_waiting.set()
                await release_repeat.wait()

            bridge._request_backend = backend
            pending = asyncio.create_task(fixtures.drive(bridge, question))
            repeat_task = None
            try:
                await asyncio.wait_for(entered.wait(), 1)
                with patch.object(main.asyncio, 'sleep', side_effect=sleep):
                    repeat_task = asyncio.create_task(fixtures.drive(bridge, repeated))
                    await asyncio.wait_for(repeat_waiting.wait(), 1)
                    self.assertEqual(activity_for(bridge).status()['activeMessages'], 2)
                    self.assertEqual(delays, [2])
                    release_repeat.set()
                    sent = await asyncio.wait_for(repeat_task, 1)
                self.assertFalse(pending.done())
                self.assertEqual([part.text for part in sent[0].chain], ['复读内容'])
                self.assertEqual(activity_for(bridge).status()['activeMessages'], 1)
                release.set()
                answer = await asyncio.wait_for(pending, 1)
                self.assertEqual([part.text for part in answer[0].chain], ['原来的模型回复'])
                self.assertEqual(activity_for(bridge).status()['activeMessages'], 0)
            finally:
                release.set()
                release_repeat.set()
                await asyncio.gather(pending, *([repeat_task] if repeat_task else []))

    async def test_crazy_thursday_collection_and_preview_keep_whitespace_in_both_modes(self):
        body = '  肯    肯  德德德\n肯    肯  德\n\n\n\t基    基\n  '
        for mode in ('legacy', 'adapter'):
            for command, response in (('/crazy-thursday-add\n' + body, '已收集：\n' + body),
                                      ('/crazy-thursday', body)):
                bridge, event, _, _ = self.build({'messages': [{'type': 'text', 'text': response}]}, mode)
                del bridge._is_slash_command
                del bridge._raw_text
                event.message_obj.raw_message = {'message': [{'type': 'text', 'data': {'text': command}}]}
                event.message_str = command.lstrip('/').strip()
                event.is_private_chat = lambda: True
                bridge._request_backend = AsyncMock(return_value={'messages': [{'type': 'text', 'text': response}]})
                yielded = await fixtures.drive(bridge, event)
                payload = bridge._request_backend.call_args.args[0]
                if command.startswith('/crazy-thursday-add'):
                    self.assertEqual(payload['crazy_thursday_entry'], body)
                self.assertEqual(yielded[0].text, response)
                generated = await bridge._generate_crazy_thursday_text(main.datetime.now().date(), scheduled=True)
                self.assertEqual(generated, response)

    def build(self, response, mode='adapter'):
        bridge_type = RegisteredAdapter if mode == 'adapter' else main.LongtuQqBridge
        with patch.object(fixtures, 'LongtuQqBridge', bridge_type):
            result = fixtures.build(copy.deepcopy(response))
        # Delivery timing is covered separately; transport parity must not sleep randomly.
        result[0]._sleep_before_reply = AsyncMock()
        self.addAsyncCleanup(result[0].video_delivery_cache.close) if hasattr(result[0], 'video_delivery_cache') else None
        return result

    async def test_constructor_binds_only_opt_in_and_keeps_registered_dispatcher(self):
        for mode in ('legacy', 'adapter'):
            bridge = create_bridge(mode)
            self.addAsyncCleanup(bridge.video_delivery_cache.close)
            self.assertEqual(bridge.transport_mode, mode)
            self.assertIs(bridge.on_qq_message.__func__, main.LongtuQqBridge.on_qq_message)
            self.assertIs(bridge._send_forward_from_backend.__func__,
                          (AdapterBridge if mode == 'adapter' else main.LongtuQqBridge)._send_forward_from_backend)
            event = SimpleNamespace(message_obj=SimpleNamespace(raw_message={'message': [
                {'type': 'text', 'data': {'text': '原文'}},
                {'type': 'json', 'data': {'data': '{"url":"https://example/card"}'}}]}),
                get_messages=lambda: [])
            self.assertEqual(bridge._raw_text(event), '原文')
            self.assertEqual(bridge._rich_segments(event), main.LongtuQqBridge._rich_segments(event))
            with patch.object(AdapterBridge, 'rescue_pure_mention_before_default_llm', new_callable=AsyncMock) as rescue:
                if mode == 'adapter':
                    await bridge.rescue_pure_mention_before_default_llm(event)
                    rescue.assert_awaited_once_with(bridge, event)

    async def test_success_payload_and_onebot_arguments_match_legacy(self):
        for response in (fixtures.GALLERY, fixtures.VIDEO,
                         {'mode': 'chat', 'messages': [{'type': 'text', 'text': '你好'}]}):
            results = []
            for mode in ('legacy', 'adapter'):
                bridge, event, reactions, _ = self.build(response, mode)
                bridge._request_backend = AsyncMock(return_value=copy.deepcopy(response))
                event.bot.call_action = AsyncMock(return_value={'message_id': 42})
                event.stop_event = unittest.mock.Mock()
                yielded = await fixtures.drive(bridge, event)
                event.stop_event.assert_called_once()
                results.append((bridge._request_backend.call_args_list,
                                event.bot.call_action.call_args_list, reactions,
                                [[c.toDict() for c in result.chain] for result in yielded]))
            self.assertEqual(results[0], results[1])

    async def test_forward_records_read_only_from_explicit_quote_in_both_modes(self):
        for mode in ('legacy', 'adapter'):
            for quoted, waking in ((False, False), (False, True), (True, False), (True, True)):
                bridge, event, _, _ = self.build({'mode': 'chat', 'messages': []}, mode)
                current = main.Comp.Forward(id='current-record')
                nested = main.Comp.Forward(id='quoted-record')
                components = [current, main.Comp.Plain('看看')]
                if quoted:
                    components.append(main.Comp.Reply(id='quote', chain=[nested]))
                event.get_messages = lambda: components
                event.message_str = '看看'
                bridge._raw_text = lambda e: '看看'
                bridge._text_for_backend = lambda *a, **k: '看看'
                bridge._should_reply = lambda e: waking
                bridge._should_observe = lambda e: True
                bridge._quoted_message_chain = AsyncMock(return_value=[nested])
                bridge._forwarded_content = AsyncMock(return_value=('内层正文', []))
                bridge._request_backend = AsyncMock(return_value={'mode': 'observe', 'messages': []})
                await fixtures.drive(bridge, event)
                if quoted and waking:
                    bridge._forwarded_content.assert_awaited_once_with(event, [nested], refresh=True)
                else:
                    bridge._forwarded_content.assert_not_awaited()
                if bridge._request_backend.called:
                    payload = bridge._request_backend.call_args.args[0]
                    self.assertEqual(payload['forwarded_text'], '')
                    self.assertEqual(payload['forward_image_base64s'], [])

    async def test_unknown_gallery_never_retries_or_falls_back(self):
        for result, mode in ((None, 'media-gallery'), ({}, 'media-gallery'), ({}, 'chat')):
            response = {**fixtures.GALLERY, 'mode': mode}
            bridge, event, reactions, _ = self.build(response)
            event.bot.call_action = AsyncMock(return_value=result)
            yielded = await fixtures.drive(bridge, event)
            self.assertEqual(reactions, [False])
            self.assertEqual(len(yielded), 1)
            self.assertIn('未能全部确认', yielded[0].text)
            event.bot.call_action.assert_awaited_once()
        bridge, event, _, _ = self.build(fixtures.GALLERY)
        event.bot.call_action = AsyncMock(side_effect=asyncio.TimeoutError())
        yielded = await fixtures.drive(bridge, event)
        self.assertEqual(len(yielded), 1)
        self.assertIn('未能全部确认', yielded[0].text)
        event.bot.call_action.assert_awaited_once()

    async def test_outer_bundle_deadline_does_not_fall_back(self):
        response = copy.deepcopy(fixtures.VIDEO)
        response['messages'] *= 2
        bridge, event, _, _ = self.build(response)
        started = []
        async def blocked(action, **kwargs):
            started.append(action)
            await asyncio.Event().wait()
        event.bot.call_action = blocked
        with patch('astrbot_plugin_longtu_bridge.adapter_bridge.VIDEO_SEND_TIMEOUT_SECONDS', 0.01):
            with self.assertRaises(DeliveryError) as raised:
                await fixtures.drive(bridge, event)
        self.assertEqual(raised.exception.outcome, 'unknown')
        self.assertEqual(started, ['send_group_forward_msg'])


if __name__ == '__main__':
    unittest.main()


class ReplyActivityIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_operational_status_is_authenticated_and_tracks_real_handler_delivery(self):
        import json
        from astrbot_plugin_longtu_bridge.reply_activity import activity_for
        for mode in ('legacy', 'adapter'):
            selection = RegisteredAdapter if mode == 'adapter' else main.LongtuQqBridge
            with patch.object(fixtures, 'LongtuQqBridge', selection):
                bridge, event, _, _ = fixtures.build({'mode': 'chat', 'messages': [{'type': 'text', 'text': 'hello'}]})
            bridge._api_token = lambda: 'local-test-token'
            bridge._sleep_before_reply = AsyncMock()
            denied = await bridge._handle_operations(SimpleNamespace(headers={}))
            self.assertEqual(denied.status, 401)
            generator = bridge.on_qq_message(event)
            await generator.__anext__()
            status = await bridge._handle_operations(SimpleNamespace(headers={'Authorization': 'Bearer local-test-token'}))
            self.assertEqual(json.loads(status.body)['activeMessages'], 1)
            self.assertEqual(activity_for(bridge).status()['idleSeconds'], 0)
            await generator.aclose()
            self.assertEqual(activity_for(bridge).status()['activeMessages'], 0)
            if hasattr(bridge, 'video_delivery_cache'):
                await bridge.video_delivery_cache.close()

    async def test_delayed_reply_is_busy_before_first_yield(self):
        from astrbot_plugin_longtu_bridge.reply_activity import activity_for
        bridge, event, _, _ = fixtures.build({'mode': 'chat', 'messages': [{'type': 'text', 'text': 'hello'}]})
        entered, release = asyncio.Event(), asyncio.Event()
        async def delay(*args):
            entered.set()
            await release.wait()
        bridge._sleep_before_reply = delay
        generator = bridge.on_qq_message(event)
        pending = asyncio.create_task(generator.__anext__())
        await asyncio.wait_for(entered.wait(), 2)
        self.assertEqual(activity_for(bridge).status()['activeMessages'], 1)
        release.set()
        await pending
        self.assertEqual(activity_for(bridge).status()['activeMessages'], 1)
        await generator.aclose()
        self.assertEqual(activity_for(bridge).status()['activeMessages'], 0)
