import asyncio
import sys
import json
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/douyin-provider'))
import bilibili_watch as watch
from browser_audio import transcribe_recording


class WatchTests(unittest.IsolatedAsyncioTestCase):
    def test_only_bilibili_video_pages(self):
        for url in ['https://www.bilibili.com/video/BV1Epx96EEBG', 'https://b23.tv/Ab123']:
            self.assertEqual(watch.watch_url(url), url)
        for url in ['http://www.bilibili.com/video/BV1Epx96EEBG', 'https://localhost/',
                    'https://www.bilibili.com.evil.com/video/BV1Epx96EEBG',
                    'https://user@www.bilibili.com/video/BV1Epx96EEBG',
                    'https://www.bilibili.com:443/video/BV1Epx96EEBG',
                    'https://www.bilibili.com/other']:
            with self.assertRaises(ValueError):
                watch.watch_url(url)

    def test_dynamic_duration_and_rounding_do_not_stall_at_end(self):
        self.assertTrue(watch.playback_complete({'time': 136.9, 'duration': 136.97, 'ended': False}, 137))
        self.assertTrue(watch.playback_complete({'time': 224, 'duration': 224, 'ended': True}, 300))
        self.assertFalse(watch.playback_complete({'time': 90, 'duration': 137, 'ended': False}, 137))

    def test_ended_event_survives_auto_replay_but_mid_video_rewind_is_not_success(self):
        state = {'time': 26, 'duration': 133, 'ended': False,
                 'completion': {'time': 132.9, 'duration': 133}}
        self.assertEqual(watch.completed_time(state, 133, 132), 132.9)
        self.assertIsNone(watch.completed_time(state, 133, 60))
        state['completion'] = None
        self.assertIsNone(watch.completed_time(state, 133, 132))

    async def test_startup_reopens_original_once_when_first_play_never_advances(self):
        url = 'https://www.bilibili.com/video/BV1Epx96EEBG'
        page = AsyncMock(url=url)
        page.wait_for_function.side_effect = [TimeoutError(), True]
        self.assertEqual(await watch.start_playback(page, url), url)
        page.goto.assert_awaited_once_with(url, wait_until='domcontentloaded', timeout=30000)
        self.assertEqual(page.wait_for_function.await_count, 2)
        self.assertEqual(page.wait_for_function.await_args.args[0], watch.START_PLAYBACK)

    async def test_startup_retries_are_bounded_and_do_not_accept_wrong_video(self):
        url = 'https://www.bilibili.com/video/BV1Epx96EEBG'
        page = AsyncMock(url=url)
        page.wait_for_function.side_effect = TimeoutError()
        with self.assertRaisesRegex(ValueError, '仍无连续画面进度'):
            await watch.start_playback(page, url)
        self.assertEqual(page.goto.await_count, 1)
        self.assertEqual(page.wait_for_function.await_count, 2)
        with self.assertRaisesRegex(ValueError, '其他视频'):
            watch.check_video_identity(url, url + '/', 'BV1BXevzYEEQ')
        with self.assertRaisesRegex(ValueError, '其他视频'):
            await watch.start_playback(page, 'https://www.bilibili.com/video/BV1BXevzYEEQ')
        watch.check_video_identity('https://b23.tv/Ab123', url + '/', 'BV1Epx96EEBG')

    async def test_disconnect_during_startup_does_not_reload(self):
        url = 'https://www.bilibili.com/video/BV1Epx96EEBG'
        page = AsyncMock(url=url)
        page.wait_for_function.side_effect = asyncio.CancelledError()
        with self.assertRaises(asyncio.CancelledError):
            await watch.start_playback(page, url)
        page.goto.assert_not_awaited()

    async def test_screenshot_retries_render_failure_without_font_wait(self):
        page = Mock(is_closed=Mock(return_value=False), bring_to_front=AsyncMock(), evaluate=AsyncMock(return_value=None))
        session = Mock(send=AsyncMock(side_effect=[TimeoutError(), {'data': 'pixels'}]))
        box = {'x': 0, 'y': 0, 'width': 640, 'height': 360}
        self.assertEqual(await watch.screenshot_frame(page, session, box), 'pixels')
        self.assertEqual(session.send.await_count, 2)
        self.assertEqual(session.send.call_args.args[0], 'Page.captureScreenshot')
        self.assertEqual(session.send.call_args.args[1]['clip']['scale'], 1)
        session.send.side_effect = None
        session.send.return_value = {'data': 'pixels'}
        await watch.screenshot_frame(page, session, {**box, 'width': 1280})
        self.assertEqual(session.send.call_args.args[1]['clip']['scale'], .5)
        with self.assertRaisesRegex(ValueError, '播放器区域无效'):
            await watch.screenshot_frame(page, session, {**box, 'width': 0})
        session.send.side_effect = TimeoutError()
        with self.assertRaisesRegex(ValueError, '截图阶段失败'):
            await watch.screenshot_frame(page, session, box)

    async def test_playing_video_frame_does_not_force_desktop_compositor_capture(self):
        page = Mock(evaluate=AsyncMock(return_value='data:image/jpeg;base64,current-frame'))
        session = Mock(send=AsyncMock())
        frame = await watch.screenshot_frame(page, session, {'x': 0, 'y': 0, 'width': 640, 'height': 360})
        self.assertEqual(frame, 'current-frame')
        self.assertEqual(page._learning_capture_method, 'browser-video-canvas')
        session.send.assert_not_awaited()

    async def test_disconnect_cancels_operation_and_releases_slot_even_during_asr(self):
        entered, cancelled = asyncio.Event(), asyncio.Event()
        async def operation(*args):
            async with watch.WATCH_SLOTS:
                entered.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()
        async def disconnected():
            await entered.wait()
            return True
        with patch.object(watch, '_watch_page', operation):
            with self.assertRaisesRegex(ValueError, '请求已断开'):
                await watch.watch_page(None, 'url', 3, disconnected)
        self.assertTrue(cancelled.is_set())
        self.assertFalse(watch.WATCH_SLOTS.locked())

    async def test_queue_busy_is_distinct_from_watching_failure(self):
        slots = asyncio.Semaphore(0)
        with patch.object(watch, 'WATCH_SLOTS', slots), patch.object(watch, 'QUEUE_SECONDS', 0.01):
            with self.assertRaisesRegex(watch.WatchBusyError, '尚未开始观看'):
                await watch.watch_page(None, 'https://www.bilibili.com/video/BV1Epx96EEBG', 3, AsyncMock(return_value=False))
        self.assertTrue(slots.locked())

    async def test_navigation_failure_closes_page_and_releases_slot(self):
        page = AsyncMock()
        page.goto.side_effect = ValueError('navigation failed')
        context = AsyncMock()
        context.new_page.return_value = page
        slots = asyncio.Semaphore(1)
        previous, watch.WATCH_SLOTS = watch.WATCH_SLOTS, slots
        try:
            with self.assertRaisesRegex(watch.WatchStartupError, '打开网页.*navigation failed'):
                await watch.watch_page(context, 'https://www.bilibili.com/video/BV1Epx96EEBG', 3, AsyncMock(return_value=False))
            page.close.assert_awaited_once()
            self.assertFalse(slots.locked())
        finally:
            watch.WATCH_SLOTS = previous

    async def test_renderer_admission_timeout_is_busy_and_keeps_idle_audio_worker(self):
        @asynccontextmanager
        async def full(*args):
            raise TimeoutError('browser queue full')
            yield
        context = AsyncMock()
        worker = AsyncMock()
        slots = asyncio.Semaphore(1)
        with patch.object(watch, 'WATCH_SLOTS', slots), patch.object(watch.browser_pool, 'load', full), \
             patch.object(watch, 'asr_worker', worker):
            with self.assertRaisesRegex(watch.WatchBusyError, '渲染资源忙'):
                await watch.watch_page(context, 'https://www.bilibili.com/video/BV1Epx96EEBG', 3, AsyncMock(return_value=False))
        context.new_page.assert_not_awaited()
        worker.close.assert_not_awaited()
        self.assertFalse(slots.locked())

    async def test_player_timeout_is_not_whole_watch_deadline_or_busy(self):
        page = Mock(url='https://www.bilibili.com/video/BV1Epx96EEBG',
                    goto=AsyncMock(), set_viewport_size=AsyncMock(), route=AsyncMock(),
                    locator=Mock(return_value=Mock(first=Mock(wait_for=AsyncMock()))),
                    bring_to_front=AsyncMock(), wait_for_function=AsyncMock(side_effect=TimeoutError()), close=AsyncMock())
        context = Mock(new_page=AsyncMock(return_value=page))
        worker = AsyncMock()
        slots = asyncio.Semaphore(1)
        with patch.object(watch, 'WATCH_SLOTS', slots), patch.object(watch, 'asr_worker', worker):
            with self.assertRaisesRegex(watch.WatchStartupError, '启动播放.*重载后仍无连续画面进度') as failure:
                await watch.watch_page(context, page.url, 300, AsyncMock(return_value=False))
        self.assertEqual(page.wait_for_function.await_count, 2)
        self.assertEqual(page.goto.await_count, 2)
        self.assertNotIsInstance(failure.exception, watch.WatchSetupError)
        self.assertNotIn('480秒', str(failure.exception))
        worker.close.assert_not_awaited()
        page.close.assert_awaited_once()
        self.assertFalse(slots.locked())

    async def test_late_activation_failure_does_not_restart_player_or_mark_startup_failure(self):
        async def evaluate(script):
            if script == watch.STATE:
                return {'time': 0, 'duration': 3, 'paused': False}
            if 'const d = window.__INITIAL_STATE__' in script:
                return {'bvid': 'BV1Epx96EEBG'}
        page = Mock(url='https://www.bilibili.com/video/BV1Epx96EEBG', goto=AsyncMock(),
                    set_viewport_size=AsyncMock(), route=AsyncMock(), bring_to_front=AsyncMock(),
                    locator=Mock(return_value=Mock(first=Mock(wait_for=AsyncMock()))),
                    evaluate=AsyncMock(side_effect=evaluate), wait_for_function=AsyncMock(), close=AsyncMock())
        context = Mock(new_page=AsyncMock(return_value=page), new_cdp_session=AsyncMock())
        capture = AsyncMock(side_effect=['warmup', watch.WatchSetupError('激活播放页面')])
        with patch.object(watch, 'screenshot_frame', capture), \
             patch.object(watch, 'asr_worker', Mock(warmup=Mock(), close=AsyncMock())):
            with self.assertRaisesRegex(ValueError, '连续播放与截图.*激活播放页面') as failure:
                await watch._watch_page(context, page.url, 3, AsyncMock(return_value=False))
        self.assertNotIsInstance(failure.exception, watch.WatchStartupError)
        self.assertEqual(capture.await_count, 2)
        page.close.assert_awaited_once()

    async def test_stalled_new_page_is_bounded_and_releases_watch_slot(self):
        async def stalled():
            await asyncio.Event().wait()
        context = AsyncMock()
        context.new_page.side_effect = stalled
        slots = asyncio.Semaphore(1)
        with patch.object(watch, 'WATCH_SLOTS', slots), patch.object(watch, 'SETUP_COMMAND_SECONDS', 0.01):
            with self.assertRaisesRegex(watch.WatchSetupError, '新建页面'):
                await watch.watch_page(context, 'https://www.bilibili.com/video/BV1Epx96EEBG', 3, AsyncMock(return_value=False))
            self.assertFalse(slots.locked())

    async def test_no_audio_is_explicit_and_does_not_transcribe(self):
        page = AsyncMock()
        result = await transcribe_recording(page, {'ok': False})
        self.assertEqual(result['status'], 'unavailable')
        self.assertIn('本次未学习音频', result['error'])
        page.evaluate.assert_not_awaited()

    async def test_audio_failure_is_nonfatal(self):
        page = AsyncMock()
        page.evaluate.side_effect = ValueError('audio unavailable')
        result = await transcribe_recording(page, {'ok': True})
        self.assertEqual(result['status'], 'unavailable')
        self.assertIn('本次未学习音频', result['error'])

    async def test_completed_playback_keeps_finite_duration_and_bounds_remaining_asr(self):
        states = iter([
            {'time': 0, 'duration': 3, 'paused': False},
            {'time': 0, 'duration': 3, 'paused': False},
            {'time': 1.1, 'duration': 3, 'paused': False},
            {'time': 3, 'duration': float('nan'), 'paused': False, 'ended': True},
        ])
        clock = [0]
        events = []
        async def evaluate(script):
            if script == watch.STATE:
                state = next(states)
                if state.get('ended'):
                    clock[0] = 150
                    page.url = 'https://www.bilibili.com/video/BV1BXevzYEEQ'
                return state
            if 'const d = window.__INITIAL_STATE__' in script:
                return {'bvid': 'BV1Epx96EEBG', 'title': 'example'}
            if 'getBoundingClientRect' in script:
                return {'x': 0, 'y': 0, 'width': 960, 'height': 540}
            if script == watch.START_AUDIO:
                events.append('audio')
                return {'ok': True}
            if '.play().catch(' in script:
                events.append('play')
        async def screenshot(_page, _session, box=None):
            if box:
                events.append('frame')
            return 'pixels'
        locator = Mock(first=Mock(wait_for=AsyncMock()), all_inner_texts=AsyncMock(return_value=[]), count=AsyncMock(return_value=0))
        page = Mock(url='https://www.bilibili.com/video/BV1Epx96EEBG',
            goto=AsyncMock(), set_viewport_size=AsyncMock(), bring_to_front=AsyncMock(), route=AsyncMock(),
            locator=Mock(return_value=locator), evaluate=AsyncMock(side_effect=evaluate),
            wait_for_function=AsyncMock(), close=AsyncMock())
        context = Mock(new_page=AsyncMock(return_value=page), new_cdp_session=AsyncMock())
        audio = AsyncMock(return_value={'status': 'partial', 'transcript': [{'text': 'heard'}]})
        with patch.object(watch, 'asr_worker', Mock(warmup=lambda: events.append('warmup'), close=AsyncMock())), \
             patch.object(watch, 'time', SimpleNamespace(monotonic=lambda: clock[0])), \
             patch.object(watch, 'screenshot_frame', screenshot), \
             patch.object(watch, 'transcribe_recording', audio):
            result = await watch._watch_page(context, page.url, 3, AsyncMock(return_value=False))
        self.assertEqual(result['duration'], 3)
        self.assertEqual(result['seconds'], 3)
        self.assertEqual(result['sourceUrl'], 'https://www.bilibili.com/video/BV1Epx96EEBG')
        self.assertEqual(len(result['frames']), 2)
        page.wait_for_function.assert_any_await(watch.RESET_PLAYBACK, polling=250, timeout=20000)
        self.assertEqual(events, ['frame', 'warmup', 'audio', 'play', 'frame'])
        self.assertEqual(audio.call_args.kwargs['timeout'], 13)
        self.assertTrue(audio.call_args.kwargs['close_page'])
        json.dumps(result, allow_nan=False)


if __name__ == '__main__':
    unittest.main()
