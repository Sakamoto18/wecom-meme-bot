"""Exercise real local HTTP disconnects without sending any QQ messages."""
import asyncio
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import aiohttp
from aiohttp import web

spec = importlib.util.spec_from_file_location('backend_request', Path(__file__).resolve().parents[1]
                                             / 'astrbot_plugin_longtu_bridge/backend_request.py')
backend = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backend)


class FollowupRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.session = MagicMock()
        self.base = dict(message_type='group', group_id='g', user_id='user',
                         bot_user_id='bot', text='补充条件', observe_only=True)
        self.direct = dict(mentions=[{'user_id': 'bot'}], observe_only=False)
        self.recover = AsyncMock(return_value={'mode': 'awaiting-followup', 'messages': []})
        self.observe = AsyncMock(return_value={'mode': 'observed', 'messages': []})
        for name, mock in [('request_reply', self.recover), ('read_response', self.observe)]:
            target = patch.object(backend, name, mock)
            target.start()
            self.addCleanup(target.stop)

    async def send(self, message_id, *, session=None, **fields):
        payload = dict(self.base, message_id=message_id, **fields)
        return await backend.request_backend(session or self.session, 'url', 'token', payload)

    async def test_bare_mention_window_keeps_observation_flag_and_is_scoped(self):
        await self.send('at', **self.direct, pure_bot_mention=True)
        for patch_fields in [{'bot_user_id': 'other'}, {'group_id': 'other'}, {'user_id': 'other'},
                             {'session': MagicMock()}, {'mentions': [{'user_id': 'other'}]},
                             {'quoted_user_id': 'other'}, {'forwarded_text': '群聊记录'}, {'text': '/stop'}]:
            self.assertEqual((await self.send('unrelated', **patch_fields))['mode'], 'observed')
        self.recover.return_value = {'mode': 'model', 'messages': [{'type': 'text'}]}
        self.assertEqual((await self.send('question'))['mode'], 'model')
        self.assertIs(self.recover.await_args.args[2]['observe_only'], True)
        self.assertEqual((await self.send('after'))['mode'], 'observed')
        self.assertEqual(self.recover.await_count, 2)

    async def test_superseded_and_duplicate_returns_cannot_close_newer_request(self):
        started = [asyncio.Event(), asyncio.Event()]
        release = [asyncio.Event(), asyncio.Event()]

        async def answer(_session, _url, payload, _headers):
            mid = payload['message_id']
            if mid in ('0', '1'):
                started[int(mid)].set()
                await release[int(mid)].wait()
                return {'mode': 'superseded', 'messages': []}
            return {'mode': 'model', 'messages': [{'type': 'text'}]}

        self.recover.side_effect = answer
        original = asyncio.create_task(self.send('0', **self.direct))
        await asyncio.wait_for(started[0].wait(), 1)
        next_request = asyncio.create_task(self.send('1'))
        await asyncio.wait_for(started[1].wait(), 1)
        release[0].set()
        await original
        self.assertEqual((await self.send('1'))['mode'], 'observed')
        self.assertEqual((await self.send('2'))['mode'], 'model')
        release[1].set()
        await next_request
        self.assertEqual((await self.send('after'))['mode'], 'observed')

    async def test_bare_timeout_limits_replay_and_ordinary_observations_bypass_cache(self):
        with patch.object(backend, 'time') as clock:
            clock.monotonic.return_value = 1
            await self.send('at', **self.direct, pure_bot_mention=True)
            clock.monotonic.return_value = 32
            self.assertEqual((await self.send('late'))['mode'], 'observed')
        for index in range(300):
            await self.send(str(index))
        self.assertEqual(self.recover.await_count, 1)
        self.assertEqual(self.observe.await_count, 301)

    async def test_independent_repeat_and_management_leave_original_request_protected(self):
        started, release = asyncio.Event(), asyncio.Event()

        async def answer(_session, _url, payload, _headers):
            mid = payload['message_id']
            if mid == 'original':
                started.set()
                await release.wait()
                return {'mode': 'superseded', 'messages': []}
            return {'mode': mid, 'messages': []}

        self.recover.side_effect = answer
        original = asyncio.create_task(self.send('original', **self.direct))
        await asyncio.wait_for(started.wait(), 1)
        try:
            for mode in ['repeat-reply', 'web-meme-learning-report', 'model']:
                self.assertEqual((await self.send(mode))['mode'], mode)
        finally:
            release.set()
            await original
        self.assertEqual((await self.send('after'))['mode'], 'observed')

    async def test_pending_window_is_bounded_and_ignores_bare_nudges(self):
        with patch.object(backend, 'time') as clock:
            clock.monotonic.return_value = 1
            await self.send('question', **self.direct)
            await self.send('nudge', **self.direct, pure_bot_mention=True)
            clock.monotonic.return_value = 65
            for index in range(4):
                self.assertEqual((await self.send(str(index)))['mode'], 'awaiting-followup')
            self.assertEqual((await self.send('overflow'))['mode'], 'observed')
            clock.monotonic.return_value = 186
            await self.send('second', quoted_user_id='bot', observe_only=False)
            clock.monotonic.return_value = 307
            self.assertEqual((await self.send('expired'))['mode'], 'observed')


class BackendRequestTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.calls = []
        self.session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=2))
        self.runner = None
        self.payload = {'media_share': True, 'message_id': '123', 'group_id': '913546080'}

    async def asyncTearDown(self):
        await self.session.close()
        if self.runner:
            await self.runner.cleanup()

    async def serve(self, action):
        async def handler(request):
            self.calls.append((request.headers.get('X-Longtu-Media-Request'), request.transport))
            return await action(request)
        app = web.Application()
        app.router.add_post('/', handler)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        site = web.TCPSite(self.runner, '127.0.0.1', 0)
        await site.start()
        return f'http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}/'

    async def test_disconnect_retries_once_on_fresh_connection_with_same_token(self):
        async def action(request):
            if len(self.calls) == 1:
                request.transport.close()
            return web.json_response({'ok': True, 'messages': [{'type': 'video'}]})
        url = await self.serve(action)
        result = await backend.request_backend(self.session, url, 'test', self.payload)
        self.assertEqual(result['messages'], [{'type': 'video'}])
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(len(self.calls[0][0]), 32)
        self.assertEqual(self.calls[0][0], self.calls[1][0])
        self.assertIsNot(self.calls[0][1], self.calls[1][1])

    async def test_persistent_disconnect_stops_after_two_attempts(self):
        async def action(request):
            request.transport.close()
            return web.Response()
        url = await self.serve(action)
        with self.assertRaises(aiohttp.ServerDisconnectedError):
            await backend.request_backend(self.session, url, 'test', self.payload)
        self.assertEqual(len(self.calls), 2)

    async def test_http_error_is_not_retried(self):
        async def action(request):
            return web.Response(status=401)
        url = await self.serve(action)
        with self.assertRaisesRegex(RuntimeError, 'HTTP 401'):
            await backend.request_backend(self.session, url, 'test', self.payload)
        self.assertEqual(len(self.calls), 1)

    async def test_unidentified_request_is_not_retried(self):
        async def action(request):
            request.transport.close()
            return web.Response()
        url = await self.serve(action)
        with self.assertRaises(aiohttp.ServerDisconnectedError):
            await backend.request_backend(self.session, url, 'test', {'text': 'status'})
        self.assertEqual(len(self.calls), 1)
        self.assertIsNone(self.calls[0][0])

    async def test_timeout_is_not_retried(self):
        async def action(request):
            await asyncio.sleep(.1)
            return web.json_response({'ok': True, 'messages': []})
        url = await self.serve(action)
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=.03)) as session:
            with self.assertRaises(TimeoutError):
                await backend.request_backend(session, url, 'test', self.payload)
        # On a busy Windows host the deadline may expire while connecting,
        # before the server observes a request. Neither case may be retried.
        self.assertLessEqual(len(self.calls), 1)


class ReplyRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=.03))
        self.runner = None
        self.posts = 0
        self.polls = 0
        self.ids = []
        self.payload = {'message_id': 'test-reply', 'group_id': '1109147947', 'text': '核查消息'}

    async def asyncTearDown(self):
        await self.session.close()
        if self.runner:
            await self.runner.cleanup()

    async def serve(self, action):
        self.app = web.Application()
        self.app.router.add_route('*', '/v1/qq/{name}', action)
        self.runner = web.AppRunner(self.app)
        await self.runner.setup()
        site = web.TCPSite(self.runner, '127.0.0.1', 0)
        await site.start()
        return f'http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}/v1/qq/message'

    async def test_followup_polls_the_same_job_past_ordinary_observation_timeout(self):
        base = dict(self.payload, message_type='group', bot_user_id='bot', user_id='user')
        followup = dict(base, message_id='part2', observe_only=True)

        async def action(request):
            if request.method == 'POST':
                self.posts += 1
                self.ids.append(request.headers['X-Longtu-Reply-Request'])
                if self.posts == 1:
                    return web.json_response({'ok': True, 'mode': 'awaiting-followup', 'messages': []})
                self.assertEqual(await request.json(), followup)
                await asyncio.sleep(.06)
                return web.json_response({'ok': True, 'mode': 'reply-pending',
                                          'request_id': self.ids[-1], 'messages': []}, status=202)
            self.polls += 1
            self.assertEqual(request.query['request_id'], self.ids[-1])
            return web.json_response({'ok': True, 'mode': 'model', 'messages': [{'type': 'text'}]})

        url = await self.serve(action)
        await backend.request_backend(self.session, url, 'test', dict(base, pure_bot_mention=True))
        result = await backend.request_backend(self.session, url, 'test', followup)
        self.assertEqual(result['messages'], [{'type': 'text'}])
        self.assertEqual((self.posts, self.polls, len(set(self.ids))), (2, 1, 2))

    async def test_pending_result_outlives_original_session_and_poll_disconnect_without_resubmission(self):
        request_id = None
        async def action(request):
            nonlocal request_id
            self.assertEqual(request.headers['Authorization'], 'Bearer test')
            if request.method == 'POST':
                self.posts += 1
                request_id = request.headers['X-Longtu-Reply-Request']
                self.assertEqual(await request.json(), self.payload)
                await asyncio.sleep(.05)  # Longer than the old client deadline.
                return web.json_response({'ok': True, 'mode': 'reply-pending', 'request_id': request_id, 'messages': []}, status=202)
            self.polls += 1
            self.assertEqual(request.query['request_id'], request_id)
            if self.polls == 1:
                request.transport.close()
                return web.Response()
            return web.json_response({'ok': True, 'mode': 'model', 'messages': [{'type': 'text', 'text': '完整结果'}]})
        result = await backend.request_backend(self.session, await self.serve(action), 'test', self.payload)
        self.assertEqual(result['messages'][0]['text'], '完整结果')
        self.assertEqual(self.posts, 1)
        self.assertEqual(self.polls, 2)

    async def test_lost_first_response_reuses_same_id(self):
        async def action(request):
            self.posts += 1
            self.ids.append(request.headers['X-Longtu-Reply-Request'])
            if self.posts == 1:
                request.transport.close()
                return web.Response()
            return web.json_response({'ok': True, 'messages': [{'type': 'text', 'text': '结果'}]})
        await backend.request_backend(self.session, await self.serve(action), 'test', self.payload)
        self.assertEqual(self.posts, 2)
        self.assertEqual(len(set(self.ids)), 1)

    async def test_missing_poll_job_or_mismatched_token_never_resubmits(self):
        for mismatch in (False, True):
            self.posts = 0
            async def action(request):
                if request.method == 'GET':
                    return web.Response(status=404)
                self.posts += 1
                return web.json_response({'ok': True, 'mode': 'reply-pending',
                    'request_id': 'wrong' if mismatch else request.headers['X-Longtu-Reply-Request'], 'messages': []}, status=202)
            url = await self.serve(action)
            with self.assertRaisesRegex(RuntimeError, '不一致|HTTP 404'):
                await backend.request_backend(self.session, url, 'test', self.payload)
            self.assertEqual(self.posts, 1)
            await self.runner.cleanup()
            self.runner = None
