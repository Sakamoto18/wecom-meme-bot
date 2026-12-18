"""Official QQ bridge tests in the real AstrBot environment; no live sends."""
import asyncio
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

import astrbot.api.message_components as Comp
from astrbot_plugin_longtu_bridge.official_trial import handle_official_message, identity, output_chains, media_segments, mirror_learning, official_group_names, send_official_video_url
from astrbot_plugin_longtu_bridge.main import LongtuQqBridge


class OfficialTrialTests(unittest.IsolatedAsyncioTestCase):
    async def test_retrieved_video_failure_keeps_source_without_incoming_share_link(self):
        bridge, event = self.fixture()
        url = 'https://www.bilibili.com/video/BV1test/'
        bridge._request_backend.return_value = {'mode': 'media', 'sourceUrl': url, 'messages': [
            {'type': 'video', 'url': 'https://media.example/video.mp4', 'sourceUrl': url}]}
        bridge._video_card = AsyncMock(return_value='')
        with patch('astrbot_plugin_longtu_bridge.official_trial.send_chain',
                   AsyncMock(side_effect=RuntimeError('rejected'))) as send:
            await handle_official_message(bridge, event)
        send.assert_awaited_once()
        notice = event.send.call_args.args[0].chain[0].text
        self.assertIn('未全部确认发送', notice)
        self.assertTrue(notice.endswith(url))

    async def test_crazy_thursday_collection_preserves_raw_and_component_body(self):
        body = '  肯    肯  德德德\n肯    肯  德\n\n\n\t基    基\n  '
        for raw_content in (False, True):
            for separator in (' ', '\n', '\r\n'):
                bridge, event = self.fixture()
                command = '/crazy-thursday-add' + separator + body
                event.get_messages = lambda: [Comp.Plain(command.lstrip('/'))] if raw_content else [Comp.Plain(command)]
                if raw_content:
                    event.message_obj.raw_message.content = command
                reply = '已收集第 1 条疯狂星期四文案：\n' + body
                bridge._request_backend.return_value = {'messages': [{'type': 'text', 'text': reply}]}
                await handle_official_message(bridge, event)
                payload = bridge._request_backend.call_args.args[0]
                self.assertTrue(payload['crazy_thursday_add'])
                self.assertEqual(payload['crazy_thursday_entry'], body)
                self.assertEqual(event.send.call_args.args[0].chain[0].text, reply)

    def test_failure_diagnostics_keep_root_cause_without_sensitive_error_text(self):
        from astrbot_plugin_longtu_bridge.official_trial import error_diagnostics
        try:
            try:
                raise TimeoutError('https://private.example/?token=secret')
            except TimeoutError as cause:
                raise PermissionError(13, 'locked secret file', 'private-path') from cause
        except PermissionError as error:
            rows = error_diagnostics(error)
        self.assertEqual([row['type'] for row in rows], ['PermissionError', 'TimeoutError'])
        self.assertEqual(rows[0]['errno'], 13)
        self.assertTrue(rows[0]['frames'])
        self.assertTrue(rows[1]['frames'])
        self.assertNotIn('secret', str(rows))
        self.assertNotIn('private', str(rows))

    async def test_group_member_web_learning_command_reaches_backend_and_report_returns(self):
        bridge, event = self.fixture(private=False)
        event.get_messages = lambda: [Comp.At(qq='bot'), Comp.Plain('/learn-meme 肥嘟嘟')]
        bridge._request_backend.return_value = {'mode': 'web-meme-learning-report', 'learning_completed': True,
            'messages': [{'type': 'text', 'text': '联网学梗报告：肥嘟嘟\n置信度：高\n已入库'}]}
        await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertEqual(payload['text'], '/learn-meme 肥嘟嘟')
        self.assertFalse(payload['observe_only'])
        self.assertEqual(event.send.await_count, 2)
        self.assertIn('翻翻资料', event.send.call_args_list[0].args[0].chain[0].text)
        self.assertEqual(event.send.call_args.args[0].chain[0].qq, 'user-openid')
        self.assertIn('联网学梗报告', event.send.call_args.args[0].chain[-1].text)

    async def test_planned_merchant_current_request_reuses_live_command_path(self):
        bridge, event = self.fixture(private=False)
        event.get_messages = lambda: [Comp.At(qq='bot'), Comp.Plain('远行商人现在在卖什么')]
        bridge._request_backend.return_value = {
            'mode': 'merchant-current',
            'merchant_current_request': True,
            'messages': [],
        }
        with patch('astrbot_plugin_longtu_bridge.merchant_command.handle_merchant_command',
                   AsyncMock(side_effect=lambda bridge, event, text, **kwargs: text == '/远行商人')) as merchant:
            await handle_official_message(bridge, event)
        self.assertEqual([call.args[2] for call in merchant.await_args_list],
                         ['远行商人现在在卖什么', '/远行商人'])
        merchant.assert_awaited_with(bridge, event, '/远行商人', official=True)
        bridge._request_backend.assert_awaited_once()
        event.send.assert_not_awaited()

    async def test_official_video_url_upload_registers_then_sends_media_without_local_chain(self):
        bridge, event = self.fixture(private=False)
        files = AsyncMock(return_value={'file_uuid': 'file-1', 'file_info': 'signed-info', 'ttl': 600})
        messages = AsyncMock(return_value={'id': 'sent-1'})
        event.bot.api = SimpleNamespace(post_group_file=files, post_group_message=messages)
        receipt = await send_official_video_url(
            bridge, event, 'https://media.example.com/v1/qq/media/opaque?complete=1', reply_id='source-1')
        self.assertEqual(receipt, 'sent-1')
        files.assert_awaited_once_with(
            group_openid='group-openid', file_type=2,
            url='https://media.example.com/v1/qq/media/opaque?complete=1', srv_send_msg=False)
        payload = messages.await_args.kwargs
        self.assertEqual(payload['msg_type'], 7)
        self.assertEqual(payload['msg_id'], 'source-1')
        self.assertEqual(payload['media']['file_info'], 'signed-info')

    async def test_merchant_command_raw_mention_and_unmentioned_group_dispatch(self):
        for mentioned in (False, True):
            bridge, event = self.fixture(private=False)
            event.get_messages = lambda: [Comp.Plain('远行商人')]
            event.message_obj.raw_message.content = ('<@!bot> ' if mentioned else '') + '/远行商人'
            with patch('astrbot_plugin_longtu_bridge.merchant_command.handle_merchant_command',
                       AsyncMock(return_value=True)) as merchant:
                await handle_official_message(bridge, event)
                merchant.assert_awaited_once_with(bridge, event, '/远行商人', official=True)
                await handle_official_message(bridge, event)
                merchant.assert_awaited_once()
            bridge._request_backend.assert_not_awaited()
            event.send.assert_not_awaited()

    def fixture(self, private=True):
        bridge = SimpleNamespace(
            config={'official_trial_enabled': True, 'official_trial_appid': '1903660238'},
            _image_base64s=AsyncMock(return_value=[]),
            _request_backend=AsyncMock(return_value={'messages': [
                {'type': 'text', 'text': '文字回复'}, {'type': 'image', 'base64': 'YWJj'}]}),
        )
        raw = SimpleNamespace(group_openid=None if private else 'group-openid',
                              author=SimpleNamespace(user_openid='user-openid'))
        event = SimpleNamespace(
            bot=SimpleNamespace(platform=SimpleNamespace(appid='1903660238')),
            message_obj=SimpleNamespace(message_id='message1', raw_message=raw),
            get_platform_name=lambda: 'qq_official', get_self_id=lambda: 'bot',
            get_sender_id=lambda: 'user-openid', get_sender_name=lambda: '试用者',
            get_group_id=lambda: '' if private else 'group-openid',
            is_private_chat=lambda: private,
            get_messages=lambda: [Comp.Plain('来张鹿图'), Comp.At(qq='bot')],
            send=AsyncMock(), stop_event=Mock(),
        )
        return bridge, event

    async def test_registered_dispatch_sends_text_image_and_isolates_openids(self):
        bridge, event = self.fixture()
        await LongtuQqBridge.on_official_qq_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertEqual(payload['user_id'], 'qqofficial:1903660238:user:user-openid')
        self.assertEqual(payload['group_id'], '')
        self.assertFalse(payload['media_share'])
        self.assertEqual(event.send.await_count, 2)
        self.assertIs(type(event.send.call_args.args[0].chain[0]), Comp.Image)
        self.assertFalse(event.send.call_args.args[0].use_markdown_)
        event.stop_event.assert_called_once()

    async def test_onebot_never_intercepted(self):
        bridge, event = self.fixture()
        event.get_platform_name = lambda: 'aiocqhttp'
        await LongtuQqBridge.on_official_qq_message(bridge, event)
        bridge._request_backend.assert_not_awaited()
        event.stop_event.assert_not_called()

    async def test_only_sticker_images_use_compact_route_and_preparation_failure_falls_back(self):
        for subtype, prepared in ((1,True),(1,False),(None,True)):
            bridge,event=self.fixture()
            bridge._request_backend.return_value={'messages':[{'type':'image','base64':'YWJj','sub_type':subtype}]}
            with patch('astrbot_plugin_longtu_bridge.official_compact_image.send_compact_image',
                       new_callable=AsyncMock,return_value=prepared) as compact:
                await handle_official_message(bridge,event)
            self.assertEqual(compact.await_count,1 if subtype==1 else 0)
            self.assertEqual(event.send.await_count,0 if subtype==1 and prepared else 1)

    async def test_disable_wrong_app_and_disallowed_groups_are_silent(self):
        for mode in ('disabled', 'wrong-app', 'disallowed-group'):
            bridge, event = self.fixture(private=False)
            if mode == 'disabled': bridge.config['official_trial_enabled'] = False
            if mode == 'wrong-app': bridge.config['official_trial_appid'] = 'other'
            if mode == 'disallowed-group': bridge.config['official_trial_groups'] = 'another'
            await handle_official_message(bridge, event)
            event.send.assert_not_awaited()
            bridge._request_backend.assert_not_awaited()
            event.stop_event.assert_called_once()

    async def test_unknown_send_not_retried_on_replayed_event(self):
        bridge, event = self.fixture()
        event.send.side_effect = asyncio.TimeoutError()
        await handle_official_message(bridge, event)
        await handle_official_message(bridge, event)
        event.send.assert_awaited_once()
        bridge._request_backend.assert_awaited_once()

    async def test_full_group_share_accepts_empty_allowlist_but_filters_chat_and_bots(self):
        for kind in ('link', 'card', 'bot', 'no-allowlist', 'web-link'):
            bridge, event = self.fixture(private=False)
            bridge.config['official_trial_groups'] = 'group-openid'
            event.get_messages = lambda: [Comp.Plain('https://b23.tv/example')]
            if kind == 'card':
                event.get_messages = lambda: [Comp.Plain('[卡片消息]')]
                event.message_obj.raw_message.raw_data = {'ark_data':{'fields':{'jump_url':'https://v.douyin.com/example/'}}}
            if kind == 'web-link': event.get_messages = lambda: [Comp.Plain('https://example.com/article')]
            if kind == 'bot': event.message_obj.raw_message.author.bot = True
            if kind == 'no-allowlist': bridge.config['official_trial_groups'] = ''
            await handle_official_message(bridge, event)
            if kind in ('link', 'card', 'no-allowlist', 'web-link'):
                payload = bridge._request_backend.call_args.args[0]
                self.assertTrue(payload['media_share'])
                self.assertFalse(payload['observe_only'])
                self.assertEqual(payload['mentions'], [])
            else:
                bridge._request_backend.assert_not_awaited()

    async def test_plain_group_mention_uses_reply_recovery_instead_of_media_transport(self):
        bridge, event = self.fixture(private=False)
        event.get_messages = lambda: [Comp.At(qq='bot'), Comp.Plain('看下这个问题')]
        await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertFalse(payload['media_share'])
        self.assertFalse(payload['observe_only'])

    async def test_unmentioned_chatter_uses_passive_decider_and_silent_failures(self):
        for result in ('observe', 'reply', 'error'):
            bridge, event = self.fixture(private=False)
            event.get_messages = lambda: [Comp.Plain('今天大家聊什么')]
            bridge._request_backend.return_value = {'messages': [] if result == 'observe' else [
                {'type': 'text', 'text': '接话'}], 'active_reply': result == 'reply'}
            if result == 'error': bridge._request_backend.side_effect = RuntimeError('backend failed')
            await handle_official_message(bridge, event)
            self.assertTrue(bridge._request_backend.call_args.args[0]['observe_only'])
            self.assertFalse(bridge._request_backend.call_args.args[0]['media_share'])
            self.assertEqual(event.send.await_count, 1 if result == 'reply' else 0)

    async def test_bot_messages_are_filtered_even_when_mentioning_us(self):
        bridge, event = self.fixture(private=False)
        event.message_obj.raw_message.author.bot = True
        await handle_official_message(bridge, event)
        bridge._request_backend.assert_not_awaited()

    async def test_current_and_quote_images_forwarded_without_onebot(self):
        bridge, event = self.fixture(private=False)
        event.get_messages = lambda: [Comp.At(qq='bot'), Comp.Image(file='https://example/image'),
            Comp.Reply(id='ref', chain=[Comp.Plain('引用内容'), Comp.Image(file='https://example/quote')])]
        bridge._image_base64s.side_effect = [['YWJj'], ['ZGVm']]
        await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertEqual(payload['image_base64s'], ['YWJj'])
        self.assertEqual(payload['quoted_image_base64s'], ['ZGVm'])
        self.assertEqual(payload['quoted_text'], '引用内容')
        self.assertFalse(payload['pure_bot_mention'])

    async def test_quoted_share_is_context_and_only_current_link_can_trigger_media(self):
        old = 'https://v.douyin.com/old/'
        for current, target in [('', 'other-member'), ('这是什么意思', 'bot'),
                                ('https://v.douyin.com/new/', 'bot'), (old, 'bot')]:
            bridge, event = self.fixture(private=False)
            raw = event.message_obj.raw_message
            raw.raw_data = {'message_type': 103, 'content': current,
                            'parallel_message': {'msg_nodes': [{'content': old}]}}
            event.get_messages = lambda: [Comp.Reply(id='old', chain=[Comp.Plain(old)]),
                                          Comp.Plain(current), Comp.At(qq=target)]
            bridge._request_backend.return_value = {'mode': 'observed', 'messages': []}
            await handle_official_message(bridge, event)
            payload = bridge._request_backend.call_args.args[0]
            self.assertEqual(payload['quoted_text'], old)
            current_share = current.startswith('https://')
            self.assertEqual(payload['media_share'], current_share)
            self.assertEqual(payload['observe_only'], target != 'bot' and not current_share)
            self.assertEqual(payload['rich_segments'],
                [{'type': 'json', 'data': {'url': current}}] if current_share else [])
            if current_share:
                # Empty mocked media results retain the normal failure receipt.
                event.send.assert_awaited_once()
                self.assertIn('抓取失败', event.send.call_args.args[0].chain[0].text)
            else:
                event.send.assert_not_awaited()

    async def test_quote_with_only_mention_never_becomes_pure_mention(self):
        for source in ('chain', 'fallback', 'raw', 'missing'):
            with self.subTest(source=source):
                bridge, event = self.fixture(private=False)
                reply = Comp.Reply(id='quoted-id', chain=[Comp.Plain('周五发布，周四验收')] if source == 'chain' else [])
                if source == 'fallback': reply.message_str = '周五发布，周四验收'
                event.get_messages = lambda: [reply, Comp.At(qq='bot')]
                if source == 'raw':
                    event.message_obj.raw_message.message_type = 103
                    event.message_obj.raw_message.raw_data = {'msg_elements': [{
                        'content': '周五发布，周四验收', 'author': {'member_openid': 'bot', 'username': '龙玉涛'}}]}
                await handle_official_message(bridge, event)
                payload = bridge._request_backend.call_args.args[0]
                self.assertFalse(payload['pure_bot_mention'])
                self.assertNotEqual(payload['text'], '叫我有事？')
                self.assertEqual(payload['quoted_message_id'], 'qqofficial:1903660238:message:quoted-id')
                self.assertEqual(payload['quoted_text'], '' if source == 'missing' else '周五发布，周四验收')
                if source == 'raw': self.assertEqual(payload['quoted_user_id'], payload['bot_user_id'])

    async def test_quoting_bot_without_at_is_direct_not_passive(self):
        bridge, event = self.fixture(private=False)
        event.get_messages = lambda: [Comp.Plain('解释下')]
        event.message_obj.raw_message.message_type = 103
        event.message_obj.raw_message.raw_data = {'msg_elements': [{
            'content': '已读文字', 'author': {'member_openid': 'bot'}}]}
        await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertFalse(payload['observe_only'])
        self.assertEqual(payload['quoted_text'], '已读文字')

    async def test_visible_forwarded_quote_is_preserved_as_record_text(self):
        bridge, event = self.fixture(private=False)
        record = '[群聊的聊天记录]\n=== 消息 1 ===\n[消息内容] 周五发布\n[发送者] 甲'
        event.get_messages = lambda: [Comp.Reply(id='record', chain=[Comp.Plain(record)]), Comp.At(qq='bot')]
        await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertEqual(payload['quoted_forwarded_text'], record)
        self.assertEqual(payload['quoted_text'], '')
        self.assertFalse(payload['pure_bot_mention'])

    async def test_merged_record_images_reach_forward_channel_without_web_urls(self):
        from test.test_official_forward import BODY
        for quoted, mentioned in ((True, True),):
            bridge, event = self.fixture(private=False)
            event.message_obj.raw_message.content = '' if quoted else BODY
            event.get_messages = lambda: ([Comp.Reply(id='record', chain=[Comp.Plain(BODY)]),
                                           Comp.Plain('看看这些图片'), Comp.At(qq='bot')]
                                          if quoted else [Comp.Plain(BODY)] + ([Comp.At(qq='bot')] if mentioned else []))
            async def read(record, session):
                return ('[群聊的聊天记录]\n甲：[图片#1]', ['aW1hZ2U=']) if record else ('', [])
            with patch('astrbot_plugin_longtu_bridge.official_forward.read_record', side_effect=read):
                await handle_official_message(bridge, event)
            payload = bridge._request_backend.call_args.args[0]
            self.assertTrue(payload['has_image'])
            self.assertFalse(payload['media_share'])
            self.assertFalse(payload['observe_only'])
            self.assertFalse(payload['pure_bot_mention'])
            self.assertEqual(payload['rich_segments'], [])
            self.assertNotIn('https://', payload['text'])
            key = 'quoted_forward_image_base64s' if quoted else 'forward_image_base64s'
            self.assertEqual(payload[key], ['aW1hZ2U='])
            self.assertEqual(payload['image_base64s'], [])
            if quoted:
                self.assertIn('[图片#1]', payload['quoted_forwarded_text'])
                self.assertEqual(payload['forward_image_base64s'], [])
            else:
                self.assertIn('[图片#1]', payload['forwarded_text'])
                self.assertEqual(payload['quoted_forward_image_base64s'], [])

    async def test_unquoted_record_never_downloads_or_invites_backend_to_read(self):
        from test.test_official_forward import BODY
        for mentioned in (False, True):
            bridge, event = self.fixture(private=False)
            event.message_obj.raw_message.content = BODY
            event.get_messages = lambda: [Comp.Plain(BODY)] + ([Comp.At(qq='bot')] if mentioned else [])
            with patch('astrbot_plugin_longtu_bridge.official_forward.read_record', new_callable=AsyncMock) as read:
                await handle_official_message(bridge, event)
            read.assert_not_awaited()
            bridge._request_backend.assert_not_awaited()

    async def test_quoted_associated_record_uses_real_reader_and_keeps_current_request(self):
        from test.test_official_forward import QUOTED_BODY, PNG
        from astrbot_plugin_longtu_bridge.official_forward import read_record
        bridge, event = self.fixture(private=False)
        event.get_messages = lambda: [Comp.Reply(id='record', chain=[Comp.Plain(QUOTED_BODY)]),
                                      Comp.Plain('你现在能看到图了吗'), Comp.At(qq='bot')]
        # The real parser, download loop and bridge payload must all run.
        async def download(session, url):
            return PNG
        async def read(record, session):
            return await read_record(record, session, downloader=download)
        with patch('astrbot_plugin_longtu_bridge.official_forward.read_record', side_effect=read):
            await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertEqual(len(payload['quoted_forward_image_base64s']), 2)
        self.assertEqual(payload['text'], '你现在能看到图了吗')
        self.assertEqual(payload['image_base64s'], [])
        self.assertEqual(payload['forward_image_base64s'], [])
        self.assertEqual(payload['quoted_text'], '')
        self.assertIn('[图片#2]', payload['quoted_forwarded_text'])
        self.assertNotIn('https://', payload['quoted_forwarded_text'])
        self.assertFalse(payload['media_share'])

    async def test_named_record_with_video_never_becomes_a_new_share_or_passive_input(self):
        # Redacted shape from the 2026-11-24 15:11 incident: QQ supplies a
        # sender-owned record title, with video URLs in its attachment lines.
        record = ('[烤全鸡的聊天记录]\n=== 消息 1 ===\n[发送者] 烤全鸡\n'
                  '[附件1] 类型:视频 文件名:video.mp4 URL:https://example.invalid/video.mp4\n'
                  '=== 消息 2 ===\n[消息内容] 我先退出了\n[发送者] 烤全鸡')
        for mentioned in (False, True):
            for prefix in ('', '看看这个\n'):
                for raw_only in (False, True):
                    with self.subTest(mentioned=mentioned, prefix=prefix, raw_only=raw_only):
                        bridge, event = self.fixture(private=False)
                        event.message_obj.raw_message.content = prefix + record
                        event.get_messages = lambda: [Comp.Plain('卡片' if raw_only else prefix + record)] + (
                            [Comp.At(qq='bot')] if mentioned else [])
                        with patch('astrbot_plugin_longtu_bridge.official_forward.read_record', AsyncMock()) as read, \
                             patch('astrbot_plugin_longtu_bridge.official_media.extract_official_media') as extract:
                            await handle_official_message(bridge, event)
                        extract.assert_not_called()
                        read.assert_not_awaited()
                        bridge._image_base64s.assert_not_awaited()
                        bridge._request_backend.assert_not_awaited()
                        event.send.assert_not_awaited()
                        event.stop_event.assert_called_once()
                        self.assertFalse(event.call_llm)

    async def test_quoted_record_requires_at_this_bot_even_when_link_or_bot_quote_wakes(self):
        from test.test_official_forward import BODY
        record = BODY.replace('[群聊的聊天记录]', '[烤全鸡的聊天记录]')
        for at in (None, 'someone-else'):
            for prompt in ('看看这个', '看看 https://b23.tv/new-link'):
                bridge, event = self.fixture(private=False)
                event.get_messages = lambda: [Comp.Reply(id='record', chain=[Comp.Plain(record)]),
                    Comp.Plain(prompt)] + ([Comp.At(qq=at)] if at else [])
                event.message_obj.raw_message.message_type = 103
                event.message_obj.raw_message.raw_data = {'msg_elements': [
                    {'content': record, 'author': {'member_openid': 'bot'}}]}
                with patch('astrbot_plugin_longtu_bridge.official_forward.read_record', AsyncMock()) as read, \
                     patch('astrbot_plugin_longtu_bridge.official_media.extract_official_media') as extract:
                    await handle_official_message(bridge, event)
                read.assert_not_awaited()
                extract.assert_not_called()
                bridge._request_backend.assert_not_awaited()
                event.send.assert_not_awaited()

    async def test_named_record_explicit_quote_and_at_reaches_only_quoted_evidence(self):
        from test.test_official_forward import BODY, PNG
        from astrbot_plugin_longtu_bridge.official_forward import read_record
        bridge, event = self.fixture(private=False)
        record = BODY.replace('[群聊的聊天记录]', '[烤全鸡的聊天记录]')
        event.get_messages = lambda: [Comp.Reply(id='record', chain=[Comp.Plain(record)]),
                                     Comp.At(qq='bot'), Comp.Plain('总结一下')]
        async def read(record, session):
            return await read_record(record, session, downloader=AsyncMock(return_value=PNG))
        with patch('astrbot_plugin_longtu_bridge.official_forward.read_record', side_effect=read):
            await handle_official_message(bridge, event)
        payload = bridge._request_backend.await_args.args[0]
        self.assertEqual(payload['text'], '总结一下')
        self.assertEqual(len(payload['quoted_forward_image_base64s']), 2)
        self.assertIn('[烤全鸡的聊天记录]', payload['quoted_forwarded_text'])
        self.assertEqual(payload['quoted_text'], '')
        self.assertEqual(payload['rich_segments'], [])
        self.assertFalse(payload['media_share'])

    async def test_record_header_without_nodes_cannot_fall_through_as_ordinary_text(self):
        for quoted in (False, True):
            bridge, event = self.fixture(private=False)
            record = '[烤全鸡的聊天记录]'
            component = Comp.Reply(id='record', chain=[Comp.Plain(record)]) if quoted else Comp.Plain(record)
            event.get_messages = lambda: [component, Comp.At(qq='bot')]
            await handle_official_message(bridge, event)
            bridge._request_backend.assert_not_awaited()
            if quoted:
                self.assertIn('没有附带可读取', event.send.await_args.args[0].chain[0].text)
            else:
                event.send.assert_not_awaited()

    async def test_media_receipts_are_silent_on_success_and_explicit_on_failure(self):
        for mode in ('success', 'unavailable', 'timeout', 'send-failed'):
            bridge, event = self.fixture()
            event.get_messages = lambda: [Comp.Plain('https://b23.tv/example')]
            bridge._video_card = AsyncMock(return_value='YWJj')
            bridge._request_backend.return_value = {'mode':'media','messages':[{'type':'video','url':'https://example/video'}]}
            if mode == 'unavailable': bridge._request_backend.return_value = {'mode':'media-unavailable','messages':[]}
            if mode == 'timeout': bridge._request_backend.side_effect = asyncio.TimeoutError()
            with patch('astrbot_plugin_longtu_bridge.official_trial.send_chain', new_callable=AsyncMock) as send:
                if mode == 'send-failed': send.side_effect = RuntimeError('upload rejected')
                await handle_official_message(bridge, event)
            texts = [call.args[0].chain[0].text for call in event.send.call_args_list]
            if mode == 'success':
                self.assertEqual(texts, [])
                self.assertEqual(send.await_count, 2)
                continue
            expected = {'unavailable':'抓取失败',
                        'timeout':'抓取等待超时','send-failed':'未全部确认发送'}[mode]
            self.assertIn(expected, texts[-1])
            self.assertLessEqual(event.send.await_count + send.await_count, 4)

    async def test_gallery_content_is_one_message_after_separate_intro(self):
        for private in (True, False):
            for outcome in ('success', 'empty', 'timeout'):
                with self.subTest(private=private, outcome=outcome):
                    bridge, event = self.fixture(private=private)
                    event.get_messages = lambda: [Comp.Plain('https://v.douyin.com/example')]
                    gallery = {'type': 'forward', 'provider': 'douyin',
                               'title': '图文标题', 'description': '图文说明',
                               'images': [f'https://example/{i}' for i in range(18)]}
                    bridge._request_backend.return_value = {'mode': 'media-gallery', 'messages': [gallery]}
                    bridge._video_card = AsyncMock(return_value='YWJj' if outcome == 'success' else '')
                    if outcome == 'timeout':
                        bridge._video_card.side_effect = asyncio.TimeoutError()
                    order = []
                    event.send.side_effect = lambda *args: order.append('card')
                    with patch('astrbot_plugin_longtu_bridge.official_gallery.send_gallery',
                               new_callable=AsyncMock, side_effect=lambda *args: order.append('content')) as send:
                        await handle_official_message(bridge, event)
                    bridge._video_card.assert_awaited_once_with(gallery)
                    send.assert_awaited_once_with(event, bridge, [gallery])
                    self.assertEqual(order, ['card', 'content'] if outcome == 'success' else ['content'])
                    if outcome == 'success':
                        self.assertEqual(event.send.call_args.args[0].chain[0].file, 'base64://YWJj')

    async def test_gallery_failure_never_falls_back_to_separate_images(self):
        from astrbot_plugin_longtu_bridge.official_gallery import GalleryPreparationError
        for error in (GalleryPreparationError('图集准备失败'), asyncio.TimeoutError(), RuntimeError('rejected')):
            bridge, event = self.fixture(private=False)
            event.get_messages = lambda: [Comp.Plain('https://v.douyin.com/example')]
            bridge._video_card = AsyncMock(return_value='YWJj')
            bridge._request_backend.return_value = {'mode':'media-gallery', 'messages':[
                {'type':'forward','images':['https://example/image'] * 10}]}
            with patch('astrbot_plugin_longtu_bridge.official_gallery.send_gallery',
                       new_callable=AsyncMock, side_effect=error) as send:
                await handle_official_message(bridge,event)
            send.assert_awaited_once()
            self.assertEqual(event.send.await_count, 2)
            self.assertIsInstance(event.send.call_args.args[0].chain[0], Comp.Plain)

    def test_media_budget_and_opaque_identity_length(self):
        chains = output_chains({'messages': [{'type': 'forward', 'images': ['https://example/image'] * 18}]})
        self.assertEqual(len(chains), 5)
        self.assertIn('前几张', chains[0].chain[0].text)
        self.assertLessEqual(len(identity('1903660238', 'message', 'x' * 400)), 128)

    async def test_text_bubbles_split_and_only_overflow_is_merged(self):
        for private, limit in ((True, 4), (False, 5)):
            for count in (3, 7):
                bridge, event = self.fixture(private=private)
                texts = [f'第{i}句' for i in range(count)]
                bridge._request_backend.return_value = {'messages':[
                    {'type':'text', 'text':text} for text in texts]}
                await handle_official_message(bridge, event)
                sent = [call.args[0].chain[0].text for call in event.send.call_args_list]
                expected = texts if count <= limit else texts[:limit - 1] + ['\n'.join(texts[limit - 1:])]
                self.assertEqual(sent, expected)

    def test_split_text_reserves_media_slots_and_video_stays_two_messages(self):
        media = [{'type':'image','base64':'YWJj'}, {'type':'video','url':'https://example/video'}]
        chains = output_chains({'messages': media}, max_messages=3)
        self.assertEqual([type(c.chain[0]) for c in chains], [Comp.Image, Comp.Video])
        chains = output_chains({'messages':[
            {'type':'text','text':str(i)} for i in range(4)] + media}, max_messages=5)
        self.assertEqual([c.chain[0].text for c in chains[:3]], ['0','1','2\n3'])
        self.assertEqual([type(c.chain[0]) for c in chains[3:]], [Comp.Image, Comp.Video])

    async def test_verified_identity_restores_admin_commands_and_raw_slash(self):
        bridge, event = self.fixture()
        bridge.config['official_trial_user_bindings'] = '{"user-openid":"1079175957"}'
        event.message_obj.raw_message.content = '/指令'
        event.get_messages = lambda: [Comp.Plain('指令')]
        await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertEqual(payload['user_id'], '1079175957')
        self.assertEqual(payload['text'], '/指令')

    async def test_report_uses_original_renderer_and_replies_in_official_chat(self):
        bridge, event = self.fixture()
        bridge.config['official_trial_user_bindings'] = {'user-openid': '1079175957'}
        event.message_obj.raw_message.content = '/usage-report'
        with patch('astrbot_plugin_longtu_bridge.official_trial.report_chains', new_callable=AsyncMock,
                   return_value=output_chains({'messages':[{'type':'image','base64':'YWJj'}]})) as report:
            await handle_official_message(bridge, event)
        self.assertEqual(report.call_args.kwargs['requested_by'], '1079175957')
        event.send.assert_awaited_once()
        bridge._request_backend.assert_not_awaited()

    async def test_group_report_is_private_and_failed_delivery_is_not_claimed_sent(self):
        for delivered in (True, False):
            bridge, event = self.fixture(private=False)
            bridge.config['official_trial_user_bindings'] = {'user-openid': '1079175957'}
            event.message_obj.raw_message.content = '/usage-report'
            chains = output_chains({'messages':[{'type':'image','base64':'YWJj'}]})
            with patch('astrbot_plugin_longtu_bridge.official_trial.report_chains',
                       new_callable=AsyncMock, return_value=chains), patch(
                       'astrbot_plugin_longtu_bridge.official_trial.proactive',
                       new_callable=AsyncMock, return_value=delivered) as send:
                await handle_official_message(bridge, event)
            send.assert_awaited_once_with(bridge, 'user-openid', chains)
            event.send.assert_awaited_once()
            reply = event.send.call_args.args[0].chain
            self.assertTrue(all(isinstance(c, Comp.Plain) for c in reply))
            self.assertIn('已发送' if delivered else '投递失败', reply[0].text)

    async def test_official_card_reaches_media_backend_and_video_output_is_not_dropped(self):
        bridge, event = self.fixture()
        event.message_obj.raw_message.raw_data = {'msg_elements':[{'ark_data':
            '{"meta":{"news":{"jumpUrl":"https://b23.tv/test"}}}'}]}
        await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertTrue(payload['media_share'])
        self.assertEqual(payload['rich_segments'][0]['data']['url'], 'https://b23.tv/test')
        chains=output_chains({'messages':[{'type':'video','url':'http://127.0.0.1:8787/media/test'}]})
        self.assertIsInstance(chains[0].chain[0], Comp.Video)

    async def test_bili_preview_only_card_does_not_reach_web_backend(self):
        from test.test_official_media import ENVELOPE
        bridge, event = self.fixture(private=False)
        event.message_obj.raw_message.content = ENVELOPE
        event.message_obj.raw_message.raw_data = {'content': ENVELOPE}
        event.get_messages = lambda: [Comp.Plain(ENVELOPE)]
        await handle_official_message(bridge, event)
        await handle_official_message(bridge, event)
        bridge._request_backend.assert_not_awaited()
        event.send.assert_awaited_once()
        self.assertIn('复制链接', event.send.call_args.args[0].chain[0].text)

    async def test_preview_and_title_reach_official_only_recovery(self):
        from test.test_official_media import ENVELOPE
        bridge, event = self.fixture(private=False)
        event.message_obj.raw_message.content = ENVELOPE
        event.message_obj.raw_message.raw_data = {'content': ENVELOPE,
            'ark_data': {'ark_type': 'miniapp', 'fields': {'source': '哔哩哔哩',
                'title': '这严苛的训练几乎要了蛋的命!', 'preview': 'https://qq.ugcimg.cn/v1/cover'}}}
        event.get_messages = lambda: [Comp.Plain(ENVELOPE)]
        await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertEqual(payload['bilibili_card']['preview'], 'https://qq.ugcimg.cn/v1/cover')
        self.assertTrue(payload['media_share'])
        self.assertFalse(payload['observe_only'])

    async def test_structured_bili_id_goes_to_same_media_backend(self):
        from test.test_official_media import ENVELOPE, BVID, VIDEO
        bridge, event = self.fixture(private=False)
        event.message_obj.raw_message.content = ENVELOPE
        event.message_obj.raw_message.raw_data = {'content': ENVELOPE,
            'msg_elements': [{'ark_data': {'source': '哔哩哔哩', 'bvid': BVID}}]}
        event.get_messages = lambda: [Comp.Plain(ENVELOPE)]
        await handle_official_message(bridge, event)
        payload = bridge._request_backend.call_args.args[0]
        self.assertEqual(payload['rich_segments'][0]['data']['url'], VIDEO)
        self.assertTrue(payload['media_share'])
        self.assertFalse(payload['observe_only'])

    async def test_learning_mirror_preserves_legacy_receipt_and_routes_official_ids(self):
        bridge, event = self.fixture()
        bridge.config.update(official_trial_user_bindings={'user-openid':'1079175957'},official_trial_push_enabled=True)
        with patch('astrbot_plugin_longtu_bridge.official_trial.proactive', new_callable=AsyncMock,return_value=True) as send:
            self.assertIsNone(await mirror_learning(bridge,{'chatType':'private','userId':'1079175957','text':'日报'}))
            self.assertEqual(send.call_args.args[1], 'user-openid')
            self.assertTrue(await mirror_learning(bridge,{'chatType':'group','groupId':'qqofficial:1903660238:group:group-id','text':'学完了'}))
            self.assertEqual(send.call_args.args[1], 'group-id')
            self.assertTrue(send.call_args.kwargs['group'])

    async def test_learning_mirror_retries_only_unsent_parts_after_restart(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as root:
            bridge, _ = self.fixture()
            bridge._learning_receipt_db = str(Path(root) / 'receipts.sqlite')
            bridge.config.update(official_trial_user_bindings={'user-openid':'1079175957'},
                                 official_trial_push_enabled=True)
            payload = {'chatType':'private', 'userId':'1079175957', 'text':'日报',
                       'reportImage':True, 'imageFile':'base64://abc'}
            with patch('astrbot_plugin_longtu_bridge.official_trial.proactive',
                       new_callable=AsyncMock, side_effect=[True, False, True]) as send:
                self.assertIsNone(await mirror_learning(bridge, payload, delivery_id='daily-1'))
                del bridge._official_learning_lock
                for _ in range(5):
                    self.assertIsNone(await mirror_learning(bridge, payload, delivery_id='daily-1'))
                self.assertEqual(send.await_count, 3)
                self.assertIsInstance(send.call_args.args[2][0].chain[0], Comp.Image)

    async def test_retry_report_mentions_official_requester(self):
        bridge, _ = self.fixture(private=False)
        with patch('astrbot_plugin_longtu_bridge.official_trial.proactive', new_callable=AsyncMock, return_value=True) as send:
            self.assertTrue(await mirror_learning(bridge, {
                'chatType': 'group', 'groupId': 'qqofficial:1903660238:group:group-id',
                'deliveryUserId': 'qqofficial:1903660238:user:user-openid', 'mentionRequester': True,
                'text': '补学完成', 'reportImage': True, 'imageFile': 'base64://abc'}))
            chains = send.call_args.args[2]
            self.assertEqual(chains[0].chain[0].qq, 'user-openid')
            self.assertIsInstance(chains[1].chain[0], Comp.Image)

    async def test_verified_group_mapping_uses_live_qq_name_and_safe_fallback(self):
        bridge, _ = self.fixture()
        bridge.config['official_trial_group_bindings'] = {'openid': {'qq_group_id': '1109147947'}}
        bridge._group_names = AsyncMock(return_value={'1109147947':'测试群真实名称'})
        key = 'qqofficial:1903660238:group:openid'
        self.assertEqual(await official_group_names(bridge, [key]), {key:'测试群真实名称'})
        bridge._group_names.assert_awaited_once_with(['1109147947'])
        bridge._group_names.return_value = {}
        self.assertEqual(await official_group_names(bridge, [key]), {key:'QQ群 1109147947'})


if __name__ == '__main__':
    unittest.main()
