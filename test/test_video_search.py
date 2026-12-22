import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/douyin-provider'))
import video_search as search

BILI = 'https://www.bilibili.com/video/BV1iJ4m157h9'


class VideoSearchTests(unittest.IsolatedAsyncioTestCase):
    def test_site_paths_and_signatures(self):
        self.assertIn('%E2%99%82', search.search_url('bilibili', '童♂年'))
        self.assertIn('%2F', search.search_url('douyin', 'a/b'))
        with self.assertRaises(search.SearchUnavailable):
            search.search_url('douyin', '..')
        rows = search.native_rows('bilibili', [
            {'title': '批量', 'url': url} for url in [
                BILI + '/?tracking=1', BILI, BILI.replace('www.', 'bad.'),
                BILI.replace('/video/', '/search/'), BILI.replace('www.', 'user@www.')]])
        self.assertEqual([r['url'] for r in rows], [BILI])
        rows = search.video_notes([{'data': {'items': [
            {'id': 'a', 'xsec_token': 'sig', 'note_card': {'type': 'normal'}},
            {'id': 'b', 'xsec_token': 'a+b', 'note_card': {'type': 'video', 'display_title': '标题'}},
        ]}}])
        self.assertEqual(len(rows), 1)
        self.assertIn('/explore/b?xsec_token=a%2Bb', rows[0]['url'])
        with self.assertRaises(search.SearchUnavailable):
            search.video_notes([{'success': False, 'data': {}}])

    def test_douyin_real_video_only(self):
        work = {'aweme_id': '1234567890', 'desc': '吃竹子', 'video': {'duration': 10000}}
        self.assertIsNone(search.douyin_rows({'status_code': 2}))
        rows = search.douyin_rows({'status_code': 0, 'data': [
            {'aweme_info': work}, {'aweme_info': {**work, 'images': [1], 'aweme_id': '1234567891'}}]})
        self.assertEqual([r['url'] for r in rows], ['https://www.douyin.com/video/1234567890'])

    async def test_unissued_sample_cannot_open_a_page(self):
        open_page = AsyncMock()
        self.assertEqual(await search.sample_video(open_page, 'bilibili', BILI), [])
        open_page.assert_not_called()

    async def test_captcha_and_wrong_queries_fail_closed_and_close_page(self):
        control = SimpleNamespace(is_visible=AsyncMock(return_value=True))
        control.first = control
        for keyword in ['a', 'b']:
            page = SimpleNamespace(route=AsyncMock(), goto=AsyncMock(), close=AsyncMock(), locator=lambda _: control,
                                   url=search.search_url('bilibili', keyword))
            ctx = SimpleNamespace(new_page=AsyncMock(return_value=page))
            with patch.object(asyncio, 'sleep', new=AsyncMock()), self.assertRaises(search.SearchUnavailable):
                await search.search_videos(ctx, 'bilibili', 'a')
            page.close.assert_awaited_once()

    async def test_page_closes_on_task_cancellation(self):
        page = SimpleNamespace(goto=AsyncMock(side_effect=asyncio.CancelledError()), close=AsyncMock(),
                               on=lambda *args: None, remove_listener=lambda *args: None, route=AsyncMock())
        with self.assertRaises(asyncio.CancelledError):
            await search.search_videos(SimpleNamespace(new_page=AsyncMock(return_value=page)), 'douyin', 'video')
        page.close.assert_awaited_once()
