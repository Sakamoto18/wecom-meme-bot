import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/douyin-provider'))
from browser_work import BrowserPool, VIDEO, LEARN, LIVE, PROACTIVE, SCHEDULED, while_connected, sample_cpu
from video_search import ManualCheck, douyin_state, search_videos, SearchUnavailable
from xhs_search import note_assets


class BrowserWorkTests(unittest.IsolatedAsyncioTestCase):
    async def test_priority_fifo_and_cancel(self):
        pool = BrowserPool(1)
        order = []
        async def load(num, priority):
            async with pool.load('test', priority):
                order.append(num)
                await asyncio.sleep(0)
        async with pool.load('active'):
            tasks = [asyncio.create_task(load(i, p)) for i, p in enumerate(
                [SCHEDULED, LEARN, PROACTIVE, LIVE, VIDEO, VIDEO, LIVE])]
            await asyncio.sleep(0)
            tasks[4].cancel()
            await asyncio.gather(tasks[4], return_exceptions=True)
            self.assertEqual(order, [])
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 1)
        self.assertEqual(order, [5, 3, 6, 2, 1, 0])
        self.assertEqual((pool.active, len(pool.queue)), (0, 0))

    async def test_hot_defers_background_but_never_front(self):
        pool = BrowserPool(1)
        pool.observe(95)
        pool.observe(91)
        self.assertFalse(pool.hot)
        pool.observe(87)
        with self.assertRaises(TimeoutError):
            async with pool.load('test', LEARN, .02):
                self.fail()
        async with pool.load('test', VIDEO):
            self.assertEqual(pool.active, 1)
        for sample in (84, 64, 60, 65, 64, 63):
            pool.observe(sample)
            self.assertTrue(pool.hot)
        async with pool.load('test', LIVE):
            self.assertEqual(pool.active, 1)
        async def background():
            async with pool.load('test', LEARN, .5):
                self.assertFalse(pool.hot)
        waiting = asyncio.create_task(background())
        await asyncio.sleep(0)
        self.assertFalse(waiting.done())
        pool.observe(50)
        await waiting
        self.assertFalse(pool.queue)

    async def test_cpu_sampler_failure_releases_background(self):
        pool = BrowserPool(1)
        for _ in range(3):
            pool.observe(85)
        async def background():
            async with pool.load('test', LEARN, .5):
                self.assertFalse(pool.hot)
        waiting = asyncio.create_task(background())
        await asyncio.sleep(0)
        self.assertTrue(pool.queue)
        with patch('browser_work.system_times', side_effect=[(100, 200), None]), \
             patch('browser_work.asyncio.sleep', new=AsyncMock()):
            await sample_cpu(pool)
        await waiting

    async def test_client_disconnect_closes_search_page_and_releases_lock(self):
        pool = BrowserPool(1)
        started = asyncio.Event()
        async def goto(*args, **kwargs):
            started.set()
            await asyncio.Event().wait()
        page = SimpleNamespace(route=AsyncMock(), on=lambda *args: None, remove_listener=lambda *args: None,
                               goto=goto, close=AsyncMock())
        async def operation():
            async with pool.load('video', VIDEO):
                return await search_videos(SimpleNamespace(new_page=AsyncMock(return_value=page)), 'douyin', 'abc')
        async def disconnected():
            await started.wait()
            return True
        req = SimpleNamespace(is_disconnected=disconnected)
        result = await asyncio.wait_for(while_connected(req, operation()), 1)
        self.assertEqual(result['code'], 'cancelled')
        page.close.assert_awaited_once()
        self.assertEqual((pool.active, len(pool.queue)), (0, 0))

    async def test_text_assets_and_ocr(self):
        for read_images in (False, True):
            page = SimpleNamespace(route=AsyncMock())
            await note_assets(page, read_images)
            handler = page.route.await_args.args[1]
            for kind in ['font', 'media', 'image', 'script', 'xhr', 'stylesheet']:
                route = SimpleNamespace(request=SimpleNamespace(resource_type=kind), abort=AsyncMock(), continue_=AsyncMock())
                await handler(route)
                blocked = kind in ['font', 'media'] or (not read_images and kind == 'image')
                self.assertEqual((route.abort.await_count, route.continue_.await_count), (int(blocked), int(not blocked)))

    async def test_challenge_singleton_releases_after_timeout_and_recovery(self):
        self.assertEqual(await douyin_state(None), 'unknown')
        for outcome in ['challenge', 'logged_in']:
            manager = ManualCheck(ttl=.08, interval=.005)
            page = SimpleNamespace(is_closed=lambda: False, unroute=AsyncMock(), close=AsyncMock(),
                                   evaluate=AsyncMock(return_value=outcome))
            self.assertTrue(await manager.offer(page))
            page.unroute.assert_awaited_once()
            self.assertFalse(await manager.offer(page))
            await asyncio.wait_for(manager.task, .5)
            page.close.assert_awaited_once()
            self.assertIsNone(manager.current())

    async def test_login_gate_does_not_leave_a_challenge_tab(self):
        manager = ManualCheck()
        page = SimpleNamespace(is_closed=lambda: False, url='https://www.douyin.com/search/a?type=video',
                               route=AsyncMock(), goto=AsyncMock(), close=AsyncMock(), on=lambda *args: None,
                               remove_listener=lambda *args: None, evaluate=AsyncMock(return_value='login_required'))
        with patch('video_search.manual_check', manager), patch('asyncio.sleep', new=AsyncMock()):
            with self.assertRaisesRegex(SearchUnavailable, 'login_required'):
                await search_videos(SimpleNamespace(new_page=AsyncMock(return_value=page)), 'douyin', 'a')
        self.assertIsNone(manager.current())
        page.close.assert_awaited_once()

    async def test_shared_startup_survives_cancelled_search(self):
        import app
        entered, ready = asyncio.Event(), asyncio.Event()
        finished = []
        async def create():
            entered.set()
            await ready.wait()
            finished.append(True)
        task = asyncio.create_task(app.search_context(create))
        await entered.wait()
        task.cancel()
        ready.set()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(finished, [True])

    async def test_disconnect_while_opening_still_closes_tab(self):
        from browser_work import search_page
        entered, ready = asyncio.Event(), asyncio.Event()
        page = SimpleNamespace(close=AsyncMock())
        async def new_page():
            entered.set()
            await ready.wait()
            return page
        task = asyncio.create_task(search_page(SimpleNamespace(new_page=new_page)))
        await entered.wait()
        task.cancel()
        ready.set()
        with self.assertRaises(asyncio.CancelledError):
            await task
        page.close.assert_awaited_once()
