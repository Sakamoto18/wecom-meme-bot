"""Exercise real local HTTP disconnects without sending any QQ messages."""
import asyncio
import importlib.util
from pathlib import Path
import unittest

import aiohttp
from aiohttp import web

spec = importlib.util.spec_from_file_location('backend_request', Path(__file__).resolve().parents[1]
                                             / 'astrbot_plugin_longtu_bridge/backend_request.py')
backend = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backend)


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

    async def test_normal_request_is_not_retried(self):
        async def action(request):
            request.transport.close()
            return web.Response()
        url = await self.serve(action)
        with self.assertRaises(aiohttp.ServerDisconnectedError):
            await backend.request_backend(self.session, url, 'test', {'message_id': 'other'})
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
