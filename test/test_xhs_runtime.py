"""Exercise session HTML and browser fallback without contacting XHS."""
import ast
import asyncio
import json
import logging
import sys
import time
import unittest
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit
from unittest.mock import AsyncMock

ROOT = Path(__file__).resolve().parents[1] / 'services/douyin-provider'
sys.path.insert(0, str(ROOT))
from xhs_content import clean_author_name, is_note_url, normalize_note, parse_public_note


def runtime():
    names = {'read_xhs_page', 'resolve_xhs_request', 'is_xhs_host',
             '_looks_like_xhs_note', '_find_xhs_note', 'merge_xhs_author'}
    tree = ast.parse((ROOT / 'app.py').read_text(encoding='utf8'))
    from browser_work import BrowserPool, metadata_assets
    ns = dict(browser_pool=BrowserPool(2), VIDEO=0, LIVE=1, metadata_assets=metadata_assets, asyncio=asyncio, json=json, time=time, urlsplit=urlsplit, suppress=suppress,
              logger=logging.getLogger('test'), PlaywrightError=RuntimeError,
              PlaywrightTimeoutError=TimeoutError, XHS_NAVIGATION_TIMEOUT_MS=100,
              XHS_DATA_WAIT_MS=500, clean_author_name=clean_author_name,
              is_note_url=is_note_url, normalize_note=normalize_note, parse_public_note=parse_public_note)
    exec(compile(ast.Module(body=[n for n in tree.body if getattr(n, 'name', '') in names], type_ignores=[]), '<xhs>', 'exec'), ns)
    return ns


NOTE = {'noteId': 'test', 'type': 'video', 'user': {'nickname': '作者'},
        'video': {'media': {'stream': {'h264': [{'masterUrl': 'https://cdn.example/a.mp4', 'height': 720}]}}}}
URL = 'https://www.xiaohongshu.com/explore/test?xsec_token=a%2Bb%3D&xsec_source=app_share'


class XhsRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_session_html_preserves_signed_url_and_skips_renderer(self):
        ns = runtime()
        body = '<script>window.__INITIAL_STATE__=' + json.dumps({'note': {'noteDetailMap': {'test': {'note': NOTE}}}}) + '</script>'
        response = SimpleNamespace(ok=True, url=URL, text=AsyncMock(return_value=body), dispose=AsyncMock())
        ctx = SimpleNamespace(request=SimpleNamespace(get=AsyncMock(return_value=response)), new_page=AsyncMock())
        ns['get_xhs_context'] = AsyncMock(return_value=ctx)
        result = await ns['resolve_xhs_request'](URL)
        self.assertEqual(result['media_type'], 'video')
        self.assertEqual(result['author'], '作者')
        self.assertEqual(ctx.request.get.call_args.args[0], URL)
        ctx.new_page.assert_not_awaited()
        response.dispose.assert_awaited_once()

    async def test_timeout_and_wrong_note_redirect_leave_fallback_available(self):
        ns = runtime()
        request = SimpleNamespace(get=AsyncMock(side_effect=TimeoutError()))
        self.assertIsNone(await ns['read_xhs_page'](SimpleNamespace(request=request), URL))
        response = SimpleNamespace(ok=True, url='https://www.xiaohongshu.com/explore/other', text=AsyncMock(), dispose=AsyncMock())
        request.get = AsyncMock(return_value=response)
        self.assertIsNone(await ns['read_xhs_page'](SimpleNamespace(request=request), URL))
        response.text.assert_not_awaited()
        response.dispose.assert_awaited_once()
        self.assertIsNone(ns['_find_xhs_note'](NOTE, target_id='other'))

    async def test_pending_response_body_does_not_block_ready_note(self):
        ns = runtime()
        ns['read_xhs_page'] = AsyncMock(return_value=None)
        ns['rendered_xhs_author'] = AsyncMock(return_value={})
        listeners = {}
        stopped = asyncio.Event()
        async def slow_body():
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()
        response = SimpleNamespace(url='https://edith.xiaohongshu.com/api/sns/feed', status=200,
                                   headers={'content-type': 'application/json'}, json=slow_body)
        async def goto(*args, **kwargs):
            listeners['response'](response)
            await asyncio.sleep(0)
        page = SimpleNamespace(url=URL, route=AsyncMock(), goto=goto, wait_for_timeout=AsyncMock(),
            evaluate=AsyncMock(return_value={'note': NOTE}), close=AsyncMock(),
            on=lambda event, fn: listeners.update({event: fn}), remove_listener=lambda *a: None)
        ns['get_xhs_context'] = AsyncMock(return_value=SimpleNamespace(new_page=AsyncMock(return_value=page)))
        result = await asyncio.wait_for(ns['resolve_xhs_request'](URL), .5)
        self.assertEqual(result['media_type'], 'video')
        self.assertTrue(stopped.is_set())
        page.close.assert_awaited_once()


if __name__ == '__main__':
    unittest.main()
