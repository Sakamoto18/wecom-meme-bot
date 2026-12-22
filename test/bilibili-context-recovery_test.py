import sys
import json
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/douyin-provider'))
import app

class RecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_admission_and_player_failures_are_distinct_and_do_not_reset_context(self):
        for error, status, code in [(app.WatchBusyError('busy'), 503, 'WATCH_BUSY'),
                                    (app.WatchStartupError('startup'), 502, 'WATCH_STARTUP_FAILED')]:
            watch = AsyncMock(side_effect=error)
            with patch.object(app, 'get_bilibili_context', AsyncMock()), patch.object(app, 'watch_page', watch), \
                 patch.object(app, 'reset_bilibili_context', AsyncMock()) as reset:
                response = await app.bilibili_watch(app.BilibiliWatchRequest(
                    url='https://www.bilibili.com/video/BV1aa411c7xx', seconds=3), AsyncMock())
                self.assertEqual(response.status_code, status)
                self.assertEqual(json.loads(response.body)['code'], code)
                reset.assert_not_awaited()
                watch.assert_awaited_once()

    async def test_stale_context_is_replaced_without_closing_a_newer_context(self):
        failed, other = object(), object()
        browser = AsyncMock()
        with patch.object(app, 'bilibili_context', failed), patch.object(app, 'bilibili_browser', browser):
            await app.reset_bilibili_context(other)
            self.assertIs(app.bilibili_context, failed)
            browser.close.assert_not_awaited()
            await app.reset_bilibili_context(failed)
            self.assertIsNone(app.bilibili_context)
            self.assertIsNone(app.bilibili_browser)
            browser.close.assert_awaited_once()

    async def test_stalled_setup_retries_once_with_new_context(self):
        old, new = object(), object()
        result = {'seconds': 3, 'mode': 'browser-screenshots'}
        watch = AsyncMock(side_effect=[app.WatchSetupError('新建页面无响应'), result])
        reset = AsyncMock()
        with patch.object(app, 'get_bilibili_context', AsyncMock(side_effect=[old, new])), \
             patch.object(app, 'watch_page', watch), patch.object(app, 'reset_bilibili_context', reset), \
             patch.object(app, 'save_bilibili_state', AsyncMock()):
            answer = await app.bilibili_watch(app.BilibiliWatchRequest(url='https://www.bilibili.com/video/BV1aa411c7xx', seconds=3), AsyncMock())
            self.assertEqual(answer, result)
            self.assertEqual(watch.await_count, 2)
            self.assertIs(watch.await_args_list[1].args[0], new)
            reset.assert_awaited_once_with(old)

if __name__ == '__main__': unittest.main()
