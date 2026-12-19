"""Provider lifecycle and deadline regressions without launching a real browser."""
import ast
import asyncio
import importlib.util
import logging
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock
import html
from contextlib import suppress
from urllib.parse import urlsplit
import time
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "services/douyin-provider"))
from work_metadata import PAGE_DATA_SCRIPT, work_id, page_payloads, public_page_payloads, find_work, normalize_work, is_profile_url, ProfileShareError

ROOT = Path(__file__).resolve().parents[1] / 'services/douyin-provider'
spec = importlib.util.spec_from_file_location('profile_guard', ROOT / 'profile_guard.py')
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


@unittest.skipIf(os.name == 'nt', 'POSIX Chromium singleton symlinks; Windows locking is covered in test_windows_migration')
class ProfileTests(unittest.TestCase):
    def test_stale_container_lock_removed_but_login_data_preserved(self):
        with tempfile.TemporaryDirectory() as d:
            profile = (Path(d) / 'profile').resolve()
            profile.mkdir()
            (profile / 'Cookies').write_bytes(b'login-data')
            for name in ('SingletonLock', 'SingletonCookie', 'SingletonSocket'):
                (profile / name).symlink_to('old-container-42')
            proc = Path(d) / 'proc'
            proc.mkdir()
            handle = guard.acquire_profile(profile, proc)
            try:
                self.assertEqual((profile / 'Cookies').read_bytes(), b'login-data')
                self.assertFalse((profile / 'SingletonLock').is_symlink())
                with self.assertRaises(BlockingIOError):
                    guard.acquire_profile(profile, proc)
            finally:
                handle.close()

    def test_live_browser_never_unlocked(self):
        with tempfile.TemporaryDirectory() as d:
            profile = (Path(d) / 'profile').resolve()
            profile.mkdir()
            (profile / 'SingletonLock').symlink_to('current-42')
            proc = Path(d) / 'proc'
            (proc / '42').mkdir(parents=True)
            (proc / '42' / 'cmdline').write_bytes(os.fsencode(f'chromium\0--user-data-dir={profile}\0'))
            with self.assertRaisesRegex(RuntimeError, 'already_running'):
                guard.acquire_profile(profile, proc)
            self.assertTrue((profile / 'SingletonLock').is_symlink())


def runtime():
    tree = ast.parse((ROOT / 'app.py').read_text())
    nodes = [n for n in tree.body if getattr(n, 'name', '') in (
        'is_real_video_url', 'read_public_page', 'read_page', 'resolve', 'xhs_resolve',
    ) or (isinstance(n, ast.Assign) and any(
        isinstance(t, ast.Name) and t.id in ('douyin_resolve_slots', 'xhs_resolve_slots')
        for t in n.targets))]
    for node in nodes:
        node.decorator_list = []
    from browser_work import BrowserPool, metadata_assets
    ns = dict(browser_pool=BrowserPool(2), VIDEO=0, LIVE=1, metadata_assets=metadata_assets, asyncio=asyncio, html=html, logger=logging.getLogger('test'), time=time,
              urlsplit=urlsplit, suppress=suppress, Req=object, PlaywrightTimeoutError=TimeoutError, PlaywrightError=RuntimeError,
              QUEUE_TIMEOUT=.05, RESOLVE_TIMEOUT=.02, NAVIGATION_TIMEOUT_MS=10,
              PAGE_DATA_SCRIPT=PAGE_DATA_SCRIPT, work_id=work_id, page_payloads=page_payloads,
              public_page_payloads=public_page_payloads,
              is_profile_url=is_profile_url, ProfileShareError=ProfileShareError,
              find_work=find_work, normalize_work=normalize_work, removed_marker=lambda text: '')
    exec(compile(ast.Module(body=nodes, type_ignores=[]), '<provider>', 'exec'), ns)
    ns['actual_public_page'] = ns['read_public_page']
    ns['read_public_page'] = AsyncMock(return_value=None)
    return ns


