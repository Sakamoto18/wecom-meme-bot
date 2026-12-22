"""Offline integration checks using the installed system browser and SVG emoji."""
import io
import os
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from PIL import Image, ImageChops
from astrbot_plugin_longtu_bridge import card_text as text


class TypesetterTests(unittest.TestCase):
    def test_cached_layout_is_bounded_and_returns_independent_lines(self):
        text._layout.cache_clear()
        font = text.SystemFont(21)
        with patch.object(text, '_request', return_value=['first', 'second']) as request:
            text.wrap_text('one', font, 200).pop()
            self.assertEqual(text.wrap_text('one', font, 200), ['first', 'second'])
            self.assertEqual(request.call_count, 1)
            text.wrap_text('one', font, 201)
            text.wrap_text('x' * 1025, font, 200)
            text.wrap_text('x' * 1025, font, 200)
            self.assertEqual(request.call_count, 4)
        text._layout.cache_clear()

    def test_intermediate_png_keeps_pixels_and_checks_budget_before_encoding(self):
        import base64
        image = Image.new('RGBA', (20, 15), (11, 22, 33, 123))
        image.info['_card_text'] = [{'text': 'x'}]
        with patch.object(text, '_request', return_value=b'rendered') as request:
            self.assertEqual(text.encode_card(image), b'rendered')
            encoded = request.call_args.args[1]['background'].split(',', 1)[1]
            decoded = Image.open(io.BytesIO(base64.b64decode(encoded)))
            self.assertEqual(decoded.tobytes(), image.tobytes())
        from unittest.mock import Mock
        huge = Mock(width=10000, height=10000, info=image.info)
        with self.assertRaises(ValueError):
            text.encode_card(huge)
        huge.save.assert_not_called()

    @classmethod
    def tearDownClass(cls):
        text.close_renderer()

    def test_graphemes_keep_styled_letters_combining_marks_and_emoji_together(self):
        value = '𝓜𝓲𝓪 e\u0301 🇨🇳 👩🏽‍💻 🫶🏽'
        self.assertEqual(text.renderable_text(value), value)
        parts = text.text_clusters(value)
        self.assertEqual(''.join(parts), value)
        for cluster in ['e\u0301', '🇨🇳', '👩🏽‍💻', '🫶🏽']:
            self.assertIn(cluster, parts)
        font = text.SystemFont(24)
        for line in text.wrap_text(value * 3, font, 180):
            self.assertLessEqual(font.getlength(line), 180)
        self.assertLessEqual(font.getlength(text.fit_text(value, font, 180)), 180)

    def test_concurrent_cards_share_worker_and_do_not_mix_text(self):
        def render(value):
            canvas = Image.new('RGB', (420, 80), 'white')
            text.TextDraw(canvas).text((12, 10), value, text.SystemFont(24), '#112233')
            return text.encode_card(canvas)
        values = ['𝓜𝓲𝓪 ᐕ 𠮷', '🇨🇳 🫶🏽 👩🏽‍💻', '<img src="https://invalid/">']
        expected = [render(v) for v in values]
        worker = text._worker
        with ThreadPoolExecutor(max_workers=3) as pool:
            self.assertEqual(list(pool.map(render, values)), expected)
        self.assertIs(text._worker, worker)
        self.assertEqual(len(set(expected)), 3)
        for png in expected:
            card = Image.open(io.BytesIO(png)).convert('RGB')
            self.assertIsNotNone(ImageChops.difference(card, Image.new('RGB', card.size, 'white')).getbbox())

    def test_browser_failure_and_explicit_shutdown_can_recover(self):
        with self.assertRaises(Exception):
            text._request('invalid-operation', {})
        self.assertGreater(text.SystemFont(26).getlength('恢复 🇨🇳'), 0)
        worker = text._worker
        text.close_renderer()
        self.assertFalse(worker.thread.is_alive())
        self.assertGreater(text.SystemFont(26).getlength('恢复 🇨🇳'), 0)
        self.assertIsNot(text._worker, worker)

    def test_missing_assets_fail_explicitly_and_can_be_repaired(self):
        text.close_renderer()
        with tempfile.TemporaryDirectory() as directory:
            with patch.dict(os.environ, LONGTU_CARD_EMOJI_DIRECTORY=directory):
                with self.assertRaisesRegex(RuntimeError, 'prepare-card-renderer'):
                    text.SystemFont(21).getlength('缺少资源')
        self.assertGreater(text.SystemFont(21).getlength('资源恢复'), 0)

    def test_startup_failure_reaches_caller(self):
        from playwright import sync_api
        text.close_renderer()
        with patch.object(sync_api, 'sync_playwright', side_effect=RuntimeError('startup failed')):
            with self.assertRaisesRegex(RuntimeError, 'startup failed'):
                text.SystemFont(21).getlength('startup')
        self.assertGreater(text.SystemFont(21).getlength('startup'), 0)

    def test_slow_startup_timeout_keeps_one_worker_and_next_request_recovers(self):
        """A driver finishing after the caller's deadline must not be orphaned."""
        from playwright import sync_api
        text.close_renderer()
        release = threading.Event()

        class DelayedDriver:
            def __enter__(self):
                if not release.wait(2):
                    raise RuntimeError('test did not release startup')
                return self

            def __exit__(self, *args):
                pass

        def serve(worker, driver):
            while True:
                job = worker.jobs.get()
                if job is None:
                    return
                future, op, args = job
                if future.set_running_or_notify_cancel():
                    future.set_result(list(args))

        with patch.object(sync_api, 'sync_playwright', return_value=DelayedDriver()) as factory, \
                patch.object(text._BrowserWorker, '_serve', serve):
            try:
                with patch.object(text, 'RENDER_REQUEST_TIMEOUT_SECONDS', .02):
                    with self.assertRaisesRegex(TimeoutError, 'stage=startup op=clusters'):
                        text.text_clusters('first')
                worker = text._worker
                self.assertIsNotNone(worker)
                self.assertTrue(worker.thread.is_alive())
                self.assertTrue(worker.jobs.empty(), 'Timed-out startup must not enqueue stale work')
                release.set()
                self.assertEqual(text.text_clusters('next'), list('next'))
                self.assertIs(text._worker, worker)
                factory.assert_called_once()
            finally:
                release.set()
                text.close_renderer()
            self.assertFalse(worker.thread.is_alive())

    def test_first_card_can_wait_past_old_startup_limit(self):
        from playwright import sync_api
        text.close_renderer()
        original = text.Future.result

        class SlowDriver:
            def __enter__(self):
                time.sleep(.2)
                return self

            def __exit__(self, *args):
                pass

        def serve(worker, driver):
            while True:
                job = worker.jobs.get()
                if job is None:
                    return
                future, op, args = job
                if future.set_running_or_notify_cancel():
                    future.set_result(list(args))

        # Reproduce a 20-second cold driver with the old 15-second limit,
        # without slowing the regression suite by tens of seconds.
        def scaled_result(future, timeout=None):
            return original(future, timeout=timeout / 100 if timeout is not None else None)

        with patch.object(sync_api, 'sync_playwright', return_value=SlowDriver()), \
                patch.object(text._BrowserWorker, '_serve', serve), \
                patch.object(text.Future, 'result', scaled_result):
            try:
                self.assertEqual(text.text_clusters('首张'), ['首', '张'])
            finally:
                text.close_renderer()
