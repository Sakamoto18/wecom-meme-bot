import asyncio
import json
import os
import sys
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/douyin-provider'))
import xhs_search as xhs

URL = 'https://www.xiaohongshu.com/explore/note123?xsec_token=a%2Bb%3D&xsec_source=pc_search'
NOTE = {'noteId': 'note123', 'type': 'normal', 'title': '语境', 'desc': '只有正文也能作为材料，不需要图片或视频流。',
        'user': {'nickname': '笔记作者'}}


def page(url=URL, *, state=None, login=False, anchors=None):
    listeners = {}
    control = SimpleNamespace(is_visible=AsyncMock(return_value=login), fill=AsyncMock(), press=AsyncMock(),
                              click=AsyncMock(), evaluate_all=AsyncMock(return_value=anchors or []))
    control.first = control
    result = SimpleNamespace(url=url, route=AsyncMock(), goto=AsyncMock(), close=AsyncMock(),
                             go_back=AsyncMock(),
                             wait_for_timeout=AsyncMock(), evaluate=AsyncMock(return_value=state),
                             locator=lambda _: control,
                             on=lambda event, fn: listeners.update({event: fn}),
                             remove_listener=lambda event, fn: listeners.pop(event, None))
    result.listeners, result.control = listeners, control
    return result


class ParsingTests(unittest.TestCase):
    def test_signed_urls_and_host_checks(self):
        self.assertEqual(xhs.note_link(URL), URL)
        self.assertEqual(xhs.note_link(URL.replace('/explore/', '/search_result/')), URL)
        for bad in ['https://www.xiaohongshu.com.evil.test/explore/note123',
                    'https://a:secret@www.xiaohongshu.com/explore/note123',
                    'http://127.0.0.1/explore/note123', 'https://www.xiaohongshu.com/user/profile/a']:
            self.assertEqual(xhs.note_id(bad), '')

    def test_search_cards_keep_author_and_site_issued_signature(self):
        payload = {'data': {'items': [{'id': 'note123', 'xsec_token': 'a+b=', 'note_card': {
            'display_title': '实际卡片标题', 'user': {'nickname': '公开作者'}}},
            {'id': 'suggestion', 'model_type': 'hot_query', 'title': '不是笔记'},
            {'id': 'other', 'xsec_token': 'x', 'note_card': {'title': '另一笔记'}}]}}
        rows = xhs.search_cards([payload], [{'url': URL.replace('note123', 'staleRecommendation'), 'title': '旧首页推荐'},
                                          {'url': URL, 'title': ''}, {'url': URL, 'title': '重复'}], 3)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]['url'], URL)
        self.assertEqual(rows[0]['author'], '公开作者')
        self.assertEqual(rows[0]['title'], '实际卡片标题')
        self.assertEqual(rows[0]['readStatus']['body'], 'unread')
        self.assertEqual(rows[0]['body'], '')

    def test_exact_note_identity_and_text_only_notes(self):
        self.assertEqual(xhs.find_note({'note': {'noteDetailMap': {'note123': {'note': NOTE}}}}, 'note123'), NOTE)
        self.assertIsNone(xhs.find_note({'note': NOTE}, 'other'))
        self.assertIsNone(xhs.find_note({'noteDetailMap': {'other': {'note': NOTE}}}, 'other'))
        self.assertEqual(xhs.find_note({'data': {'items': [{'id': 'note123', 'note_card': NOTE}]}}, 'note123'), NOTE)

    def test_comments_are_bounded_and_separate_from_body(self):
        payload = {'data': {'comments': [{'id': str(i), 'content': f'评论 {i}'} for i in range(20)]}}
        self.assertEqual(len(xhs.comment_samples([payload, payload])), 5)
        self.assertEqual(xhs.comment_samples([{'data': {'items': [NOTE]}}]), [])

    def test_ocr_does_not_treat_low_confidence_glyphs_as_evidence(self):
        tsv = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n'
        tsv += '5\t1\t1\t1\t1\t1\t0\t0\t10\t10\t90\t梗义\n'
        tsv += '5\t1\t1\t1\t1\t2\t0\t0\t10\t10\t10\t误识别\n'
        self.assertEqual(xhs.ocr_lines(tsv), '梗义')


class RuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        # macOS ships Python 3.9 here; production uses 3.12. Supply only the
        # missing standard timeout primitive for these mocked unit tests.
        if not hasattr(asyncio, 'timeout'):
            @asynccontextmanager
            async def timeout(seconds):
                task, expired = asyncio.current_task(), False
                def cancel():
                    nonlocal expired
                    expired = True
                    task.cancel()
                timer = asyncio.get_running_loop().call_later(seconds, cancel)
                try:
                    yield
                except asyncio.CancelledError:
                    if expired:
                        raise TimeoutError()
                    raise
                finally:
                    timer.cancel()
            self.timeout_patch = patch.object(asyncio, 'timeout', timeout, create=True)
            self.timeout_patch.start()
            self.addCleanup(self.timeout_patch.stop)

    async def test_text_only_note_is_read_and_browser_closed(self):
        p = page(state={'note': NOTE})
        ctx = SimpleNamespace(new_page=AsyncMock(return_value=p))
        row = xhs.search_cards([], [{'url': URL, 'title': '搜索标题'}], 3)[0]
        result = await xhs.read_note(ctx, row, include_comments=True)
        self.assertEqual(result['body'], NOTE['desc'])
        self.assertEqual(result['author'], '笔记作者')
        self.assertEqual(result['readStatus']['body'], 'read')
        self.assertEqual(result['readStatus']['comments'], 'unread')
        self.assertEqual(result['readStatus']['images'], 'unread')
        p.close.assert_awaited_once()
        self.assertEqual(p.listeners, {})
        self.assertEqual(p.goto.call_args.args[0], URL)

    async def test_redirect_cannot_read_a_different_note(self):
        p = page(url=URL.replace('note123', 'other'), state={'note': NOTE})
        ctx = SimpleNamespace(new_page=AsyncMock(return_value=p))
        row = xhs.search_cards([], [{'url': URL}], 3)[0]
        await xhs.read_note(ctx, row)
        self.assertEqual(row['body'], '')
        self.assertEqual(row['readStatus']['body'], 'unread')
        p.evaluate.assert_not_awaited()
        p.close.assert_awaited_once()

    async def test_search_uses_normal_page_and_preserves_requested_query(self):
        p = page(url='https://www.xiaohongshu.com/search_result/?keyword=%E6%A2%97', anchors=[{'url': URL, 'title': '旧首页推荐'}])
        async def navigate_with_slow_subresources(*args, **kwargs):
            if kwargs.get('wait_until') != 'commit':
                raise TimeoutError('Nonessential subresources never finish loading')
        async def deliver_search(*args, **kwargs):
            await navigate_with_slow_subresources(*args, **kwargs)
            p.listeners['response'](SimpleNamespace(
                url='https://edith.xiaohongshu.com/api/sns/web/v1/search/notes', status=200,
                headers={'content-type': 'application/json'},
                request=SimpleNamespace(post_data_json={'keyword': '梗'}),
                body=AsyncMock(return_value=json.dumps({'data': {'items': [
                    {'id': 'note123', 'xsec_token': 'fixture', 'note_card': {'title': '实际搜索结果'}}]}}).encode())))
            await asyncio.sleep(0)
        p.goto.side_effect = deliver_search
        async def open_note(*args, **kwargs):
            p.url = URL
            p.evaluate.return_value = {'note': NOTE}
        p.control.click.side_effect = open_note
        ctx = SimpleNamespace(new_page=AsyncMock(return_value=p))
        result = await xhs.search_notes(ctx, '梗')
        self.assertEqual(p.goto.call_args.args[0], 'https://www.xiaohongshu.com/search_result?keyword=%E6%A2%97&source=web_explore_feed')
        p.control.fill.assert_not_awaited()
        p.control.press.assert_not_awaited()
        self.assertEqual(result['status'], 'success')
        self.assertEqual(result['results'][0]['body'], NOTE['desc'])
        self.assertFalse(result['partial'])
        p.close.assert_awaited_once()
        ctx.new_page.assert_awaited_once()

    async def test_login_gate_stops_without_a_detail_read(self):
        p = page(login=True)
        ctx = SimpleNamespace(new_page=AsyncMock(return_value=p))
        with self.assertRaises(xhs.SearchUnavailable) as error:
            await xhs.search_notes(ctx, '梗')
        self.assertEqual(error.exception.code, 'login_required')
        p.control.fill.assert_not_awaited()
        p.close.assert_awaited_once()
        self.assertEqual(ctx.new_page.await_count, 1)

    async def test_committed_note_is_read_after_click_navigation_timeout(self):
        p = page(url='https://www.xiaohongshu.com/search_result?keyword=x', state={'note': NOTE})
        async def navigate_then_timeout(**kwargs):
            p.url = URL
            raise TimeoutError('Note navigation already committed')
        p.control.click.side_effect = navigate_then_timeout
        row = xhs.search_cards([], [{'url': URL}], 1)[0]
        await xhs.read_note(None, row, page=p)
        self.assertEqual(row['body'], NOTE['desc'])
        self.assertEqual(row['readStatus']['body'], 'read')
        p.control.click.assert_awaited_once()
        p.close.assert_not_awaited()
        self.assertEqual(p.listeners, {})

    async def test_session_html_keeps_body_when_optional_rendering_fails(self):
        html = '<script>window.__INITIAL_STATE__=' + json.dumps({'note': {'noteDetailMap': {'note123': {'note': NOTE}}}}) + '</script>'
        response = SimpleNamespace(ok=True, url=URL, body=AsyncMock(return_value=html.encode()), dispose=AsyncMock())
        ctx = SimpleNamespace(request=SimpleNamespace(get=AsyncMock(return_value=response)))
        p = page(url='https://www.xiaohongshu.com/search_result?keyword=x')
        p.control.click.side_effect = TimeoutError('Rendering slow')
        row = xhs.search_cards([], [{'url': URL}], 1)[0]
        with self.assertRaises(TimeoutError):
            await xhs.read_note(ctx, row, page=p, read_images=True)
        self.assertEqual(row['body'], NOTE['desc'])
        self.assertEqual(row['readStatus']['body'], 'read')
        self.assertEqual(row['readStatus']['images'], 'unread')
        self.assertEqual(ctx.request.get.call_args.args[0], URL)
        response.dispose.assert_awaited_once()

    async def test_session_html_redirect_and_cancellation_dispose_response(self):
        row = xhs.search_cards([], [{'url': URL}], 1)[0]
        response = SimpleNamespace(ok=True, url=URL.replace('note123', 'other'), body=AsyncMock(), dispose=AsyncMock())
        ctx = SimpleNamespace(request=SimpleNamespace(get=AsyncMock(return_value=response)))
        self.assertIsNone(await xhs.read_note_html(ctx, row))
        response.body.assert_not_awaited()
        response.dispose.assert_awaited_once()
        started = asyncio.Event()
        async def slow_body():
            started.set()
            await asyncio.Event().wait()
        response.url, response.body = URL, slow_body
        response.dispose.reset_mock()
        task = asyncio.create_task(xhs.read_note_html(ctx, row))
        await started.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        response.dispose.assert_awaited_once()

    async def test_cancellation_closes_page_and_captured_response_tasks(self):
        started = asyncio.Event()
        stopped = asyncio.Event()
        async def slow():
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()
        p = page(state={'note': NOTE})
        response = SimpleNamespace(url='https://edith.xiaohongshu.com/api/sns/web/v1/feed', status=200,
                                   headers={'content-type': 'application/json'}, body=slow)
        async def goto(*args, **kwargs):
            p.listeners['response'](response)
            await started.wait()
            await asyncio.Event().wait()
        p.goto = goto
        row = xhs.search_cards([], [{'url': URL}], 1)[0]
        task = asyncio.create_task(xhs.read_note(SimpleNamespace(new_page=AsyncMock(return_value=p)), row))
        await asyncio.wait_for(started.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(stopped.is_set())
        self.assertEqual(p.listeners, {})
        p.close.assert_awaited_once()

    async def test_comments_are_bound_to_the_requested_note_id(self):
        p = page()
        capture = xhs.PageCapture(p, identity='note123', comments=True)
        capture.start()
        make = lambda identity: SimpleNamespace(
            url=f'https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?note_id={identity}', status=200,
            headers={'content-type': 'application/json'}, body=AsyncMock(return_value=json.dumps(
                {'data': {'comments': [{'id': '1', 'content': '已加载的评论'}]}}).encode()))
        wrong, right = make('other'), make('note123')
        capture.capture(wrong)
        capture.capture(right)
        await asyncio.gather(*capture.tasks)
        wrong.body.assert_not_awaited()
        self.assertEqual(xhs.comment_samples(capture.comment_payloads)[0]['text'], '已加载的评论')
        await capture.close()

    async def test_search_response_survives_slow_transfer_and_rejects_other_queries(self):
        p = page()
        capture = xhs.PageCapture(p, query='梗')
        capture.start()
        async def slow_body():
            await asyncio.sleep(2.1)
            return json.dumps({'data': {'items': [{'id': 'note123', 'note_card': NOTE}]}}).encode()
        def response(query):
            return SimpleNamespace(url='https://edith.xiaohongshu.com/api/sns/web/v2/search/notes',
                status=200, headers={'content-type': 'application/json'},
                request=SimpleNamespace(post_data_json={'keyword': query}), body=AsyncMock(side_effect=slow_body))
        wrong, right = response('另一条查询'), response('梗')
        capture.capture(wrong)
        capture.capture(right)
        await asyncio.gather(*capture.tasks)
        wrong.body.assert_not_awaited()
        self.assertEqual(len(capture.payloads), 1)
        self.assertEqual(capture.payloads[0]['data']['items'][0]['id'], 'note123')
        await capture.close()

    async def test_ocr_cancellation_kills_process_and_releases_tempfile(self):
        started, killed = asyncio.Event(), asyncio.Event()
        process = SimpleNamespace(returncode=None)
        async def wait():
            started.set()
            await killed.wait()
        def kill():
            process.returncode = -9
            killed.set()
        process.wait, process.kill = wait, kill
        with patch.dict(os.environ, {'XHS_SEARCH_OCR_COMMAND': 'fixture-ocr'}), \
                patch.object(asyncio, 'create_subprocess_exec', AsyncMock(return_value=process)):
            task = asyncio.create_task(xhs.image_ocr(b'fixture png'))
            await asyncio.wait_for(started.wait(), 1)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertTrue(killed.is_set())


if __name__ == '__main__':
    unittest.main()
