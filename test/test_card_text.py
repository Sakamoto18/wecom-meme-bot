"""Offline integration checks using the installed system browser and SVG emoji."""
import io
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from PIL import Image, ImageChops
from astrbot_plugin_longtu_bridge import card_text as text


class TypesetterTests(unittest.TestCase):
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
