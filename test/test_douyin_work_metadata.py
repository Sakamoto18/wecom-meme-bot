import json
import sys
import unittest
from pathlib import Path
from urllib.parse import quote
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/douyin-provider'))
from work_metadata import find_work, normalize_work, page_payloads, public_page_payloads, work_id, is_profile_url


class WorkMetadataTests(unittest.TestCase):
    def test_profile_identity_comes_from_url_not_share_copy(self):
        for url in ['https://www.iesdouyin.com/share/user/abc/', 'https://www.douyin.com/user/abc']:
            self.assertTrue(is_profile_url(url))
        for url in ['https://www.douyin.com/user/abc?modal_id=123',
                    'https://www.douyin.com/video/123', 'https://www.douyin.com/note/123',
                    'https://v.douyin.com/share/', 'https://www.douyin.com.evil.com/user/abc']:
            self.assertFalse(is_profile_url(url), url)

    def gallery(self):
        return {'awemeId': '123', 'awemeType': 68, 'desc': '图文', 'images': [
            {'urlList': ['https://cdn.example/static.webp'], 'video': None},
            {'urlList': ['https://cdn.example/live.webp'], 'video': {
                'playAddr': [{'src': 'https://cdn.example/live.mp4'}], 'dataSize': 300}},
        ], 'video': {'playAddr': [{'src': 'https://cdn.example/music.mp3'}]}}

    def test_real_pace_frame_shape_and_encoded_render_data(self):
        detail = self.gallery()
        row = '7:' + json.dumps(['$', '$L9', None, {'awemeId': '123', 'aweme': {'detail': detail}}]) + '\n'
        for script in [
            {'id': '', 'text': 'self.__pace_f.push(' + json.dumps([1, row]) + ')'},
            {'id': 'RENDER_DATA', 'text': quote(json.dumps({'detail': detail}))},
        ]:
            roots = list(page_payloads({'scripts': [script]}))
            self.assertEqual(find_work(roots, '123'), detail)

    def test_mobile_share_json_preserves_mixed_gallery(self):
        detail = self.gallery()
        body = '<script>window._ROUTER_DATA = ' + json.dumps({
            'loaderData': {'slides_(id)/page': {'videoInfoRes': {'item_list': [detail]}}}
        }) + '; window.otherCode();</script>'
        found = find_work(list(public_page_payloads(body)), '123')
        result = normalize_work(found, '123')
        self.assertEqual(result['media_type'], 'images')
        self.assertEqual(len(result['images']), 2)
        self.assertEqual(result['animated_videos'][0]['image_index'], 1)
        self.assertEqual(work_id('https://www.iesdouyin.com/share/slides/123/'), '123')
        self.assertEqual(list(public_page_payloads('<script>window._ROUTER_DATA = invalid;</script>')), [])
        self.assertEqual(list(public_page_payloads('x' * 3_000_001)), [])

    def test_wrong_id_and_untyped_parent_are_not_authoritative(self):
        target = self.gallery()
        other = {**target, 'awemeId': '456'}
        self.assertIsNone(find_work({'aweme': other}, '123'))
        self.assertEqual(find_work({'awemeId': '123', 'children': [other, target]}, '123'), target)
        self.assertIsNone(normalize_work(other, '123'))

    def test_find_work_does_not_require_aweme_type(self):
        target = {**self.gallery()}
        target.pop('awemeType')
        self.assertIs(find_work({'detail': target}, '123'), target)

    def test_mixed_gallery_preserves_index_and_never_uses_top_level_video(self):
        result = normalize_work(self.gallery(), '123')
        self.assertEqual(result['media_type'], 'images')
        self.assertEqual(result['video_url'], '')
        self.assertEqual(len(result['images']), 2)
        self.assertEqual(len(result['animated_videos']), 1)
        self.assertEqual(result['animated_videos'][0]['image_index'], 1)
        self.assertEqual(result['animated_videos'][0]['video_url'], 'https://cdn.example/live.mp4')

    def test_unknown_enum_does_not_override_resource_shape(self):
        result = normalize_work({**self.gallery(), 'awemeType': 999}, '123')
        self.assertEqual(result['media_type'], 'images')
        self.assertIsNone(normalize_work({**self.gallery(), 'images': [], 'awemeType': 0}, '123'))

    def test_incomplete_never_becomes_video(self):
        for detail in [
            {**self.gallery(), 'images': [], 'video': {}},
            {'aweme_id': '123', 'aweme_type': 0, 'video': {}},
        ]:
            self.assertIsNone(normalize_work(detail, '123'))

    def test_independent_top_level_video_makes_gallery_ambiguous(self):
        detail = {**self.gallery(), 'video': {
            'playAddr': [{'src': 'https://cdn.example/main.mp4'}], 'dataSize': 300,
        }}
        self.assertIsNone(normalize_work(detail, '123'))

    def test_api_video_uses_target_stream_and_size(self):
        result = normalize_work({'aweme_id': '123', 'aweme_type': 0, 'images': None,
            'video': {'play_addr': {'url_list': ['https://cdn.example/movie.mp4'], 'data_size': 42}}}, '123')
        self.assertEqual(result['media_type'], 'video')
        self.assertEqual(result['size'], 42)
        self.assertEqual(result['images'], [])

    def test_short_link_video_type_55_uses_confirmed_video_asset(self):
        result = normalize_work({'aweme_id': '7692422981343593978', 'aweme_type': 55,
            'desc': 'cicf圣女', 'video': {
                'play_addr': {'url_list': ['https://cdn.example/cicf.mp4'], 'data_size': 42},
            }}, '7692422981343593978')
        self.assertEqual(result['media_type'], 'video')
        self.assertEqual(result['video_url'], 'https://cdn.example/cicf.mp4')

    def test_short_link_video_type_61_uses_confirmed_video_asset(self):
        result = normalize_work({'aweme_id': '7701173132833771121', 'aweme_type': 61,
            'desc': '短链视频', 'video': {
                'play_addr': {'url_list': ['https://cdn.example/type-61.mp4'], 'data_size': 42},
            }}, '7701173132833771121')
        self.assertEqual(result['media_type'], 'video')
        self.assertEqual(result['video_url'], 'https://cdn.example/type-61.mp4')

    def test_url_only_supplies_id_never_type(self):
        self.assertEqual(work_id('https://www.douyin.com/note/123'), '123')
        self.assertEqual(work_id('https://www.douyin.com/?modal_id=123'), '123')
        self.assertEqual(work_id('https://v.douyin.com/abc/'), '')