class RequestTests(unittest.IsolatedAsyncioTestCase):
    async def test_direct_profile_does_not_open_browser_or_acquire_slot(self):
        ns = runtime()
        ns['get_context'] = AsyncMock()
        result = await ns['resolve'](SimpleNamespace(url='https://www.douyin.com/user/profile-id'))
        self.assertEqual(result['code'], 'DOUYIN_PROFILE_SHARE')
        ns['get_context'].assert_not_awaited()
        self.assertEqual(ns['douyin_resolve_slots']._value, 2)

    async def test_short_link_profile_redirect_returns_reason_without_renderer(self):
        ns = runtime()
        ns['read_public_page'] = ns['actual_public_page']
        ns['RESOLVE_TIMEOUT'] = 2
        response = SimpleNamespace(ok=True, url='https://www.iesdouyin.com/share/user/profile-id',
            text=AsyncMock(return_value='captcha or profile shell'), dispose=AsyncMock())
        ctx = SimpleNamespace(request=SimpleNamespace(get=AsyncMock(return_value=response)),
                              new_page=AsyncMock())
        ns['get_context'] = AsyncMock(return_value=ctx)
        result = await ns['resolve'](SimpleNamespace(url='https://v.douyin.com/EuVB-Z2BLT0/'))
        self.assertEqual(result['code'], 'DOUYIN_PROFILE_SHARE')
        ctx.new_page.assert_not_awaited()
        response.text.assert_not_awaited()
        response.dispose.assert_awaited_once()
        self.assertEqual(ns['douyin_resolve_slots']._value, 2)

    async def test_browser_profile_redirect_never_polls_for_work(self):
        ns = runtime()
        page = SimpleNamespace(url='https://www.douyin.com/user/profile-id',
            goto=AsyncMock(return_value=None), evaluate=AsyncMock())
        with self.assertRaises(ProfileShareError):
            await ns['read_page'](page, 'https://v.douyin.com/test/', [], {})
        page.evaluate.assert_not_awaited()

    def test_douyin_vod_resource_is_a_real_video(self):
        ns = runtime()
        self.assertTrue(ns['is_real_video_url'](
            'https://v26-web.douyinvod.com/abc/def/video/tos/cn/file?mime_type=video_mp4',
        ))

    async def test_delayed_target_metadata_ignores_previous_gallery(self):
        ns = runtime()
        previous = {'awemeId': '100', 'awemeType': 68,
                    'images': [{'urlList': ['https://cdn.example/old.webp']}]}
        target = {'aweme_id': '200', 'aweme_type': 0, 'desc': 'target',
                  'video': {'play_addr': {'url_list': ['https://cdn.example/target.mp4']}}}
        page = SimpleNamespace(url='https://www.douyin.com/video/200',
            goto=AsyncMock(side_effect=TimeoutError()), wait_for_timeout=AsyncMock(),
            evaluate=AsyncMock(side_effect=[{'render': previous}, {'render': {'detail': target}}]))
        result = await ns['read_page'](page, 'https://v.douyin.com/test/', [previous], {})
        self.assertEqual(result['data']['source_id'], '200')
        self.assertEqual(result['data']['media_type'], 'video')
        self.assertEqual(result['data']['video_url'], 'https://cdn.example/target.mp4')
        page.wait_for_timeout.assert_not_awaited()

    async def test_client_redirect_retries_metadata_read(self):
        ns = runtime()
        target = {'aweme_id': '200', 'aweme_type': 0,
                  'video': {'play_addr': {'url_list': ['https://cdn.example/target.mp4']}}}
        page = SimpleNamespace(url='https://www.douyin.com/video/200',
            goto=AsyncMock(return_value=None), wait_for_timeout=AsyncMock(),
            evaluate=AsyncMock(side_effect=[RuntimeError('Execution context was destroyed'), {'render': target}]))
        result = await ns['read_page'](page, page.url, [], {})
        self.assertEqual(result['data']['media_type'], 'video')

    async def test_gallery_does_not_need_counter_or_player_hydration(self):
        ns = runtime()
        target = {'awemeId': '100', 'awemeType': 68, 'desc': 'gallery', 'images': [
            {'urlList': ['https://cdn.example/a.webp'],
             'video': {'playAddr': [{'src': 'https://cdn.example/a.mp4'}]}},
            {'urlList': ['https://cdn.example/b.webp']},
        ]}
        page = SimpleNamespace(url='https://www.douyin.com/note/100',
            goto=AsyncMock(return_value=None), wait_for_timeout=AsyncMock(),
            evaluate=AsyncMock(return_value={'render': target}))
        result = await ns['read_page'](page, page.url, [], {})
        self.assertEqual(result['data']['media_type'], 'images')
        self.assertEqual(result['data']['video_url'], '')
        self.assertEqual(len(result['data']['images']), 2)
        self.assertEqual(result['data']['animated_videos'][0]['image_index'], 0)
        page.wait_for_timeout.assert_not_awaited()

    async def test_unavailable_metadata_fails_without_dom_media_guess(self):
        ns = runtime()
        ns['time'] = SimpleNamespace(monotonic=iter([0, 9]).__next__)
        page = SimpleNamespace(url='https://www.douyin.com/video/200',
            goto=AsyncMock(return_value=None), evaluate=AsyncMock(return_value=''))
        with self.assertRaisesRegex(ValueError, 'work_metadata_unavailable'):
            await ns['read_page'](page, page.url, [], {})

    async def test_timeout_closes_page_releases_lock_and_next_request_succeeds(self):
        ns = runtime()
        page = SimpleNamespace(on=lambda *a: None, remove_listener=lambda *a: None, close=AsyncMock(), route=AsyncMock())
        ctx = SimpleNamespace(new_page=AsyncMock(return_value=page))
        ns['get_context'] = AsyncMock(return_value=ctx)
        async def hang(*args):
            await asyncio.Event().wait()
        ns['read_page'] = hang
        result = await ns['resolve'](SimpleNamespace(url='https://v.douyin.com/test/'))
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(ns['douyin_resolve_slots']._value, 2)
        page.close.assert_awaited_once()
        ns['read_page'] = AsyncMock(return_value={'status':'success','data':{'cover':''}})
        result = await ns['resolve'](SimpleNamespace(url='https://v.douyin.com/next/'))
        self.assertEqual(result['status'], 'success')

    async def test_public_mobile_metadata_needs_no_renderer(self):
        ns = runtime()
        ns['read_public_page'] = ns['actual_public_page']
        detail = {'aweme_id': '200', 'video': {
            'play_addr': {'url_list': ['https://cdn.example/target.mp4']}}}
        body = '<script>window._ROUTER_DATA = ' + json.dumps({
            'loaderData': {'video_(id)/page': {'videoInfoRes': {'item_list': [detail]}}}
        }) + ';</script>'
        response = SimpleNamespace(ok=True, url='https://www.iesdouyin.com/share/video/200/',
            text=AsyncMock(return_value=body), dispose=AsyncMock())
        ctx = SimpleNamespace(request=SimpleNamespace(get=AsyncMock(return_value=response)),
                              new_page=AsyncMock())
        ns['get_context'] = AsyncMock(return_value=ctx)
        ns['RESOLVE_TIMEOUT'] = 2
        result = await ns['resolve'](SimpleNamespace(url='https://v.douyin.com/test/'))
        self.assertEqual(result['data']['source_id'], '200')
        ctx.new_page.assert_not_awaited()
        response.dispose.assert_awaited_once()
        self.assertEqual(ns['douyin_resolve_slots']._value, 2)

    async def test_public_page_cannot_accept_another_work_or_non_json_script(self):
        ns = runtime()
        for body in ('<script>window._ROUTER_DATA = runCode();</script>',
                     '<script>window._ROUTER_DATA = {"aweme_id":"999",'
                     '"video":{"play_addr":{"url_list":["https://cdn.example/other.mp4"]}}};</script>'):
            response = SimpleNamespace(ok=True, url='https://www.iesdouyin.com/share/video/200/',
                text=AsyncMock(return_value=body), dispose=AsyncMock())
            ctx = SimpleNamespace(request=SimpleNamespace(get=AsyncMock(return_value=response)))
            self.assertIsNone(await ns['actual_public_page'](ctx, 'https://www.douyin.com/video/200'))
            response.dispose.assert_awaited_once()

    async def test_public_page_timeout_keeps_browser_fallback_available(self):
        ns = runtime()
        ctx = SimpleNamespace(request=SimpleNamespace(get=AsyncMock(side_effect=TimeoutError())))
        self.assertIsNone(await ns['actual_public_page'](ctx, 'https://v.douyin.com/test/'))
        ctx.request.get.assert_awaited_once()

    async def test_slow_detail_body_survives_poll_and_busy_renderer(self):
        for busy_renderer in (False, True):
            with self.subTest(busy_renderer=busy_renderer):
                ns = runtime()
                ns.update(RESOLVE_TIMEOUT=2, DOUYIN_METADATA_WAIT_SECONDS=1.5)
                target = {'aweme_id': '200', 'video': {
                    'play_addr': {'url_list': ['https://cdn.example/target.mp4']}}}
                listeners = {}
                async def body():
                    await asyncio.sleep(.4)  # Longer than the old 250ms poll.
                    return {'aweme_detail': target}
                response = SimpleNamespace(status=200,
                    url='https://www.douyin.com/aweme/v1/web/aweme/detail/',
                    json=AsyncMock(side_effect=body))
                async def goto(*args, **kwargs):
                    listeners['response'](response)
                    await asyncio.sleep(0)
                    return SimpleNamespace(url='https://www.douyin.com/video/200')
                async def evaluate(*args):
                    if busy_renderer:
                        await asyncio.Event().wait()
                    return {}
                page = SimpleNamespace(url='https://www.douyin.com/video/200',
                    goto=goto, evaluate=evaluate, close=AsyncMock(), route=AsyncMock(),
                    on=lambda event, callback: listeners.update({event: callback}),
                    remove_listener=lambda *args: None)
                ns['get_context'] = AsyncMock(return_value=SimpleNamespace(
                    new_page=AsyncMock(return_value=page)))
                result = await ns['resolve'](SimpleNamespace(url='https://v.douyin.com/test/'))
                self.assertEqual(result['status'], 'success', result)
                self.assertEqual(result['data']['source_id'], '200')
                self.assertEqual(ns['douyin_resolve_slots']._value, 2)
                page.close.assert_awaited_once()

    async def test_queue_timeout_does_not_release_another_request_lock(self):
        ns = runtime()
        await ns['douyin_resolve_slots'].acquire()
        await ns['douyin_resolve_slots'].acquire()
        result = await ns['resolve'](SimpleNamespace(url='https://v.douyin.com/test/'))
        self.assertIn('stage=queue', result['msg'])
        self.assertTrue(ns['douyin_resolve_slots'].locked())
        ns['douyin_resolve_slots'].release()
        ns['douyin_resolve_slots'].release()

    async def test_exception_closes_page(self):
        ns = runtime()
        page = SimpleNamespace(on=lambda *a: None, remove_listener=lambda *a: None, close=AsyncMock(), route=AsyncMock())
        ns['get_context'] = AsyncMock(return_value=SimpleNamespace(new_page=AsyncMock(return_value=page)))
        ns['read_page'] = AsyncMock(side_effect=RuntimeError('failed'))
        result = await ns['resolve'](SimpleNamespace(url='https://v.douyin.com/test/'))
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(ns['douyin_resolve_slots']._value, 2)
        page.close.assert_awaited_once()

    async def test_three_shares_use_two_pages_with_isolated_results_and_bounded_queue(self):
        for provider in ('douyin', 'xhs'):
            with self.subTest(provider=provider):
                ns = runtime()
                ns.update(QUEUE_TIMEOUT=1, RESOLVE_TIMEOUT=1)
                entered = asyncio.Queue()
                gates = {str(i): asyncio.Event() for i in range(3)}
                pages, calls = [], []
                async def new_page():
                    page = SimpleNamespace(on=lambda *a: None, remove_listener=lambda *a: None, close=AsyncMock(), route=AsyncMock())
                    pages.append(page)
                    return page
                async def work(url):
                    key = url.rsplit('/', 1)[-1]
                    calls.append(key)
                    await entered.put(key)
                    await gates[key].wait()
                    return {'source_id': key, 'cover': ''}
                async def read(page, url, payloads, state):
                    payloads.append(url)
                    data = await work(url)
                    self.assertEqual(payloads, [url])
                    return {'status': 'success', 'data': data}
                ns['get_context'] = AsyncMock(return_value=SimpleNamespace(new_page=new_page))
                ns['read_page'] = read
                ns['resolve_xhs_request'] = work
                resolve = ns['resolve' if provider == 'douyin' else 'xhs_resolve']
                tasks = [asyncio.create_task(resolve(SimpleNamespace(url=f'https://example.com/{i}'))) for i in range(3)]
                try:
                    self.assertEqual(await asyncio.wait_for(entered.get(), .5), '0')
                    self.assertEqual(await asyncio.wait_for(entered.get(), .5), '1')
                    self.assertEqual(calls, ['0', '1'])
                    gates['0'].set()
                    self.assertEqual(await asyncio.wait_for(entered.get(), .5), '2')
                    self.assertFalse(tasks[1].done())
                    gates['1'].set()
                    gates['2'].set()
                    results = await asyncio.wait_for(asyncio.gather(*tasks), .5)
                    self.assertEqual([r['data']['source_id'] for r in results], ['0', '1', '2'])
                    self.assertEqual(ns[f'{provider}_resolve_slots']._value, 2)
                    for page in pages:
                        page.close.assert_awaited_once()
                finally:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)

    async def test_xhs_timeout_cancellation_and_failure_release_only_owned_slot(self):
        ns = runtime()
        slots = ns['xhs_resolve_slots']
        async def hang(url):
            await asyncio.Event().wait()
        ns['resolve_xhs_request'] = hang
        result = await ns['xhs_resolve'](SimpleNamespace(url='https://xhslink.com/test'))
        self.assertIn('stage=resolve', result['msg'])
        self.assertEqual(slots._value, 2)
        await slots.acquire()
        await slots.acquire()
        result = await ns['xhs_resolve'](SimpleNamespace(url='https://xhslink.com/test'))
        self.assertIn('stage=queue', result['msg'])
        self.assertEqual(slots._value, 0)
        waiting = asyncio.create_task(ns['xhs_resolve'](SimpleNamespace(url='https://xhslink.com/test')))
        await asyncio.sleep(0)
        waiting.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await waiting
        self.assertEqual(slots._value, 0)
        slots.release()
        slots.release()
        started = asyncio.Event()
        async def cancellable(url):
            started.set()
            await asyncio.Event().wait()
        ns['resolve_xhs_request'] = cancellable
        active = asyncio.create_task(ns['xhs_resolve'](SimpleNamespace(url='https://xhslink.com/test')))
        await started.wait()
        active.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await active
        self.assertEqual(slots._value, 2)
        ns['resolve_xhs_request'] = AsyncMock(side_effect=ValueError('bad page'))
        self.assertEqual((await ns['xhs_resolve'](SimpleNamespace(url='bad')))['status'], 'failed')
        self.assertEqual(slots._value, 2)
        ns['resolve_xhs_request'] = AsyncMock(return_value={'media_type': 'video'})
        self.assertEqual((await ns['xhs_resolve'](SimpleNamespace(url='good')))['status'], 'success')
