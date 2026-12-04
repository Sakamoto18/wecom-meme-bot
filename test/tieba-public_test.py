import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/douyin-provider'))
from tieba_public import normalize_list, normalize_thread, signed_params


class TiebaTest(unittest.TestCase):
    def data(self):
        return {'forum': {'name': '孙笑川', 'id': 21841105},
                'page': {'current_page': 1, 'has_more': 0}}

    def test_thread_parent_context_and_incomplete_nested(self):
        data = self.data() | {'thread': {'id': 123, 'title': '我今天戒游戏'},
            'first_floor': {'id': 10, 'content': [{'type': 0, 'text': '先充最后一次'}]},
            'post_list': [{'id': 11, 'content': [{'type': 0, 'text': '最有毅力的一集'}],
                'sub_post_number': 5, 'sub_post_list': {'sub_post_list': [
                    {'id': 12, 'content': [{'type': 0, 'text': '戒的是余额'}]}]}}]}
        result = normalize_thread(data, '孙笑川', '123', 1)
        self.assertEqual(result['comments'][1]['context'], '最有毅力的一集')
        self.assertEqual(result['comments'][1]['parentId'], '11')
        self.assertTrue(result['incomplete'])
        with self.assertRaises(ValueError):
            normalize_thread(data, '抗压背锅', '123', 1)
        with self.assertRaises(ValueError):
            normalize_thread(data, '孙笑川', '123', 2)

    def test_foreign_forum_promotions_do_not_enter_feed(self):
        data = self.data() | {'page_data': {'feed_list': [
            {'feed': {'components': [{'component': 'feed_social', 'feed_social': {'fid': 707597, 'tid': 123}}]}},
            {'feed': {'components': [{'component': 'feed_social', 'feed_social': {'fid': 21841105, 'tid': 456}}]}}
        ]}}
        result = normalize_list(data, '孙笑川', 1)
        self.assertEqual([t['id'] for t in result['threads']], ['456'])

    def test_reply_to_a_missing_person_is_not_attributed_to_floor(self):
        data = self.data() | {'thread': {'id': 123, 'title': '标题'}, 'first_floor': {'id': 1},
            'post_list': [{'id': 2, 'content': [{'type': 0, 'text': '楼层'}], 'sub_post_number': 9,
                'sub_post_list': {'sub_post_list': [{'id': 3, 'content': [
                    {'type': 0, 'text': '回复 '}, {'type': 4, 'uid': 42, 'text': '用户'},
                    {'type': 0, 'text': ': 难绷'}]}]}}]}
        result = normalize_thread(data, '孙笑川', '123', 1)
        self.assertFalse(result['comments'][1]['contextKnown'])
        self.assertEqual(result['comments'][1]['parentId'], '')

    def test_public_client_checksum_with_synthetic_parameters(self):
        self.assertEqual(signed_params({'pn': '1', 'kz': '123', 'lz': '0', 'r': '0'})['sign'],
                         'd5ee5c57e16f0cc71f0e157e11d9b609')


if __name__ == '__main__':
    unittest.main()
