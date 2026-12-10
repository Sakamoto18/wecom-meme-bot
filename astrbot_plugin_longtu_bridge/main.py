import asyncio
import base64
import contextlib
import copy
import hmac
from datetime import datetime, time as datetime_time, timedelta
import os
import random
import re
import time
from zoneinfo import ZoneInfo
from .video_card import render_video_card
from .usage_report_card import (exa_key_header, exa_key_lines, exa_key_note, render_usage_report,
                               channel_call_summary, model_channel_lines, commandcode_quota_lines)
from .video_delivery_cache import VideoDeliveryCache, VideoForwardRejected
from .qq_sticker import QqSticker
from .crazy_thursday import generate_crazy_thursday_copy, nearby_holiday_context, parse_crazy_thursday_entry_command
from .group_context import fetch_recent_group_context
from .reply_activity import activity_for, track_reply

import aiohttp
from aiohttp import web
from yarl import URL as YarlURL

from astrbot.api import AstrBotConfig, logger
from astrbot.api.event import AstrMessageEvent, MessageChain, filter
import astrbot.api.message_components as Comp
from astrbot.api.star import Context, Star, register


from .forward_protocol import forward_reference

MAX_FORWARD_NODES = 80
MAX_FORWARD_CHARACTERS = 16000
MAX_FORWARD_NODE_CHARACTERS = 800
MAX_FORWARD_DEPTH = 3
MAX_QUOTED_REPLY_DEPTH = 3
FORWARD_CACHE_TTL_SECONDS = 60 * 60
FORWARD_CACHE_MAX_ENTRIES = 128
GROUP_INFO_CACHE_TTL_SECONDS = 10 * 60
GROUP_INFO_CACHE_MAX_ENTRIES = 512
MAX_IMAGE_COMPONENTS = 12
# 合并转发通常是图文串，单独给它更大的图片预算，避免后半段图片被静默截掉。
MAX_FORWARD_IMAGE_COMPONENTS = 24
MAX_FORWARD_IMAGE_BYTES = 32 * 1024 * 1024
# get_image 只是为了拿原图而非缩略图，失败时直接下载同样能取到内容。
# NapCat 这个 action 一旦不响应，每张图都白等满超时：12 张图能拖到 4 分钟，
# 所以这里给一个短超时，并在连续失败后短路掉后续调用。
GET_IMAGE_TIMEOUT_SECONDS = 3
GET_IMAGE_FAILURE_THRESHOLD = 3
GET_IMAGE_CIRCUIT_RESET_SECONDS = 300
RECENT_IMAGE_CACHE_TTL_SECONDS = 10 * 60
RECENT_IMAGE_CACHE_MAX_ENTRIES = 256
RECENT_IMAGE_CACHE_MAX_BASE64_CHARACTERS = 24 * 1024 * 1024 * 4 // 3
# 普通分享卡/视频总结图是 Bridge 自己通过 OneBot 发送的，QQ 偶尔在
# 紧接着的引用回捞里只返回占位符。单独保留短时、按消息 ID 索引的副本，
# 不与用户图片旁观缓存混用，也不保存 sub_type=1 龙图表情。
OUTBOUND_IMAGE_CACHE_TTL_SECONDS = 30 * 60
OUTBOUND_IMAGE_CACHE_MAX_ENTRIES = 128
OUTBOUND_IMAGE_MAX_BASE64_CHARACTERS = 16 * 1024 * 1024 * 4 // 3
OUTBOUND_IMAGE_CACHE_MAX_TOTAL_BASE64_CHARACTERS = 32 * 1024 * 1024 * 4 // 3
REPORT_TIMEZONE = ZoneInfo("Asia/Shanghai")
CRAZY_THURSDAY_SLOTS = (
    (9, 0),
    (11, 30),
    (15, 0),
    (18, 0),
)
ALLOWED_BRIDGE_SLASH_COMMANDS = {
    "/add", "/tag", "/del", "/rel", "/rel-list", "/rel-del",
    "/rel-import", "/rel-import-status", "/rel-import-end", "/rel-index-status",
    "/stop", "/usage-report", "/persona", "/jev", "/crazy-thursday", "/crazy-thursday-add",
    "/crazy-thursday-list", "/crazy-thursday-del", "/learn-retry", "/learn-retry-status", "/learn-meme", "/learn-status", "/learn-report", "/learn-list", "/learn-review", "/learn-confirm", "/learn-cancel", "/指令", "/远行商人",
}
PURE_BOT_MENTION_TEXT = "（用户仅 @ 了你，没有附加文字）"


def signed_url(value: str):
    """把带签名的 CDN 地址交给 aiohttp 前先冻结它的编码。

    aiohttp 会用 yarl 规范化 URL，其中 query 里的 %2F 会被解码成 /。抖音图片
    的 x-signature 是 base64，约四分之一的签名含 /，被改写后签名不匹配、CDN
    一律返回 403，而且同一个地址每次都被同样改写，重试也救不回来。
    encoded=True 让 yarl 保持原样。
    """
    try:
        return YarlURL(str(value), encoded=True)
    except Exception:
        # 极少数不规范地址交回字符串，让 aiohttp 按老路处理。
        return str(value)
MEDIA_SHARE_PATTERN = re.compile(r"https?://[^\s<>\u3000]+", re.IGNORECASE)
NATIVE_QQ_VIDEO_PATTERN = re.compile(
    r"(?:(?:[^/]+\.)?multimedia\.nt\.qq\.com\.cn|gchat\.qpic\.cn|"
    r"c2cpicdw\.qpic\.cn)/",
    re.IGNORECASE,
)
MEDIA_ACK_PATTERN = re.compile(
    r"https?://bili2233\.cn(?=[:/?#\s<>\u3000]|$)[^\s<>\u3000]*|"
    r"https?://[^\s<>\u3000]*(?:bilibili\.com|b23\.tv|xhslink\.(?:com|cn)(?![a-z0-9.-])|xiaohongshu\.com|"
    r"douyin\.com|iesdouyin\.com|kuaishou\.com|gifshow\.com|v\.qq\.com)[^\s<>\u3000]*",
    re.IGNORECASE,
)
# \u6309\u5e73\u53f0\u8bc6\u522b\u5206\u4eab\u94fe\u63a5\uff0c\u4f9b\u6309\u7fa4\u7684\u5e73\u53f0\u767d\u540d\u5355\u4f7f\u7528\u3002\u57df\u540d\u5212\u5206\u4e0e Node \u4fa7
# classifyMediaUrl \u4fdd\u6301\u4e00\u81f4\uff0c\u4e24\u8fb9\u5224\u65ad\u540c\u4e00\u6761\u94fe\u63a5\u5fc5\u987b\u5f97\u5230\u540c\u4e00\u4e2a\u5e73\u53f0\u3002
MEDIA_PROVIDER_PATTERNS = {
    "bilibili": re.compile(r"https?://(?:(?:[a-z0-9-]+\.)*bilibili\.com|b23\.tv|bili2233\.cn)(?=[:/?#\s<>\u3000]|$)", re.IGNORECASE),
    "xiaohongshu": re.compile(r"https?://(?:[a-z0-9-]+\.)*(?:xhslink\.(?:com|cn)|xiaohongshu\.com)(?![a-z0-9.-])", re.IGNORECASE),
    "douyin": re.compile(r"https?://[^\s<>\u3000]*(?:douyin\.com|iesdouyin\.com)", re.IGNORECASE),
    "kuaishou": re.compile(r"https?://[^\s<>\u3000]*(?:kuaishou\.com|gifshow\.com)", re.IGNORECASE),
}
# \u5a92\u4f53\u7ed3\u679c\u56de\u5e94\uff1a\u76f4\u63a5\u6302\u5728\u53d1\u5206\u4eab\u94fe\u63a5\u90a3\u6761\u6d88\u606f\u4e0a\uff0c\u6210\u529f\u548c\u5931\u8d25\u5404\u7528\u4e00\u4e2a\u8868\u60c5\u3002
# \u53c2\u4e0e\u7684\u4f1a\u8bdd\u8303\u56f4\u4e0e\u89e3\u6790\u5f00\u5173\u4e00\u81f4\uff08_media_group_enabled\uff09\uff0c\u4e0d\u9650\u5b9a\u67d0\u4e2a\u4eba\u3002
MEDIA_SUCCESS_EMOJI_ID = "478"
MEDIA_FAILURE_EMOJI_ID = "479"
# Video download + QQ upload can exceed the adapter's ordinary 180s timeout.
# Override only this call; never extend waits for ordinary messages/reactions.
VIDEO_SEND_TIMEOUT_SECONDS = 8 * 60
# \u540c\u4e00\u6761\u89c6\u9891\u88ab\u518d\u6b21\u8f6c\u53d1\u65f6\uff0c\u5c01\u9762\u76f4\u63a5\u590d\u7528\u4e0a\u6b21\u4e0b\u8f7d\u5230\u7684\u5b57\u8282\uff0c\u5361\u7247\u56e0\u6b64\u548c\u7b2c\u4e00\u6b21
# \u5b8c\u5168\u4e00\u81f4\uff0c\u4e5f\u4e0d\u518d\u5411 CDN \u91cd\u590d\u8bf7\u6c42\u3002\u6296\u97f3\u7b7e\u540d\u57df\u540d\u4f1a\u77ed\u65f6\u62d2\u7edd\u91cd\u590d\u8bf7\u6c42\uff0c\u5b9e\u6d4b\u540c
# \u4e00\u4e2a\u5730\u5740\u5148 403\u3001\u5341\u5206\u949f\u540e\u53c8 200\uff0c\u6240\u4ee5\u9996\u6b21\u5931\u8d25\u8fd8\u8981\u91cd\u8bd5\u51e0\u6b21\u3002
COVER_CACHE_TTL_SECONDS = 6 * 60 * 60
COVER_CACHE_MAX_ENTRIES = 64
COVER_FETCH_ATTEMPTS = 3
COVER_FETCH_RETRY_SECONDS = 0.6



LEARNING_POLL_SECONDS = 5


def catchup_report_lines(run) -> list[str]:
    """Daily-report lines for the overnight meme catch-up run."""
    if not isinstance(run, dict) or not run.get("day"):
        return []
    items = [item for item in run.get("items") or [] if isinstance(item, dict)]
    learned = [item for item in items if item.get("status") == "learned"]
    minutes = sum(float(item.get("seconds") or 0) for item in items) / 60
    elapsed = float(run.get("elapsedMs") or 0) / 60000
    header = (
        f"每日补课（{run['day']}）：学会 {len(learned)}/{len(items)} 个梗，"
        f"看了 {minutes:.1f} 分钟视频，耗时 {elapsed:.1f} 分钟"
    )
    if run.get("status") == "failed":
        return [f"{header}｜补课失败：{run.get('error') or '未知原因'}"]
    if not items:
        return [f"{header}｜群聊和 B 站梗百科都没找到要学的新梗"]
    source = {"group": "群聊", "bilibili": "B站梗百科"}
    lines = [header]
    for item in items:
        origin = source.get(item.get("source"), "")
        tag = f"［{origin}］" if origin else ""
        if item.get("status") == "learned":
            lines.append(f"· {tag}{item.get('term')}：{item.get('meaning') or '已入梗库'}")
        else:
            lines.append(f"· {tag}{item.get('term')}：没学会（{item.get('error') or '证据不足'}）")
    return lines


def learning_delivery_message(payload: dict):
    """OneBot action, target and message for one learning delivery, or None."""
    text = str(payload.get("text") or "").strip()
    target = str(payload.get("groupId") if payload.get("chatType") == "group" else payload.get("userId") or "")
    if not text or not target.isdigit():
        return None
    message = []
    message_id = str(payload.get("messageId") or "")
    if message_id.lstrip("-").isdigit():
        message.append({"type": "reply", "data": {"id": message_id}})
    if payload.get("mentionRequester") and payload.get("chatType") == "group" and str(payload.get("userId") or "").isdigit():
        message.append({"type": "at", "data": {"qq": str(payload["userId"])}})
    message.append({"type": "text", "data": {"text": text}})
    if payload.get("reportImage"):
        image_file = str(payload.get("imageFile") or "")
        if not image_file.startswith("base64://"):
            return None
        message.append({"type": "image", "data": {"file": image_file}})
    if payload.get("chatType") == "group":
        return "send_group_msg", {"group_id": int(target)}, message
    return "send_private_msg", {"user_id": int(target)}, message


@register(
    "astrbot_plugin_longtu_bridge",
    "Sakamoto18",
    "把 AstrBot 的 QQ 消息转发给本项目的独立 QQ Bot 服务",
    "1.9.4",
)
class LongtuQqBridge(Star):
    def __init__(self, context: Context, config: AstrBotConfig):
        super().__init__(context)
        self.config = config
        self.session: aiohttp.ClientSession | None = None
        self.forward_cache: dict[str, tuple[float, str]] = {}
        self.forward_nodes_cache: dict[str, tuple[float, list]] = {}
        self.group_info_cache: dict[str, tuple[float, dict[str, int]]] = {}
        self.media_status_cache: dict[str, float] = {}
        # 静默观察不调用模型，但保留短时间内最近一批图片，支持用户先发图、
        # 再单独 @ 机器人询问“上面这张图”的常见 QQ 使用方式。
        self.recent_image_cache: dict[str, list[dict]] = {}
        self.outbound_image_cache: dict[str, tuple[float, list[str]]] = {}
        # 同一条视频的封面字节，键是去掉签名的地址，重复转发直接命中。
        self.cover_cache: dict[str, tuple[float, bytes]] = {}
        self.video_delivery_cache = VideoDeliveryCache(logger=logger)
        self.report_task: asyncio.Task | None = None
        self.crazy_thursday_task: asyncio.Task | None = None
        self.learning_delivery_task: asyncio.Task | None = None
        self.merchant_alert_task: asyncio.Task | None = None
        self.report_stop = asyncio.Event()
        self.internal_send_runner: web.AppRunner | None = None
        # get_image 熔断状态：连续失败到阈值后在一段时间内直接走下载回退。
        self.get_image_failures = 0
        self.get_image_circuit_until = 0.0

        self.transport_mode = (
            os.getenv('LONGTU_QQ_TRANSPORT_MODE') or self.config.get('transport_mode', 'legacy')
        ).strip()
        if self.transport_mode not in ('legacy', 'adapter'):
            raise ValueError('transport_mode must be legacy or adapter')
        if self.transport_mode == 'adapter':
            from .adapter_bridge import AdapterBridge
            # Bind descriptors against this instance: all caches and scheduled
            # jobs remain owned by the single registered Bridge.
            for name, member in vars(AdapterBridge).items():
                if name.startswith('__') or name in {
                    'on_qq_message', 'rescue_pure_mention_before_default_llm',
                    'initialize', 'terminate',
                }:
                    continue
                if isinstance(member, (staticmethod, classmethod)) or callable(member):
                    setattr(self, name, member.__get__(self, AdapterBridge))
        logger.info(f'QQ Bridge transport mode: {self.transport_mode}')

    async def initialize(self):
        if self.config.get('official_trial_enabled', False):
            from .official_gateway import install_gateway_capture
            install_gateway_capture(str(self.config.get('official_trial_appid') or ''),
                                    'data/longtu-official-raw', logger)
        timeout_seconds = max(
            10,
            int(self.config.get("request_timeout_seconds", 190)),
        )
        self.session = aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=timeout_seconds),
        )
        await self._start_internal_send_server()
        if self._daily_report_enabled():
            self.report_task = asyncio.create_task(
                self._daily_usage_report_loop(),
                name="longtu-daily-usage-report",
            )
        if self._crazy_thursday_enabled():
            self.crazy_thursday_task = asyncio.create_task(
                self._crazy_thursday_loop(),
                name="longtu-crazy-thursday",
            )
        self.learning_delivery_task = asyncio.create_task(
            self._learning_delivery_loop(),
            name="longtu-learning-delivery",
        )
        if self._enabled(self.config.get('merchant_alert_enabled', False), False):
            from .merchant_alert import MerchantMonitor
            self.merchant_alert_task = asyncio.create_task(
                MerchantMonitor(self).run(), name='longtu-merchant-alert',
            )

    def _api_url(self) -> str:
        return (
            os.getenv("LONGTU_QQ_API_URL")
            or self.config.get("api_url")
            or "http://qq-bot:8787/v1/qq/message"
        ).strip()

    def _api_token(self) -> str:
        return (
            os.getenv("LONGTU_QQ_API_TOKEN")
            or self.config.get("api_token")
            or ""
        ).strip()

    async def _start_internal_send_server(self):
        app = web.Application(client_max_size=16 * 1024)
        app.router.add_post('/send-video', self._handle_internal_send_video)
        app.router.add_get('/operations', self._handle_operations)
        self.internal_send_runner = web.AppRunner(app, access_log=None)
        await self.internal_send_runner.setup()
        site = web.TCPSite(
            self.internal_send_runner, os.getenv('LONGTU_QQ_INTERNAL_SEND_HOST', '0.0.0.0'),
            int(os.getenv('LONGTU_QQ_INTERNAL_SEND_PORT', '8790')),
        )
        await site.start()
        logger.info('QQ 主动视频发送内网接口已启动')

    async def _handle_operations(self, request: web.Request):
        expected = self._api_token()
        provided = request.headers.get('Authorization', '').removeprefix('Bearer ').strip()
        if not expected or not hmac.compare_digest(provided, expected):
            return web.json_response({'ok': False, 'error': 'unauthorized'}, status=401)
        return web.json_response({'ok': True, **activity_for(self).status()})

    async def _handle_internal_send_video(self, request: web.Request):
        expected = self._api_token()
        provided = request.headers.get('Authorization', '').removeprefix('Bearer ').strip()
        if not expected or not hmac.compare_digest(provided, expected):
            return web.json_response({'ok': False, 'error': 'unauthorized'}, status=401)
        try:
            body = await request.json()
            group_id = str(body.get('group_id') or '').strip()
            video_url = str(body.get('video_url') or '').strip()
            if not group_id.isdigit() or not video_url.startswith(('http://', 'https://')):
                raise ValueError('group_id 或 video_url 无效')
            platform = self._qq_platform()
            if not platform:
                raise RuntimeError('QQ 平台未连接')
            session = f'{platform.meta().id}:GroupMessage:{group_id}'
            sent = await self.context.send_message(
                session, MessageChain([Comp.Video(file=video_url)]),
            )
            if not sent:
                raise RuntimeError('未找到 QQ 平台实例')
            return web.json_response({'ok': True})
        except Exception as error:
            logger.error(f'QQ 主动视频发送失败：{error}')
            return web.json_response(
                {'ok': False, 'error': str(error)}, status=400,
            )

    async def _react_media_share(self, event: AstrMessageEvent) -> bool:
        """Use QQ's native message reaction instead of sending a visible message."""
        if not self._media_group_enabled(event):
            return False
        message_id = str(
            getattr(getattr(event, "message_obj", None), "message_id", "") or "",
        ).strip()
        bot = getattr(event, "bot", None)
        call_action = getattr(bot, "call_action", None)
        if not message_id or not callable(call_action):
            logger.debug("QQ 原生消息回应不可用：缺少 message_id 或 OneBot bot")
            return False
        emoji_id = str(
            os.getenv("QQ_MEDIA_ACK_EMOJI_ID")
            or self.config.get("media_ack_emoji_id")
            or "128524"
        ).strip()
        if not emoji_id:
            return False
        try:
            numeric_message_id = int(message_id)
        except ValueError:
            numeric_message_id = message_id
        await call_action(
            "set_msg_emoji_like",
            message_id=numeric_message_id,
            emoji_id=emoji_id,
            set=True,
        )
        logger.info(f"媒体已接收回应（非成功）：emoji={emoji_id} message_id={numeric_message_id}")
        return True

    def _media_result_emoji_id(self, event: AstrMessageEvent, success: bool) -> str:
        """成功/失败各对应一个原生表情；会话范围跟解析开关一致。"""
        if not self._media_group_enabled(event):
            return ''
        if success:
            configured = (
                os.getenv("QQ_MEDIA_SUCCESS_EMOJI_ID")
                or self.config.get("media_success_emoji_id")
                or MEDIA_SUCCESS_EMOJI_ID
            )
        else:
            configured = (
                os.getenv("QQ_MEDIA_FAILURE_EMOJI_ID")
                or self.config.get("media_failure_emoji_id")
                or MEDIA_FAILURE_EMOJI_ID
            )
        return str(configured).strip()

    async def _react_media_result(self, event: AstrMessageEvent, success: bool) -> bool:
        """给发分享链接那条消息挂上成功/失败对应的原生表情回应。"""
        emoji_id = self._media_result_emoji_id(event, success)
        if not emoji_id:
            return False
        bot = getattr(event, 'bot', None)
        call_action = getattr(bot, 'call_action', None)
        if not callable(call_action):
            return False
        message_id = str(getattr(getattr(event, 'message_obj', None), 'message_id', '') or '').strip()
        if not message_id:
            logger.debug('媒体结果回应：缺少分享消息 message_id')
            return False
        try:
            numeric_message_id = int(message_id)
        except ValueError:
            numeric_message_id = message_id
        await call_action('set_msg_emoji_like', message_id=numeric_message_id, emoji_id=emoji_id, set=True)
        logger.info(
            f'媒体结果回应：success={success} emoji={emoji_id} message_id={numeric_message_id}',
        )
        return True

    async def _call_video_send(self, bot, action: str, destination: dict, video_url: str):
        """Wait for a real OneBot receipt, with a per-call video timeout."""
        call_action = getattr(bot, 'call_action', None)
        if not callable(call_action):
            raise RuntimeError('QQ Bot API 不支持 call_action')
        # aiocqhttp has no public per-call timeout. Copy its lightweight API
        # wrappers while sharing the live connections and ResultStore. Changing
        # bot._api in place would also change concurrent chat/card requests.
        api = getattr(bot, '_api', None)
        if api is not None and hasattr(api, '_wsr_api'):
            def clone_wrapper(wrapper):
                # AsyncApi.__getattr__ treats even __setstate__ as an API
                # action, so copy.copy() invokes the wrong method. These
                # wrappers only hold a small __dict__ of connection references.
                cloned = object.__new__(type(wrapper))
                cloned.__dict__.update(wrapper.__dict__)
                return cloned
            api = clone_wrapper(api)
            for name in ('_wsr_api', '_http_api'):
                transport = getattr(api, name, None)
                if transport is not None:
                    transport = clone_wrapper(transport)
                    transport._timeout_sec = VIDEO_SEND_TIMEOUT_SECONDS
                    setattr(api, name, transport)
            call_action = api.call_action
        result = await asyncio.wait_for(call_action(
            action, **destination,
            message=[{'type': 'video', 'data': {'file': video_url}}],
            timeout=VIDEO_SEND_TIMEOUT_SECONDS * 1000,
        ), timeout=VIDEO_SEND_TIMEOUT_SECONDS)
        if not isinstance(result, dict):
            raise RuntimeError('QQ 视频接口未返回消息回执')
        if result.get('status') == 'failed' or result.get('retcode', 0) not in (0, None):
            raise RuntimeError('QQ 视频接口返回失败：' + str(
                result.get('wording') or result.get('message') or result.get('retcode')))
        receipt = result.get('data') if isinstance(result.get('data'), dict) else result
        if not receipt.get('message_id'):
            raise RuntimeError('QQ 视频接口未返回消息回执')
        return receipt

    async def _call_video_forward(self, bot, destination: dict, message_id):
        """NapCat returns null only after native forwardMsg reports result=0."""
        try:
            result = await asyncio.wait_for(bot.call_action(
                'forward_group_single_msg', message_id=message_id,
                group_id=str(destination['group_id']),
            ), timeout=30)
        except Exception as error:
            # aiocqhttp raises ActionFailed for an explicit non-zero retcode.
            # A transport timeout is uncertain and must never trigger a resend.
            if getattr(error, 'retcode', None) not in (None, 0):
                raise VideoForwardRejected(str(error)) from error
            raise
        if isinstance(result, dict) and (
            result.get('status') == 'failed' or result.get('retcode', 0) not in (0, None)
        ):
            raise VideoForwardRejected('QQ 原生转发接口明确返回失败')
        receipt = result.get('data', result) if isinstance(result, dict) else result
        # The deployed API returns None; some versions return a message receipt.
        if receipt is not None and not (isinstance(receipt, dict) and receipt.get('message_id')):
            raise RuntimeError('QQ 原生转发接口返回了未知结果')
        return {**(receipt or {}), 'delivery': 'native-forward', 'reused_message_id': message_id}

    async def _send_video_from_backend(
        self,
        event: AstrMessageEvent,
        message: dict,
        *,
        react_result: bool = True,
        send_failure_notice: bool = True,
    ) -> bool:
        """Send one video directly: RespondStage swallows errors after a yield.

        Multi-video shares use this as a fallback after trying one native
        forward record.  In that path reactions and failure notices are sent
        once for the whole bundle by the caller.
        """
        private = event.is_private_chat()
        action = 'send_private_msg' if private else 'send_group_msg'
        destination = ({'user_id': int(event.get_sender_id())} if private
                       else {'group_id': int(event.get_group_id())})
        source_id = str(getattr(getattr(event, 'message_obj', None), 'message_id', '') or '')
        started = time.monotonic()
        logger.info(f'视频发送开始：target={destination} source_message_id={source_id}')
        try:
            video_url = str(message.get('url') or '')
            if not video_url:
                raise RuntimeError('视频地址缺失')
            account = str(getattr(getattr(event, 'message_obj', None), 'self_id', '') or '')
            if callable(getattr(event, 'get_self_id', None)):
                account = str(event.get_self_id() or account)
            if not private and account and message.get('provider') in {
                'bilibili', 'xiaohongshu', 'douyin', 'kuaishou',
            }:
                if not getattr(self, 'video_delivery_cache', None):
                    self.video_delivery_cache = VideoDeliveryCache(logger=logger)
                receipt = await asyncio.wait_for(self.video_delivery_cache.deliver(
                    account, str(message.get('mediaCacheKey') or video_url),
                    lambda: self._call_video_send(event.bot, action, destination, video_url),
                    lambda source: self._call_video_forward(event.bot, destination, source),
                ), timeout=VIDEO_SEND_TIMEOUT_SECONDS)
            else:
                receipt = await self._call_video_send(event.bot, action, destination, video_url)
        except Exception as error:
            timed_out = isinstance(error, asyncio.TimeoutError) or bool(
                re.search(r'timeout|timed out|超时', str(error), re.IGNORECASE))
            logger.warning(
                f'视频发送未成功：target={destination} source_message_id={source_id} '
                f'duration_ms={int((time.monotonic() - started) * 1000)} '
                f'error={type(error).__name__}: {error}',
            )
            if react_result:
                with contextlib.suppress(Exception):
                    await self._react_media_result(event, False)
            # A client-side timeout does not cancel an upload already accepted
            # by QQ. Do not retry blindly or falsely claim it was interrupted.
            notice = ('视频发送等待超时，暂未收到 QQ 成功回执，可能仍在发送。建议点击分享前往平台观看。'
                      if timed_out else '视频发送失败，未收到 QQ 成功回执。请稍后重试，或点击分享前往平台观看。')
            if send_failure_notice:
                try:
                    segments = [{'type': 'text', 'data': {'text': notice}}]
                    if source_id:
                        segments.insert(0, {'type': 'reply', 'data': {'id': source_id}})
                    await asyncio.wait_for(event.bot.call_action(
                        action, **destination, message=segments,
                    ), timeout=15)
                except Exception as notice_error:
                    logger.warning(f'视频发送失败提示也未送达：{notice_error}')
            return False
        logger.info(
            f'视频发送成功：target={destination} source_message_id={source_id} '
            f'message_id={receipt.get("message_id", "")} '
            f'delivery={receipt.get("delivery", "upload")} reused_from={receipt.get("reused_message_id", "")} '
            f'duration_ms={int((time.monotonic() - started) * 1000)}',
        )
        if react_result:
            with contextlib.suppress(Exception):
                await self._react_media_result(event, True)
        return True

    async def _send_video_bundle_from_backend(self, event: AstrMessageEvent, messages: list[dict]) -> bool:
        """Send several videos as one QQ merged-forward record.

        NapCat accepts video components in forward nodes.  If a particular
        OneBot build rejects remote video nodes, the caller falls back to the
        normal per-video upload path, preserving delivery instead of dropping
        the whole share.
        """
        videos = [item for item in messages
                  if isinstance(item, dict) and str(item.get('url') or '').startswith(('http://', 'https://'))]
        if len(videos) < 2:
            return False
        bot = getattr(event, 'bot', None)
        call_action = getattr(bot, 'call_action', None)
        if not callable(call_action):
            return False
        private = event.is_private_chat()
        destination = ({'user_id': int(event.get_sender_id())} if private
                        else {'group_id': int(event.get_group_id())})
        action = 'send_private_forward_msg' if private else 'send_group_forward_msg'
        sender_id = str(event.get_self_id() or '2170902293')
        sender_name = str(getattr(getattr(event, 'message_obj', None), 'self_id', '') or '龙玉涛')
        nodes = [{
            'type': 'node',
            'data': {
                'uin': sender_id,
                'name': sender_name,
                'content': [{'type': 'video', 'data': {'file': str(item['url'])}}],
            },
        } for item in videos]
        try:
            result = await asyncio.wait_for(call_action(
                action, **destination, messages=nodes,
            ), timeout=VIDEO_SEND_TIMEOUT_SECONDS)
            if isinstance(result, dict) and (
                result.get('status') == 'failed' or result.get('retcode', 0) not in (0, None)
            ):
                raise RuntimeError('QQ 多视频合并转发接口返回失败')
            logger.info(
                f'多视频合并转发已发送：target={destination} videos={len(videos)} result={result!r}',
            )
            return True
        except Exception as error:
            logger.warning(
                f'多视频合并转发失败，将逐条发送：target={destination} '
                f'videos={len(videos)} error={error}',
            )
            return False

    def _usage_api_url(self) -> str:
        api_url = self._api_url().rstrip("/")
        if api_url.endswith("/v1/qq/message"):
            return api_url.removesuffix("/v1/qq/message") + "/v1/qq/usage"
        return api_url + "/v1/qq/usage"

    def _learning_api_url(self, path: str) -> str:
        api_url = self._api_url().rstrip("/")
        return api_url.removesuffix("/v1/qq/message") + f"/v1/qq/learning/{path}"

    async def _learning_delivery_loop(self) -> None:
        """Send video-learning results queued by the backend, then report receipts."""
        while not self.report_stop.is_set():
            try:
                await self._deliver_learning_results()
            except asyncio.CancelledError:
                raise
            except Exception as error:
                logger.warning(f"视频学梗投递轮询失败：{error}")
            try:
                await asyncio.wait_for(self.report_stop.wait(), timeout=LEARNING_POLL_SECONDS)
                return
            except asyncio.TimeoutError:
                pass

    async def _deliver_learning_results(self) -> int:
        platform = self._qq_platform()
        bot = getattr(platform, "bot", None) if platform else None
        token = self._api_token()
        if not token or not self.session or self.session.closed:
            return 0
        headers = {"Authorization": f"Bearer {token}"}
        async with self.session.get(
            self._learning_api_url("deliveries"),
            params={"limit": 10, "lease_ms": 60_000},
            headers=headers,
        ) as response:
            if response.status != 200:
                raise RuntimeError(f"学习投递接口返回 HTTP {response.status}")
            body = await response.json(content_type=None)
        sent_count = 0
        for delivery in body.get("deliveries") or []:
            sent, error = False, ""
            official_result = None
            if getattr(self, 'config', {}).get('official_trial_enabled', False):
                from .official_trial import mirror_learning
                official_result = await mirror_learning(self, delivery.get("payload") or {}, delivery_id=str(delivery.get("deliveryId") or ""))
            planned = learning_delivery_message(delivery.get("payload") or {})
            if official_result is not None:
                sent, error = official_result, "" if official_result else "官方投递未确认"
            elif not planned or not bot:
                error = "投递目标无效或 OneBot 未连接"
            else:
                action, destination, message = planned
                try:
                    result = await bot.call_action(action, **destination, message=message)
                    failed = isinstance(result, dict) and (
                        result.get("status") == "failed" or result.get("retcode", 0) not in (0, None)
                    )
                    sent, error = (not failed), ("OneBot 发送失败" if failed else "")
                except Exception as send_error:
                    error = str(send_error)[:300]
            logger.info(
                f"视频学梗投递：kind={delivery.get('kind')} target={planned[1] if planned else '-'} "
                f"sent={sent}{' error=' + error if error else ''}",
            )
            async with self.session.post(
                self._learning_api_url("receipts"),
                json={"delivery_id": delivery.get("deliveryId"), "sent": sent, "error": error},
                headers=headers,
            ) as receipt:
                if receipt.status != 200:
                    logger.warning(f"视频学梗回执失败：HTTP {receipt.status}")
            sent_count += int(sent)
        return sent_count

    def _daily_report_enabled(self) -> bool:
        return self._enabled(self.config.get("daily_usage_report_enabled", True), True)

    def _crazy_thursday_enabled(self) -> bool:
        return self._enabled(
            os.getenv("LONGTU_QQ_CRAZY_THURSDAY_ENABLED")
            or self.config.get("crazy_thursday_enabled", True),
            True,
        )

    @staticmethod
    def _crazy_thursday_times() -> tuple[datetime_time, ...]:
        return tuple(
            datetime_time(hour=hour, minute=minute, tzinfo=REPORT_TIMEZONE)
            for hour, minute in CRAZY_THURSDAY_SLOTS
        )

    async def _generate_crazy_thursday_text(self, target_date, *, group_id: str = "", user_id: str = "system-crazy-thursday", scheduled: bool = False) -> str:
        """Ask Node for one public-library original and keep a local original fallback."""
        payload = {
            "message_type": "group" if group_id else "private",
            "group_id": str(group_id or ""),
            "user_id": str(user_id or "system-crazy-thursday"),
            "text": "",
            "crazy_thursday_request": True,
            "crazy_thursday_scheduled": bool(scheduled),
            "crazy_thursday_date": target_date.isoformat(),
            "crazy_thursday_holiday_context": nearby_holiday_context(target_date),
        }
        try:
            response = await self._request_backend(payload)
            for item in response.get("messages", []):
                if isinstance(item, dict) and item.get("type") == "text":
                    text = str(item.get("text") or "")
                    if text.strip():
                        return text
            raise RuntimeError("没有返回疯狂星期四公开文案原文")
        except Exception as error:
            logger.warning(f"疯狂星期四公开文案获取失败，使用本地原文兜底：{error}")
            return generate_crazy_thursday_copy(target_date, seed=group_id or user_id)

    async def _send_crazy_thursday(self, target_date) -> int:
        platform = self._qq_platform()
        bot = getattr(platform, "bot", None) if platform else None
        if not bot:
            raise RuntimeError("未找到已启用的 aiocqhttp 平台")
        # 定时推送按用户要求覆盖机器人当前加入的全部群；不继承允许群或
        # crazy_thursday_groups 的旧筛选，避免新增群静默漏收。每个时点只
        # 生成一条，再复用给所有群，控制模型调用次数。
        groups = set((await self._group_catalog()).keys())
        if not groups:
            logger.warning("疯狂星期四未发送：没有可用 QQ 群目标")
            return 0
        platform_id = platform.meta().id
        text = await self._generate_crazy_thursday_text(target_date, scheduled=True)
        sent_count = 0
        for group_id in sorted(groups):
            try:
                sent = await self.context.send_message(
                    f"{platform_id}:GroupMessage:{group_id}",
                    MessageChain(chain=[Comp.Plain(text)]),
                )
                if sent:
                    sent_count += 1
                else:
                    logger.warning(f"疯狂星期四发送失败：group={group_id}")
            except Exception as error:
                logger.warning(f"疯狂星期四发送失败：group={group_id} error={error}")
        logger.info(
            f"疯狂星期四已推送：date={target_date} groups={sent_count}/{len(groups)}",
        )
        return sent_count

    async def _dispatch_crazy_thursday(self, target_date) -> None:
        # A missing/disconnected NapCat transport must not suppress official QQ.
        try:
            await self._send_crazy_thursday(target_date)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            logger.error(f'NapCat 疯狂星期四发送失败：{type(error).__name__}')
        if self.config.get('official_trial_enabled', False):
            try:
                from .official_trial import mirror_crazy_thursday
                await mirror_crazy_thursday(self, target_date)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                logger.error(f'官方疯狂星期四发送失败：{type(error).__name__}')

    async def _crazy_thursday_loop(self) -> None:
        while not self.report_stop.is_set():
            now = datetime.now(REPORT_TIMEZONE)
            candidates = []
            for day_offset in range(0, 8):
                day = now.date() + timedelta(days=day_offset)
                if day.weekday() != 3:
                    continue
                candidates.extend(
                    datetime.combine(day, slot)
                    for slot in self._crazy_thursday_times()
                )
            target = next((item for item in candidates if item > now), None)
            if target is None:
                # The loop above always includes the next Thursday, but keep a
                # defensive fallback so a malformed clock never busy-loops.
                target = datetime.combine(
                    now.date() + timedelta(days=7),
                    self._crazy_thursday_times()[0],
                )
            try:
                await asyncio.wait_for(
                    self.report_stop.wait(),
                    timeout=max(1, (target - now).total_seconds()),
                )
                return
            except asyncio.TimeoutError:
                pass
            try:
                await self._dispatch_crazy_thursday(target.date())
            except asyncio.CancelledError:
                raise
            except Exception as error:
                logger.error(f"疯狂星期四生成或发送失败：{error}")

    def _daily_report_time(self) -> datetime_time:
        hour = min(23, max(0, int(self.config.get("daily_usage_report_hour", 9))))
        minute = min(59, max(0, int(self.config.get("daily_usage_report_minute", 0))))
        return datetime_time(hour=hour, minute=minute, tzinfo=REPORT_TIMEZONE)

    def _qq_platform(self):
        platform_manager = getattr(self.context, "platform_manager", None)
        for platform in getattr(platform_manager, "platform_insts", []):
            try:
                if platform.meta().name == "aiocqhttp":
                    return platform
            except Exception:
                continue
        return None

    async def _fetch_usage_report(self, start_at: int, end_at: int) -> dict:
        if not self.session or self.session.closed:
            raise RuntimeError("HTTP 客户端尚未初始化")
        token = self._api_token()
        if not token:
            raise RuntimeError("插件缺少 api_token / LONGTU_QQ_API_TOKEN")
        async with self.session.get(
            self._usage_api_url(),
            params={"start_at": start_at, "end_at": end_at, "all_groups": "true"},
            headers={"Authorization": f"Bearer {token}"},
        ) as response:
            if response.status != 200:
                detail = (await response.text())[:300]
                raise RuntimeError(
                    f"QQ Bot 用量 API 返回 HTTP {response.status}: {detail}",
                )
            body = await response.json(content_type=None)
            if not body.get("ok") or not isinstance(body.get("report"), dict):
                raise RuntimeError("QQ Bot 用量 API 返回格式无效")
            return body

    async def _group_catalog(self) -> dict[str, str]:
        platform = self._qq_platform()
        bot = getattr(platform, "bot", None)
        if not bot:
            return {}
        try:
            groups = await asyncio.wait_for(
                bot.get_group_list(no_cache=False),
                timeout=15,
            )
        except Exception as error:
            logger.warning(f"用量日报无法读取 QQ 群列表：{error}")
            return {}
        allowed_groups = self._allowed_groups()
        catalog = {}
        for group in groups or []:
            group_id = str((group or {}).get("group_id") or "").strip()
            if not group_id or (allowed_groups and group_id not in allowed_groups):
                continue
            catalog[group_id] = str((group or {}).get("group_name") or "").strip()
        return catalog

    async def _group_names(self, group_ids: list[str]) -> dict[str, str]:
        platform = self._qq_platform()
        bot = getattr(platform, "bot", None)
        names = {}
        if getattr(self, 'config', {}).get('official_trial_enabled', False):
            from .official_trial import official_group_names
            names.update(await official_group_names(self, group_ids))
        if not bot:
            return names
        for group_id in group_ids[:20]:
            if not str(group_id).isdigit():
                continue
            try:
                info = await asyncio.wait_for(
                    bot.get_group_info(group_id=int(group_id), no_cache=False),
                    timeout=8,
                )
                name = str((info or {}).get("group_name") or "").strip()
                if name:
                    names[str(group_id)] = name
            except Exception:
                continue
        return names

    async def _group_info(self, group_id: str) -> dict[str, int]:
        """读取并短暂缓存 QQ 群员上限，供大型群策略使用。"""
        normalized_group_id = str(group_id or "").strip()
        if not normalized_group_id.isdigit():
            return {}
        now = time.monotonic()
        cached = self.group_info_cache.get(normalized_group_id)
        if cached and now - cached[0] < GROUP_INFO_CACHE_TTL_SECONDS:
            return dict(cached[1])

        platform = self._qq_platform()
        bot = getattr(platform, "bot", None) if platform else None
        if not bot:
            return {}
        try:
            info = await asyncio.wait_for(
                bot.get_group_info(
                    group_id=int(normalized_group_id),
                    no_cache=False,
                ),
                timeout=8,
            )
        except Exception as error:
            logger.debug(f"读取 QQ 群 {normalized_group_id} 群员上限失败：{error}")
            return {}

        def _nonnegative_int(value):
            try:
                parsed = int(value)
            except (TypeError, ValueError):
                return None
            return parsed if parsed >= 0 else None

        result = {}
        member_count = _nonnegative_int((info or {}).get("member_count"))
        member_limit = _nonnegative_int((info or {}).get("max_member_count"))
        if member_count is not None:
            result["group_member_count"] = member_count
        if member_limit is not None:
            result["group_member_limit"] = member_limit
        self.group_info_cache[normalized_group_id] = (now, result)
        if len(self.group_info_cache) > GROUP_INFO_CACHE_MAX_ENTRIES:
            oldest_group_id = min(
                self.group_info_cache,
                key=lambda key: self.group_info_cache[key][0],
            )
            self.group_info_cache.pop(oldest_group_id, None)
        return dict(result)

    @staticmethod
    def _number(value) -> str:
        return f"{max(0, int(value or 0)):,}"

    @staticmethod
    def _money(value) -> str:
        amount = max(0.0, float(value or 0))
        if amount >= 1:
            return f"¥{amount:,.2f}"
        if amount >= 0.01:
            return f"¥{amount:,.4f}"
        return f"¥{amount:,.6f}"

    async def _format_usage_report(
        self,
        body: dict,
        report_date,
        header_suffix: str = "",
    ) -> str:
        report = body["report"]
        totals = report.get("totals") or {}
        private_usage = report.get("privateUsage") or {}
        groups = report.get("groups") or []
        sources = report.get("sources") or []
        pricing = report.get("pricing") or {}
        jev_pricing = pricing.get("jev") or {}
        catalog = await self._group_catalog()
        group_ids = [str(group.get("groupId") or "") for group in groups]
        missing_name_ids = [group_id for group_id in group_ids if group_id not in catalog]
        names = {
            **catalog,
            **(await self._group_names(missing_name_ids)),
        }
        total_tokens = max(0, int(totals.get("totalTokens") or 0))
        input_tokens = max(0, int(totals.get("inputTokens") or 0))
        cached_input_tokens = max(0, int(totals.get("cachedInputTokens") or 0))
        cache_rate = (
            cached_input_tokens / input_tokens * 100 if input_tokens else 0
        )
        search_calls = max(0, int(totals.get("searchCalls") or 0))
        search_cache_hits = max(0, int(totals.get("searchCacheHits") or 0))
        search_total = search_calls + search_cache_hits
        search_cache_rate = (
            search_cache_hits / search_total * 100 if search_total else 0
        )
        deepseek_cost = float(pricing.get("estimatedCostCny") or 0)
        jev_total_cost = float(jev_pricing.get("jevEstimatedCostCny") or 0)
        search_pricing = pricing.get("search") or {}
        llm_calls = int(totals.get("llmCalls") or 0)
        primary_reply_calls = int(totals.get("primaryReplyCalls") or 0)
        secondary_review_calls = int(totals.get("secondaryReviewCalls") or 0)
        other_llm_calls = max(
            0,
            llm_calls - primary_reply_calls - secondary_review_calls,
        )
        lines = [
            f"【龙玉涛 Bot 日报｜{report_date:%Y-%m-%d}{header_suffix}】",
            (
                f"主模型已计价约 {self._money(deepseek_cost)}｜Jev 已计价约 "
                f"{self._money(jev_total_cost)}｜消息 "
                f"{self._number(totals.get('requests'))}｜主模型调用 "
                f"{self._number(llm_calls)} 次（主回复 "
                f"{self._number(primary_reply_calls)}、复核 "
                f"{self._number(secondary_review_calls)}、其他流程 "
                f"{self._number(other_llm_calls)}）｜主模型 Token "
                f"{self._number(total_tokens)}"
            ),
            (
                f"LLM 输入缓存 {cache_rate:.1f}% "
                f"（{self._number(cached_input_tokens)}/"
                f"{self._number(input_tokens)}）；搜索 API "
                f"{self._number(search_calls)} 次"
                f"（结果缓存 {search_cache_rate:.1f}%）"
            ),
        ]
        lines.extend(model_channel_lines(report))
        lines.extend(commandcode_quota_lines(report))
        lines.append(
            f"Exa 搜索约 {self._money(search_pricing.get('searchEstimatedCostCny'))}｜"
            f"搜索未计价 {int(search_pricing.get('searchUnpricedCalls') or 0)} 次｜"
            f"扣费待确认 {int(search_pricing.get('searchUnknownCalls') or 0)} 次"
        )
        jev_calls = int(jev_pricing.get("jevCalls") or 0)
        jev_input_tokens = int(jev_pricing.get("jevInputTokens") or 0)
        jev_output_tokens = int(jev_pricing.get("jevOutputTokens") or 0)
        jev_total_tokens = int(jev_pricing.get("jevTotalTokens") or 0)
        jev_cost_usd = float(jev_pricing.get("jevEstimatedCostUsd") or 0)
        jev_cost_cny = float(jev_pricing.get("jevEstimatedCostCny") or 0)
        if jev_calls or jev_input_tokens or jev_cost_usd:
            if jev_cost_cny:
                jev_cost = f"约 {self._money(jev_cost_cny)}"
                if jev_cost_usd:
                    jev_cost += f"（${jev_cost_usd:.6f}）"
            elif jev_cost_usd:
                jev_cost = f"${jev_cost_usd:.6f}"
            else:
                jev_cost = "未计价"
            lines.append(
                f"Jev：{self._number(jev_calls)} 次（成功 "
                f"{self._number(jev_pricing.get('jevSucceededCalls'))}、失败 "
                f"{self._number(jev_pricing.get('jevFailedCalls'))}）｜输入 "
                f"{self._number(jev_input_tokens)}、输出 "
                f"{self._number(jev_output_tokens)}、总计 "
                f"{self._number(jev_total_tokens)} token｜费用 {jev_cost}"
            )
            if int(jev_pricing.get("jevUnpricedCalls") or 0) > 0:
                lines.append(
                    f"Jev 费用提醒：{self._number(jev_pricing.get('jevUnpricedCalls'))} 次调用"
                    "缺少可计价输入 Token，已记录但未计费。"
                )
        private_cost = float(private_usage.get("estimatedCostCny") or 0)
        private_llm_calls = int(private_usage.get("llmCalls") or 0)
        private_total_tokens = int(private_usage.get("totalTokens") or 0)
        if private_cost or private_llm_calls or private_total_tokens:
            lines.append(
                f"私聊 / 后台学习 / 未归属群：主模型已计价约 {self._money(private_cost)}｜调用 "
                f"{self._number(private_llm_calls)} 次｜Token "
                f"{self._number(private_total_tokens)}",
            )
        private_channels = channel_call_summary(private_usage)
        if private_channels:
            lines.append(f"私聊 / 后台学习 / 未归属群渠道：{private_channels}")
        private_jev_calls = int(private_usage.get("jevCalls") or 0)
        if private_jev_calls:
            private_jev_cost = float(private_usage.get("jevEstimatedCostCny") or 0)
            lines.append(
                f"私聊 Jev：{self._number(private_jev_calls)} 次｜输入 "
                f"{self._number(private_usage.get('jevInputTokens'))} token｜费用 "
                f"{self._money(private_jev_cost)}",
            )
        skipped_reviews = int(totals.get("skippedSecondaryReviews") or 0)
        if skipped_reviews:
            lines.append(
                f"节流跳过复核 {self._number(skipped_reviews)} 次，约省 "
                f"{self._number(totals.get('estimatedSavedTokens'))} token / "
                f"{self._money(totals.get('estimatedSavedCostCny'))}。",
            )
        if pricing.get("provider") == "deepseek":
            lines.append(
                "费用：未缓存输入 "
                f"{self._money(pricing.get('uncachedInputCostCny'))}｜缓存输入 "
                f"{self._money(pricing.get('cachedInputCostCny'))}｜输出 "
                f"{self._money(pricing.get('outputCostCny'))}（搜索费见上方）",
            )
            if int(pricing.get("unpricedCalls") or 0) > 0:
                lines.append(
                    f"费用提醒：另有 {self._number(pricing.get('unpricedCalls'))} 次调用"
                    f"（{self._number(pricing.get('unpricedTokens'))} token）"
                    "暂无适用单价（含 Go 套餐调用），未计入上述金额。",
                )
        data_available_from = int(report.get("dataAvailableFrom") or 0)
        report_start = int(report.get("startAt") or 0)
        if data_available_from and report_start and data_available_from > report_start:
            available_at = datetime.fromtimestamp(
                data_available_from / 1000,
                tz=REPORT_TIMEZONE,
            )
            lines.append(
                f"统计说明：用量数据库从 {available_at:%Y-%m-%d %H:%M} 开始记录；"
                "更早的消息与 Token 无法补录，本期不是完整自然日。",
            )
        exa_keys = report.get("exaKeys") or {}
        exa_rows = exa_key_lines(exa_keys)
        if exa_rows:
            lines.append(f"Exa key 剩余（{exa_key_header(exa_keys)}）：")
            for index, row in enumerate(exa_rows, 1):
                lines.append(
                    f"{index}. {row['label']}｜{row['status']}｜剩 {row['remaining']}"
                    f"｜{row['detail']}"
                )
            lines.append(exa_key_note(exa_keys))
        lines.extend(catchup_report_lines(report.get("videoLearningCatchup")))
        purpose_rows = (report.get('costBreakdown') or {}).get('items') or []
        if purpose_rows:
            lines.append('全部消费去向（含后台学习，仅汇总已计价费用）：')
            for item in purpose_rows:
                calls = channel_call_summary(item) or f"模型 {self._number(item.get('llmCalls'))} 次"
                lines.append(f"{item.get('label', item.get('id', '其他'))}｜已计价 {self._money(item.get('totalCostCny'))}｜"
                             f"{calls}｜搜索 {self._number(item.get('searchCalls'))} 次｜"
                             f"{self._number(item.get('tokens'))} Token")
        blocked = int(totals.get("blockedLlmCalls") or 0)
        blocked_search = int(totals.get("blockedSearchCalls") or 0)
        if blocked or blocked_search:
            lines.append(
                f"限额拦截：LLM {self._number(blocked)} 次｜搜索 "
                f"{self._number(blocked_search)} 次。",
            )

        if groups:
            lines.append("群排行：")
            for index, group in enumerate(groups[:10], 1):
                group_id = str(group.get("groupId") or "未知")
                label = names.get(group_id)
                display = f"{label}（{group_id}）" if label else group_id
                tokens = int(group.get("totalTokens") or 0)
                group_cost = float(group.get("estimatedCostCny") or 0)
                group_jev_cost = float(group.get("jevEstimatedCostCny") or 0)
                search_calls = int(group.get("searchCalls") or 0)
                group_input_tokens = int(group.get("inputTokens") or 0)
                group_cached_input_tokens = int(group.get("cachedInputTokens") or 0)
                group_llm_cache_rate = (
                    group_cached_input_tokens / group_input_tokens * 100
                    if group_input_tokens else 0
                )
                jev_label = (
                    f"｜Jev {self._number(group.get('jevCalls'))}次"
                    if int(group.get("jevCalls") or 0) else ""
                )
                lines.append(
                    f"{index}. {display}｜主模型已计价 {self._money(group_cost)}｜"
                    f"Jev 已计价 {self._money(group_jev_cost)}｜消息 "
                    f"{self._number(group.get('requests'))}｜"
                    f"主模型调用 {self._number(group.get('llmCalls'))}｜"
                    f"主模型 Token {self._number(tokens)}｜缓存 {group_llm_cache_rate:.1f}%｜"
                    f"搜索 {self._number(search_calls)}{jev_label}",
                )
                group_channels = channel_call_summary(group)
                if group_channels:
                    lines.append(f"  渠道：{group_channels}")
            top_deepseek_cost = float(groups[0].get("estimatedCostCny") or 0)
            top_jev_cost = float(groups[0].get("jevEstimatedCostCny") or 0)
            top_deepseek_share = (
                top_deepseek_cost / deepseek_cost * 100
                if deepseek_cost else 0
            )
            top_jev_share = top_jev_cost / jev_total_cost * 100 if jev_total_cost else 0
            if max(top_deepseek_share, top_jev_share) >= 50:
                lines.append(
                    f"提醒：第一名群占主模型已计价费用 {top_deepseek_share:.1f}%、"
                    f"Jev 费用 {top_jev_share:.1f}%，用量较集中。",
                )
        else:
            lines.append("本期没有群聊上游调用。")

        if catalog:
            tracked_ids = {
                str(group.get("groupId") or "").strip()
                for group in groups
                if str(group.get("groupId") or "").strip() in catalog
            }
            inactive_ids = sorted(set(catalog) - tracked_ids)
            lines.append(
                f"群覆盖：本期活跃 {len(tracked_ids)}/{len(catalog)} 个"
                f"（零消息 {len(inactive_ids)} 个）。",
            )

        active_sources = [source for source in sources if source.get("llmCalls")]
        if active_sources:
            labels = {
                "active-reply-decision": "主动判定",
                "active-value-gate": "主动复核",
                "active-reply": "主动回复",
                "attack-reply": "对线回复",
                "attack-reply-retry": "对线重试",
                "conversation-reply": "普通回复",
                "conversation-reply-review": "回复复核",
                "conversation-summary": "会话摘要",
                "member-memory-summary": "成员摘要",
                "peer-bot-gate": "Bot判定",
                "pure-mention-reply": "纯艾特",
            }
            source_summaries = []
            for item in active_sources[:3]:
                source_input_tokens = int(item.get("inputTokens") or 0)
                source_cached_tokens = int(item.get("cachedInputTokens") or 0)
                source_cache_rate = (
                    source_cached_tokens / source_input_tokens * 100
                    if source_input_tokens else 0
                )
                source_summaries.append(
                    f"{labels.get(str(item.get('source')), item.get('source'))} "
                    f"{self._number(item.get('llmCalls'))}次/"
                    f"{self._number(item.get('totalTokens'))}t/"
                    f"缓存{source_cache_rate:.1f}%"
                )
            summary = "｜".join(source_summaries)
            lines.append(f"主要调用：{summary}")
        return "\n".join(lines)

    async def _send_daily_usage_report(
        self,
        report_date,
        *,
        end_at: datetime | None = None,
        requested_by: str = "",
    ) -> int:
        body, report_text = await self._prepare_usage_report(
            report_date,
            end_at=end_at,
            requested_by=requested_by,
        )
        recipients = [
            str(user_id).strip()
            for user_id in body.get("report_user_ids", [])
            if str(user_id).strip().isdigit()
        ]
        if not recipients:
            logger.warning("每日用量日报未发送：LONGTU_QQ_USAGE_REPORT_USERS 为空")
            return 0
        return await self._send_usage_report(body, report_text, recipients)

    async def _prepare_usage_report(
        self,
        report_date,
        *,
        end_at: datetime | None = None,
        requested_by: str = "",
    ) -> tuple[dict, str]:
        start = datetime.combine(
            report_date,
            datetime_time.min,
            tzinfo=REPORT_TIMEZONE,
        )
        end = end_at or (start + timedelta(days=1))
        body = await self._fetch_usage_report(
            int(start.timestamp() * 1000),
            int(end.timestamp() * 1000),
        )
        admins = {
            str(user_id).strip()
            for user_id in body.get("admin_user_ids", [])
            if str(user_id).strip().isdigit()
        }
        normalized_requester = str(requested_by or "").strip()
        if normalized_requester and normalized_requester not in admins:
            raise PermissionError("只有超级管理员可以查询用量日报")
        header_suffix = ""
        if end_at:
            header_suffix = f"｜截至 {end_at.astimezone(REPORT_TIMEZONE):%H:%M}"
        report_text = await self._format_usage_report(
            body,
            report_date,
            header_suffix,
        )
        return body, report_text

    async def _send_usage_report(self, body: dict, report_text: str, recipients: list[str]) -> int:
        platform = self._qq_platform()
        if not platform:
            raise RuntimeError("未找到已启用的 aiocqhttp 平台")
        try:
            report = body["report"]
            names = await self._group_catalog()
            missing = [str(row["groupId"]) for row in report.get("groups", [])
                       if str(row["groupId"]) not in names]
            names = {**names, **(await self._group_names(missing))}
            pngs = await asyncio.to_thread(render_usage_report, report, names)
            if not pngs:
                raise RuntimeError("日报未生成图片")
            images = [base64.b64encode(png).decode("ascii") for png in pngs]
        except Exception as error:
            logger.warning(f"日报图片生成失败，回退文字：{error}")
            return await self._send_usage_report_text(report_text, recipients)
        delivered = 0
        for recipient in recipients:
            try:
                complete = True
                for encoded in images:
                    sent = await self.context.send_message(
                        f"{platform.meta().id}:FriendMessage:{recipient}",
                        MessageChain(chain=[Comp.Image.fromBase64(encoded)]),
                    )
                    if not sent:
                        complete = False
                        break
                if complete:
                    delivered += 1
                    continue
                logger.warning(f"日报图片未全部送达：{recipient}")
            except Exception as error:
                logger.warning(f"日报图片发送失败：{recipient}：{error}")
            # Some accounts reject image transfer ("rich media transfer
            # failed"); the text report still reaches them.
            try:
                sent = await self.context.send_message(
                    f"{platform.meta().id}:FriendMessage:{recipient}",
                    MessageChain(chain=[Comp.Plain(report_text)]),
                )
                if sent:
                    delivered += 1
                    logger.info(f"日报已改用文字发送：{recipient}")
                else:
                    logger.warning(f"日报文字回退也未送达：{recipient}")
            except Exception as error:
                logger.warning(f"日报文字回退发送失败：{recipient}：{error}")
        logger.info(f"日报已推送给 {delivered}/{len(recipients)} 个收件账号")
        return delivered

    async def _send_usage_report_text(
        self,
        report_text: str,
        recipients: list[str],
    ) -> int:
        platform = self._qq_platform()
        if not platform:
            raise RuntimeError("未找到已启用的 aiocqhttp 平台")
        platform_id = platform.meta().id
        for recipient_id in recipients:
            sent = await self.context.send_message(
                f"{platform_id}:FriendMessage:{recipient_id}",
                MessageChain(chain=[Comp.Plain(report_text)]),
            )
            if not sent:
                logger.warning(f"每日用量日报发送失败：{recipient_id}")
        logger.info(f"每日用量日报已推送给 {len(recipients)} 个收件账号")
        return len(recipients)

    async def _send_requested_usage_report(
        self,
        report_date,
        requested_by: str,
        *,
        end_at: datetime | None = None,
    ) -> int:
        body, report_text = await self._prepare_usage_report(
            report_date,
            end_at=end_at,
            requested_by=requested_by,
        )
        # 指定日期的回捞只发给发令超管，不把群用量和费用暴露给当前群成员，
        # 也不依赖日报收件人列表是否配置。
        return await self._send_usage_report(
            body, report_text, [str(requested_by).strip()],
        )

    async def _send_current_usage_report(self, requested_by: str) -> int:
        now = datetime.now(REPORT_TIMEZONE)
        return await self._send_daily_usage_report(
            now.date(),
            end_at=now + timedelta(milliseconds=1),
            requested_by=requested_by,
        )

    async def _daily_usage_report_loop(self) -> None:
        while not self.report_stop.is_set():
            now = datetime.now(REPORT_TIMEZONE)
            target = datetime.combine(now.date(), self._daily_report_time())
            if target <= now:
                target += timedelta(days=1)
            try:
                await asyncio.wait_for(
                    self.report_stop.wait(),
                    timeout=max(1, (target - now).total_seconds()),
                )
                return
            except asyncio.TimeoutError:
                pass
            try:
                await self._send_daily_usage_report(target.date() - timedelta(days=1))
                if self.config.get('official_trial_enabled', False):
                    from .official_trial import mirror_daily_report
                    await mirror_daily_report(self, target.date() - timedelta(days=1))
            except asyncio.CancelledError:
                raise
            except Exception as error:
                logger.error(f"每日用量日报生成或发送失败：{error}")

    def _allowed_groups(self) -> set[str]:
        configured = (
            os.getenv("LONGTU_QQ_ALLOWED_GROUPS")
            or self.config.get("allowed_groups")
            or ""
        )
        return {
            group_id.strip()
            for group_id in str(configured).split(",")
            if group_id.strip()
        }

    def _group_allowed_providers(self, group_id: str) -> set[str] | None:
        """读取按群的平台白名单；没有配置该群时返回 None。

        格式 `群号:平台|平台,群号:平台`，与 Node 侧
        QQ_MEDIA_GROUP_ALLOWED_PROVIDERS 同一份配置。
        """
        configured = str(
            os.getenv("QQ_MEDIA_GROUP_ALLOWED_PROVIDERS")
            or self.config.get("media_group_allowed_providers")
            or "",
        )
        for entry in configured.split(","):
            separator = entry.find(":")
            if separator <= 0:
                continue
            if entry[:separator].strip() != group_id:
                continue
            providers = {
                item.strip().lower()
                for item in entry[separator + 1:].split("|")
                if item.strip()
            }
            if providers:
                return providers
        return None

    @staticmethod
    def _providers_in_text(text: str) -> set[str]:
        return {
            provider for provider, pattern in MEDIA_PROVIDER_PATTERNS.items()
            if pattern.search(text or "")
        }

    def _media_group_enabled(self, event: AstrMessageEvent, text: str = "") -> bool:
        """Return whether external video-share parsing is enabled for this chat.

        白名单群里按平台判断：只有白名单内的平台才算开启，其余平台和整群
        关闭时一样保持静默、不挂表情。`text` 为空时只做群级判断——此时无法
        分辨平台，白名单群按开启处理，最终由 Node 侧按 provider 裁决。
        """
        if event.is_private_chat():
            return True
        group_id = str(event.get_group_id() or "").strip()
        allowed_providers = self._group_allowed_providers(group_id)
        if allowed_providers is not None:
            if not text:
                return True
            return bool(self._providers_in_text(text) & allowed_providers)
        configured = (
            os.getenv("QQ_MEDIA_EXCLUDED_GROUPS")
            or self.config.get("media_excluded_groups")
            or ""
        )
        excluded_groups = {
            group_id.strip()
            for group_id in str(configured).split(",")
            if group_id.strip()
        }
        return group_id not in excluded_groups

    @staticmethod
    def _enabled(value, default: bool = False) -> bool:
        if value is None or str(value).strip() == "":
            return default
        return str(value).strip().lower() not in {"0", "false", "off", "no"}

    def _group_is_allowed(self, event: AstrMessageEvent) -> bool:
        if event.is_private_chat():
            return True
        allowed_groups = self._allowed_groups()
        return not allowed_groups or event.get_group_id() in allowed_groups

    @staticmethod
    def _is_explicitly_at_bot(event: AstrMessageEvent) -> bool:
        bot_user_id = str(event.get_self_id() or "").strip()
        if not bot_user_id:
            return False
        return any(
            isinstance(component, Comp.At)
            and str(getattr(component, "qq", "") or "").strip() == bot_user_id
            for component in event.get_messages()
        )

    @staticmethod
    def _raw_text(event: AstrMessageEvent, *, preserve_whitespace: bool = False) -> str:
        """读取 WakingCheck 修改前的原始文字，避免斜杠唤醒词被剥掉。"""
        raw_message = getattr(getattr(event, "message_obj", None), "raw_message", None)
        if isinstance(raw_message, dict):
            segments = raw_message.get("message")
            if isinstance(segments, list):
                text_parts = []
                for segment in segments:
                    if not isinstance(segment, dict) or segment.get("type") != "text":
                        continue
                    data = segment.get("data")
                    if isinstance(data, dict):
                        text_parts.append(str(data.get("text") or ""))
                segment_text = "".join(text_parts)
                if segment_text.strip():
                    return segment_text if preserve_whitespace else segment_text.strip()
            raw_text = raw_message.get("raw_message")
            if isinstance(raw_text, str) and raw_text.strip():
                text = re.sub(r"\[CQ:[^\]]+\]", "", raw_text)
                return text if preserve_whitespace else text.strip()
        return ""

    @staticmethod
    def _rich_segments_from_components(components: list) -> list[dict]:
        result = []
        for component in components or []:
            component_type = str(getattr(component, "type", "") or "").lower()
            if component_type == "video" or isinstance(component, getattr(Comp, "Video", ())):
                url = str(getattr(component, "url", "") or getattr(component, "file", "") or "").strip()
                if url.startswith(("http://", "https://")):
                    result.append({"type": "video", "data": {"url": url}})
                continue
            if component_type not in {"json", "xml"} and not isinstance(
                component,
                (Comp.Json, getattr(Comp, "Xml", Comp.Json)),
            ):
                continue
            data = getattr(component, "data", None)
            if isinstance(data, (dict, str)) and len(str(data)) <= 256 * 1024:
                item = {"type": component_type or "json", "data": data}
                if item not in result:
                    result.append(item)
        return result

    @classmethod
    def _rich_segments(
        cls,
        event: AstrMessageEvent,
        extra_components: list | None = None,
    ) -> list[dict]:
        """保留 OneBot json/xml 卡片原文；卡片正文通常不在 Plain 组件里。"""
        raw_message = getattr(getattr(event, "message_obj", None), "raw_message", None)
        segments = raw_message.get("message") if isinstance(raw_message, dict) else None
        result = []
        if isinstance(segments, list):
            for segment in segments:
                if not isinstance(segment, dict) or str(segment.get("type") or "").lower() not in {"json", "xml"}:
                    continue
                data = segment.get("data")
                if not isinstance(data, dict):
                    continue
                # QQ 卡片的真实 jumpurl/qqdocurl 常位于 data/content 的更深层，
                # 不能只保留少数展示字段，否则会把完整地址降级成标题里的“it…”。
                if len(str(data)) <= 256 * 1024:
                    result.append({"type": str(segment.get("type")).lower(), "data": data})
        # AstrBot 4.x often converts OneBot JSON cards into Comp.Json before
        # exposing the event. In that path raw_message can be empty. Quoted
        # messages use the same component path after get_msg backfill.
        for item in cls._rich_segments_from_components([
            *(event.get_messages() or []),
            *(extra_components or []),
        ]):
            if item not in result:
                result.append(item)
        return result[:8]

    @staticmethod
    def _plain_component_text(components: list) -> str:
        """只读取用户实际输入的 Plain 文本，不把 At 的显示昵称算作正文。"""
        return "".join(
            str(getattr(component, "text", "") or "")
            for component in components
            if isinstance(component, Comp.Plain)
        ).strip()

    @classmethod
    def _is_pure_bot_mention(cls, event: AstrMessageEvent) -> bool:
        """只认 OneBot 组件中的纯 At，避免把昵称渲染文字当成正文。"""
        components = event.get_messages()
        reply_component = cls._reply_component(components)
        quoted_chain = getattr(reply_component, "chain", None) or []
        has_image = any(isinstance(component, Comp.Image) for component in components)
        has_forward = bool(
            cls._forward_components(components)
            or cls._forward_components(quoted_chain)
        )
        return bool(
            not str(cls._raw_text(event) or "").strip()
            and not cls._plain_component_text(components)
            and not has_image
            and not has_forward
            and reply_component is None
            and cls._is_explicitly_at_bot(event)
        )

    @classmethod
    def _is_slash_command(cls, event: AstrMessageEvent) -> bool:
        raw_text = cls._raw_text(event)
        return (raw_text or event.message_str or "").lstrip().startswith("/")

    @classmethod
    def _is_allowed_bridge_slash_command(cls, event: AstrMessageEvent) -> bool:
        raw_text = (cls._raw_text(event) or event.message_str or "").strip()
        if raw_text in ("/指令", "/远行商人"):
            return True
        matched = re.match(r"^/([a-z][a-z0-9_-]*)\b", raw_text, re.IGNORECASE)
        return bool(matched and f"/{matched.group(1).lower()}" in ALLOWED_BRIDGE_SLASH_COMMANDS)

    @classmethod
    def _is_usage_report_command(cls, event: AstrMessageEvent) -> bool:
        return cls._usage_report_command_argument(event) is not None

    @classmethod
    def _usage_report_command_argument(cls, event: AstrMessageEvent) -> str | None:
        raw_text = (cls._raw_text(event) or event.message_str or "").strip()
        matched = re.fullmatch(
            r"/usage-report(?:\s+(.*?))?\s*",
            raw_text,
            re.IGNORECASE,
        )
        return None if not matched else str(matched.group(1) or "").strip()

    @classmethod
    def _crazy_thursday_command(cls, event: AstrMessageEvent) -> bool:
        raw_text = (cls._raw_text(event) or event.message_str or "").strip()
        return bool(re.fullmatch(r"/crazy-thursday(?:\s+test)?\s*", raw_text, re.IGNORECASE))

    @classmethod
    def _crazy_thursday_entry_command(cls, event: AstrMessageEvent):
        raw_text = cls._raw_text(event, preserve_whitespace=True) or event.message_str or ""
        return parse_crazy_thursday_entry_command(raw_text)

    @staticmethod
    def _usage_report_period(argument: str, now: datetime | None = None):
        current = now or datetime.now(REPORT_TIMEZONE)
        normalized = str(argument or "").strip()
        if not normalized:
            return current.date(), current + timedelta(milliseconds=1)
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", normalized):
            raise ValueError(
                "日期格式无效，请使用 /usage-report YYYY-MM-DD（例如 /usage-report 2026-08-30）。",
            )
        try:
            report_date = datetime.strptime(normalized, "%Y-%m-%d").date()
        except ValueError as error:
            raise ValueError("日期无效，请检查月份和日期。") from error
        if report_date > current.date():
            raise ValueError("不能查询未来日期。")
        end_at = (
            current + timedelta(milliseconds=1)
            if report_date == current.date()
            else None
        )
        return report_date, end_at

    def _ignore_slash_commands(self) -> bool:
        configured = (
            os.getenv("LONGTU_QQ_IGNORE_SLASH_COMMANDS")
            if os.getenv("LONGTU_QQ_IGNORE_SLASH_COMMANDS") is not None
            else self.config.get("ignore_slash_commands", True)
        )
        return self._enabled(configured, True)

    def _should_reply(self, event: AstrMessageEvent) -> bool:
        # 斜杠命令是 Bridge 的硬白名单，不受旧配置开关影响：图库管理命令、
        # 人格训练命令与超管 /stop 可以继续进入本项目，其余命令必须在这里停止。
        if self._is_slash_command(event):
            return self._is_allowed_bridge_slash_command(event)
        if event.is_private_chat():
            return True
        if not self._group_is_allowed(event):
            return False
        # 分享卡/平台短链需要主动送入媒体解析链路；Node 侧只返回视频或
        # 静默，不会因为普通卡片触发 LLM。这样群友无需额外 @ 机器人。
        if self._rich_segments(event) or MEDIA_SHARE_PATTERN.search(
            self._raw_text(event) or event.message_str or "",
        ):
            return True
        normalized_text = event.message_str.strip().lower()
        ignored_commands = (
            os.getenv("LONGTU_QQ_IGNORED_WAKE_COMMANDS")
            or self.config.get("ignored_wake_commands")
            or "/w"
        )
        ignored = {
            command.strip().lower()
            for command in str(ignored_commands).split(",")
            if command.strip()
        }
        if normalized_text in ignored:
            return False
        reply_only_when_at = self._enabled(
            os.getenv("LONGTU_QQ_REPLY_ONLY_WHEN_AT")
            if os.getenv("LONGTU_QQ_REPLY_ONLY_WHEN_AT") is not None
            else self.config.get("reply_only_when_at", True),
            True,
        )
        if reply_only_when_at:
            return self._is_explicitly_at_bot(event)
        reply_only_when_waked = bool(
            self.config.get("reply_only_when_waked", True),
        )
        return not reply_only_when_waked or event.is_at_or_wake_command

    def _should_observe(self, event: AstrMessageEvent) -> bool:
        if event.is_private_chat() or not self._group_is_allowed(event):
            return False
        if self._is_slash_command(event):
            return False
        configured = os.getenv("LONGTU_QQ_OBSERVE_GROUP_MESSAGES")
        if configured is None:
            configured = self.config.get("observe_group_messages", True)
        return self._enabled(configured, True)

    @classmethod
    def _text_for_backend(
        cls,
        event: AstrMessageEvent,
        text: str,
        *,
        should_reply: bool,
        has_image: bool,
        has_forward: bool,
    ) -> str:
        normalized = str(text or "").strip()
        if normalized or has_image or has_forward or not should_reply:
            return normalized
        if cls._is_explicitly_at_bot(event):
            return PURE_BOT_MENTION_TEXT
        return ""

    @staticmethod
    def _quoted_text(components: list) -> str:
        reply_parts = []
        plain_parts = []
        for component in components:
            if isinstance(component, Comp.Reply):
                message_str = str(getattr(component, "message_str", "") or "").strip()
                if message_str:
                    reply_parts.append(message_str)
            if isinstance(component, Comp.Plain):
                text = str(getattr(component, "text", "") or "").strip()
                if text:
                    plain_parts.append(text)
        # 回捞成功时 Plain 组件能保留每一层正文；适配器未提供 chain 时，
        # 再退回 Reply.message_str，避免引用文本完全丢失。
        return " ".join(plain_parts or reply_parts).strip()

    @staticmethod
    def _mentions(components: list) -> list[dict]:
        mentions = []
        seen = set()
        for component in components:
            if not isinstance(component, Comp.At):
                continue
            user_id = str(getattr(component, "qq", "") or "").strip()
            if not user_id or user_id.lower() == "all" or user_id in seen:
                continue
            seen.add(user_id)
            mentions.append({
                "user_id": user_id,
                "name": str(getattr(component, "name", "") or "").strip(),
            })
        return mentions

    @classmethod
    def _reply_prefix(cls, event: AstrMessageEvent, components: list) -> list:
        """群聊回复引用原消息；不把原消息里的第三方 @ 转发到回复。

        一条消息可能同时 @ 机器人和另一个群友/Bot。原先这里把除发送者
        与机器人的所有 At 都复制到回复前缀，导致机器人回复看起来像是在
        主动艾特被提问者指定的另一方。QQ 的 Reply 已经保留了原消息关系；
        只有用户明确 @ 本机器人时，才补 @ 发言者以便在群里明确送达。
        """
        if event.is_private_chat():
            return []

        prefix = []
        message_id = str(
            getattr(getattr(event, "message_obj", None), "message_id", "") or "",
        ).strip()
        if message_id:
            prefix.append(Comp.Reply(id=message_id))

        sender_id = str(event.get_sender_id() or "").strip()
        # 只 @ 当前发言者。原消息中其他 At（包括另一个 Bot）是输入关系，
        # 不是本轮回复对象，不能被复制到回复里。
        if cls._is_explicitly_at_bot(event) and sender_id:
            prefix.append(Comp.At(
                qq=sender_id,
                name=str(event.get_sender_name() or "").strip(),
            ))
            prefix.append(Comp.Plain(" "))
        return prefix

    @staticmethod
    def _reply_component(components: list):
        for component in components:
            if isinstance(component, Comp.Reply):
                return component
        return None

    @staticmethod
    def _forward_components(components: list) -> list:
        result = [component for component in components if isinstance(component, Comp.Forward)]
        for component in components:
            if isinstance(component, (Comp.Json, getattr(Comp, "Xml", Comp.Json))):
                ref = forward_reference({'type': 'json', 'data': getattr(component, 'data', None)})
                if ref and ref.get('id'):
                    result.append(Comp.Forward(id=ref['id']))
        return result

    @staticmethod
    def _components_from_raw_message(segments) -> list:
        """把 OneBot get_msg 返回的原始消息段转换成 AstrBot 组件。"""
        if not isinstance(segments, list):
            return []
        components = []
        for segment in segments:
            if not isinstance(segment, dict):
                continue
            segment_type = str(segment.get("type") or "").lower()
            data = segment.get("data") if isinstance(segment.get("data"), dict) else {}
            if segment_type == "forward":
                forward_id = str(
                    data.get("id") or data.get("message_id") or "",
                ).strip()
                if forward_id:
                    components.append(Comp.Forward(id=forward_id))
            elif segment_type == "reply":
                reply_id = str(
                    data.get("id") or data.get("message_id") or "",
                ).strip()
                if reply_id:
                    components.append(Comp.Reply(id=reply_id))
            elif segment_type == "image":
                reference = str(
                    data.get("url") or data.get("file") or data.get("file_id") or "",
                ).strip()
                if reference:
                    image = Comp.Image(file=reference)
                    # AstrBot 的 Image 组件通常不会暴露 OneBot 的 sub_type。
                    # 暂存到组件上，后续只过滤我们发出的 QQ 龙图表情
                    #（sub_type=1），普通分享卡/总结图仍可被视觉模型读取。
                    for attribute, value in (
                        ("_longtu_image_sub_type", data.get("sub_type")),
                        ("_longtu_image_summary", data.get("summary")),
                    ):
                        if value is None or value == "":
                            continue
                        try:
                            setattr(image, attribute, value)
                        except Exception:
                            # 某些 AstrBot 版本的组件模型禁止动态字段；
                            # _quoted_message_chain 还会把原始 sub_type
                            # 写到 Reply 上作为兜底。
                            pass
                    components.append(image)
            elif segment_type == "text":
                text = str(data.get("text") or "")
                if text:
                    components.append(Comp.Plain(text))
            elif segment_type in {"json", "xml"}:
                card = data.get("data") or data.get("content") or data
                try:
                    components.append(Comp.Json(card if isinstance(card, dict) else str(card)))
                except Exception:
                    logger.debug("引用卡片组件转换失败")
        return components

    async def _quoted_message_chain(
        self,
        event: AstrMessageEvent,
        reply_component,
        chain: list,
        depth: int = 0,
    ) -> list:
        """引用链被适配器压缩成占位符时，从 OneBot 回捞完整消息段。"""
        current_chain = list(chain or [])
        if depth >= MAX_QUOTED_REPLY_DEPTH:
            return current_chain
        expanded_current_chain = []
        for component in current_chain:
            if isinstance(component, Comp.Reply):
                expanded_current_chain.extend(await self._quoted_message_chain(
                    event,
                    component,
                    getattr(component, "chain", None) or [],
                    depth + 1,
                ))
            else:
                expanded_current_chain.append(component)
        current_chain = expanded_current_chain
        has_rich_content = any(
            isinstance(component, (Comp.Forward, Comp.Image))
            for component in current_chain
        )
        existing_user_id, existing_name = self._quoted_author(reply_component)
        bot_user_id = str(event.get_self_id() or "").strip()
        # 机器人自己的引用可能已经带有图片和作者，适配器却丢掉了
        # OneBot image.sub_type。此时仍回捞一次 get_msg，才能区分龙图
        # 表情（sub_type=1）与需要解释的普通分享卡。
        needs_bot_image_metadata = bool(
            bot_user_id
            and existing_user_id == bot_user_id
            and any(isinstance(component, Comp.Image) for component in current_chain)
        )
        reply_id = str(getattr(reply_component, "id", "") or "").strip()
        if reply_id:
            ids = getattr(event, '_longtu_learning_quote_ids', None)
            if ids is None:
                event._longtu_learning_quote_ids = ids = []
            if reply_id not in ids and len(ids) < 12:
                ids.append(reply_id)
        bot = getattr(event, "bot", None)
        if (
            not reply_id
            or (
                has_rich_content
                and (existing_user_id or existing_name)
                and not needs_bot_image_metadata
            )
            or not bot
            or not callable(getattr(bot, "call_action", None))
        ):
            return current_chain
        routing_params = {}
        self_id = str(getattr(event.message_obj, "self_id", "") or "").strip()
        if self_id:
            routing_params["self_id"] = self_id
        try:
            result = await asyncio.wait_for(
                bot.call_action(
                    action="get_msg",
                    message_id=reply_id,
                    **routing_params,
                ),
                timeout=15,
            )
        except Exception as error:
            logger.debug(f"引用消息 {reply_id} 回捞失败：{type(error).__name__}")
            return current_chain
        action_data = result.get("data") if isinstance(result, dict) else None
        if not isinstance(action_data, dict):
            action_data = result if isinstance(result, dict) else {}
        sender = action_data.get("sender")
        if isinstance(sender, dict):
            fetched_user_id = str(
                sender.get("user_id")
                or sender.get("userid")
                or sender.get("sender_id")
                or ""
            ).strip()
            fetched_name = str(
                sender.get("nickname")
                or sender.get("name")
                or sender.get("card")
                or ""
            ).strip()
            # AstrBot 不同适配器版本暴露的 Reply 字段不一致；把 OneBot
            # get_msg 回捞到的作者暂存到组件上，后续统一由 _quoted_author 读取。
            for attribute, value in (
                ("_longtu_quoted_user_id", fetched_user_id),
                ("_longtu_quoted_sender_name", fetched_name),
            ):
                if value:
                    try:
                        setattr(reply_component, attribute, value)
                    except Exception:
                        pass
        raw_segments = action_data.get("message")
        fetched_chain = self._components_from_raw_message(raw_segments)
        if fetched_chain:
            expanded_chain = []
            for component in fetched_chain:
                if isinstance(component, Comp.Reply):
                    nested_chain = await self._quoted_message_chain(
                        event,
                        component,
                        getattr(component, "chain", None) or [],
                        depth + 1,
                    )
                    expanded_chain.extend(nested_chain)
                else:
                    expanded_chain.append(component)
            logger.info(
                f"已从 OneBot 回捞引用消息 {reply_id} 的完整组件，"
                f"其中图片 {sum(isinstance(item, Comp.Image) for item in expanded_chain)} 张、"
                f"转发 {sum(isinstance(item, Comp.Forward) for item in expanded_chain)} 条、"
                f"引用深度不超过 {MAX_QUOTED_REPLY_DEPTH} 层",
            )
            # 动态字段在部分 AstrBot 版本上可能被组件模型拒绝。保留一份
            # 与图片顺序对应的原始 sub_type，供 _quoted_visual_chain 过滤
            # QQ 龙图表情而不误删普通机器人图片。
            quoted_image_sub_types = []
            for segment in raw_segments if isinstance(raw_segments, list) else []:
                if not isinstance(segment, dict) or str(segment.get("type") or "").lower() != "image":
                    continue
                data = segment.get("data") if isinstance(segment.get("data"), dict) else {}
                quoted_image_sub_types.append(str(data.get("sub_type") or "0"))
            try:
                setattr(reply_component, "_longtu_quoted_image_sub_types", quoted_image_sub_types)
            except Exception:
                pass
            # get_msg 是该层引用的权威消息体；不用适配器已有的精简 chain 与
            # 回捞结果拼接，否则同一句正文或同一张图可能被重复送入模型。
            return expanded_chain
        return current_chain

    @staticmethod
    def _recent_image_cache_key(event: AstrMessageEvent) -> str:
        if event.is_private_chat():
            return f"private:{event.get_sender_id()}"
        return f"group:{event.get_group_id()}"

    def _cache_recent_images(
        self,
        event: AstrMessageEvent,
        images: list[str],
    ) -> None:
        if not images:
            return
        selected = []
        total_characters = 0
        for image in images:
            normalized = str(image or "").strip()
            if not normalized or not re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", normalized):
                continue
            if total_characters + len(normalized) > RECENT_IMAGE_CACHE_MAX_BASE64_CHARACTERS:
                break
            selected.append(normalized)
            total_characters += len(normalized)
            if len(selected) >= MAX_IMAGE_COMPONENTS:
                break
        if not selected:
            return
        key = self._recent_image_cache_key(event)
        now = time.monotonic()
        rows = getattr(self, "recent_image_cache", {}).get(key, [])
        mid = str(event.message_obj.message_id or "")
        rows = [row for row in rows if now - row["created_at"] <= 120 and row["message_id"] != mid]
        rows.append({"created_at": now, "message_id": mid,
                     "user_id": str(event.get_sender_id()), "sender_name": event.get_sender_name(),
                     "text": str(event.message_str or "[图片]")[:800], "images": selected})
        if not hasattr(self, "recent_image_cache"):
            self.recent_image_cache = {}
        rows = rows[-12:]
        while len(rows) > 1 and sum(len(image) for row in rows for image in row["images"]) > RECENT_IMAGE_CACHE_MAX_BASE64_CHARACTERS:
            rows.pop(0)
        self.recent_image_cache[key] = rows
        while len(self.recent_image_cache) > RECENT_IMAGE_CACHE_MAX_ENTRIES:
            self.recent_image_cache.pop(next(iter(self.recent_image_cache)))

    def _recent_image_candidates(self, event) -> dict:
        rows = [row for row in getattr(self, "recent_image_cache", {}).get(self._recent_image_cache_key(event), [])
                if 0 <= time.monotonic() - row["created_at"] <= 120
                and row["message_id"] != str(event.message_obj.message_id or "")]
        own = next((row for row in reversed(rows) if row["user_id"] == str(event.get_sender_id())), None)
        other = next((row for row in reversed(rows) if row["user_id"] != str(event.get_sender_id())), None)
        selected = [row for row in (own, other) if row]
        images, total = [], 0
        for row in selected:
            for image in row["images"]:
                if total + len(image) <= 8 * 1024 * 1024:
                    images.append({"message_id": row["message_id"], "base64": image})
                    total += len(image)
        return {"group_id": event.get_group_id(),
                "messages": [{key: row[key] for key in ("message_id", "user_id", "sender_name", "text")} for row in selected],
                "images": images}

    def _remember_outbound_image(
        self,
        event: AstrMessageEvent,
        result: dict,
        base64_image: str,
    ) -> None:
        """Keep a regular bot-generated card briefly available for quote recovery."""
        normalized = str(base64_image or '').strip()
        if not normalized or not re.fullmatch(r'[A-Za-z0-9+/]+={0,2}', normalized):
            return
        if len(normalized) > OUTBOUND_IMAGE_MAX_BASE64_CHARACTERS:
            logger.warning('机器人生成图片过大，不写入引用回捞缓存')
            return
        receipt = result.get('data') if isinstance(result, dict) and isinstance(result.get('data'), dict) else result
        message_id = str(receipt.get('message_id') or '').strip() if isinstance(receipt, dict) else ''
        if not message_id:
            return
        now = time.monotonic()
        self.outbound_image_cache[message_id] = (now, [normalized])
        for cache in (self.outbound_image_cache,):
            expired = [
                key for key, (created_at, _images) in cache.items()
                if now - created_at > OUTBOUND_IMAGE_CACHE_TTL_SECONDS
            ]
            for key in expired:
                cache.pop(key, None)
        def total_characters(cache):
            return sum(
                sum(len(image) for image in images)
                for _created_at, images in cache.values()
            )

        while (
            len(self.outbound_image_cache) > OUTBOUND_IMAGE_CACHE_MAX_ENTRIES
            or total_characters(self.outbound_image_cache)
            > OUTBOUND_IMAGE_CACHE_MAX_TOTAL_BASE64_CHARACTERS
        ):
            oldest = min(self.outbound_image_cache, key=lambda key: self.outbound_image_cache[key][0])
            self.outbound_image_cache.pop(oldest, None)

    def _outbound_images_for_quote(self, reply_component) -> list[str]:
        message_id = str(getattr(reply_component, 'id', '') or '').strip()
        cached = getattr(self, 'outbound_image_cache', {}).get(message_id)
        if not cached:
            return []
        created_at, images = cached
        if time.monotonic() - created_at > OUTBOUND_IMAGE_CACHE_TTL_SECONDS:
            getattr(self, 'outbound_image_cache', {}).pop(message_id, None)
            return []
        return list(images)

    @staticmethod
    def _compact_forward_value(value, limit: int) -> str:
        return " ".join(str(value or "").split()).strip()[:limit]

    @classmethod
    def _format_forward_segments(
        cls,
        segments,
        depth: int,
        budget: dict,
    ) -> str:
        if isinstance(segments, str):
            return cls._compact_forward_value(
                segments,
                MAX_FORWARD_NODE_CHARACTERS,
            )
        if not isinstance(segments, list):
            return ""

        parts = []
        placeholders = {
            "image": "[图片]",
            "mface": "[表情]",
            "face": "[表情]",
            "record": "[语音]",
            "video": "[视频]",
            "file": "[文件]",
            "json": "[卡片消息]",
            "xml": "[卡片消息]",
            "reply": "[引用消息]",
        }
        for segment in segments:
            if isinstance(segment, str):
                text = cls._compact_forward_value(segment, MAX_FORWARD_NODE_CHARACTERS)
                if text:
                    parts.append(text)
                continue
            if not isinstance(segment, dict):
                continue
            segment_type = str(segment.get("type") or "").lower()
            data = segment.get("data") if isinstance(segment.get("data"), dict) else {}
            ref = forward_reference(segment)
            if ref is not None:
                segment_type, data = "forward", ref
            if segment_type == "text":
                text = cls._compact_forward_value(
                    data.get("text"),
                    MAX_FORWARD_NODE_CHARACTERS,
                )
                if text:
                    parts.append(text)
            elif segment_type == "at":
                name = cls._compact_forward_value(data.get("name"), 40)
                parts.append(f"@{name}" if name else "@某人")
            elif segment_type == "forward":
                nested = data.get("content")
                if depth >= MAX_FORWARD_DEPTH or not isinstance(nested, list):
                    reason = data.get('_longtu_forward_error') or '超过递归深度或未返回可读取节点'
                    parts.append(f"[嵌套合并转发未读取：{reason}]")
                    continue
                nested_text = cls._format_forward_nodes(
                    nested,
                    depth + 1,
                    budget,
                )
                parts.append(
                    f"[嵌套合并转发：{nested_text.replace(chr(10), ' / ')}]"
                    if nested_text
                    else f"[嵌套合并转发未读取：{data.get('_longtu_forward_error') or '空记录或超过消息条数上限'}]"
                )
            elif segment_type in {"node", "nodes"}:
                nested = data.get("content") or data.get("message") or data.get("messages")
                nested_text = cls._format_forward_nodes(
                    [segment] if segment_type == "node" else (nested if isinstance(nested, list) else []),
                    depth + 1,
                    budget,
                )
                if nested_text:
                    parts.append(nested_text.replace("\n", " / "))
            elif segment_type in placeholders:
                placeholder = placeholders[segment_type]
                if segment_type == "image":
                    budget["images"] = budget.get("images", 0) + 1
                    image_index = data.get("_longtu_image_index", budget["images"])
                    placeholder = (
                        f"[图片#{image_index}]" if image_index
                        else f"[图片未读取：{data.get('_longtu_image_error', '下载失败')}]"
                    )
                parts.append(placeholder)
            else:
                summary = cls._compact_forward_value(
                    data.get("summary") or data.get("text"),
                    80,
                )
                if summary:
                    parts.append(summary)

            if sum(len(part) for part in parts) >= MAX_FORWARD_NODE_CHARACTERS:
                break

        return " ".join(parts).strip()[:MAX_FORWARD_NODE_CHARACTERS]

    @classmethod
    def _format_forward_nodes(
        cls,
        nodes,
        depth: int = 0,
        budget: dict | None = None,
    ) -> str:
        if not isinstance(nodes, list) or depth > MAX_FORWARD_DEPTH:
            return ""
        if budget is None:
            budget = {"nodes": 0, "truncated": False, "images": 0}
        lines = []
        for node in nodes:
            if budget["nodes"] >= MAX_FORWARD_NODES:
                budget["truncated"] = True
                break
            if not isinstance(node, dict):
                continue

            budget["nodes"] += 1
            if str(node.get("type") or "").lower() == "node":
                node_data = node.get("data") if isinstance(node.get("data"), dict) else {}
                name = node_data.get("nickname") or node_data.get("name")
                segments = (
                    node_data.get("message")
                    or node_data.get("content")
                    or []
                )
            else:
                sender = node.get("sender") if isinstance(node.get("sender"), dict) else {}
                name = (
                    sender.get("card")
                    or sender.get("nickname")
                    or node.get("nickname")
                    or node.get("name")
                )
                segments = node.get("message") or node.get("content") or []

            display_name = cls._compact_forward_value(name, 40) or "未知成员"
            content = cls._format_forward_segments(segments, depth, budget)
            lines.append(f"{display_name}：{content or '[非文本消息]'}")

        if depth == 0 and budget.get("truncated"):
            lines.append(f"（仅展开前 {MAX_FORWARD_NODES} 条消息）")
        formatted = "\n".join(lines)
        if len(formatted) > MAX_FORWARD_CHARACTERS:
            formatted = formatted[:MAX_FORWARD_CHARACTERS].rstrip()
            formatted += "\n（转发内容过长，已截断）"
        return formatted

    @staticmethod
    def _normalize_forward_image_base64(value: object) -> str:
        normalized = str(value or "").strip()
        if normalized.startswith("base64://"):
            normalized = normalized.removeprefix("base64://")
        match = re.match(
            r"^data:image/[a-z0-9.+-]+;base64,(.+)$",
            normalized,
            re.IGNORECASE,
        )
        if match:
            normalized = match.group(1)
        if len(normalized) > (MAX_FORWARD_IMAGE_BYTES * 4 // 3 + 4):
            return ""
        return normalized if re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", normalized) else ""

    async def _download_forward_image(self, value: object) -> str:
        reference = str(value or "").strip()
        if not reference:
            return ""
        inline = self._normalize_forward_image_base64(reference)
        if inline:
            return inline
        if reference.startswith(("http://", "https://")):
            if not self.session or self.session.closed:
                return ""
            try:
                async with self.session.get(
                    signed_url(reference),
                    timeout=aiohttp.ClientTimeout(total=20),
                ) as response:
                    if response.status != 200:
                        return ""
                    if response.content_length and response.content_length > MAX_FORWARD_IMAGE_BYTES:
                        logger.warning("合并转发图片超过 32 MiB，已跳过")
                        return ""
                    # StreamReader.read(n) 只保证返回当前可用的数据，并不会等到
                    # n 字节或 EOF。以前只读一次经常拿到 16 KiB 的半张 JPEG。
                    body = bytearray()
                    async for chunk in response.content.iter_chunked(64 * 1024):
                        body.extend(chunk)
                        if len(body) > MAX_FORWARD_IMAGE_BYTES:
                            logger.warning("合并转发图片超过 32 MiB，已跳过")
                            return ""
                    return base64.b64encode(body).decode("ascii")
            except Exception as error:
                logger.warning(f"合并转发图片下载失败：{type(error).__name__}")
                return ""
        if not os.path.isfile(reference):
            return ""

        def read_local_file() -> bytes:
            with open(reference, "rb") as stream:
                return stream.read(MAX_FORWARD_IMAGE_BYTES + 1)

        try:
            body = await asyncio.to_thread(read_local_file)
        except Exception:
            return ""
        if len(body) > MAX_FORWARD_IMAGE_BYTES:
            logger.warning("合并转发图片超过 32 MiB，已跳过")
            return ""
        return base64.b64encode(body).decode("ascii")

    def _get_image_circuit_open(self) -> bool:
        """连续失败后短暂跳过 get_image，避免每张图重复等满超时。"""
        if self.get_image_failures < GET_IMAGE_FAILURE_THRESHOLD:
            return False
        if time.monotonic() >= self.get_image_circuit_until:
            # 冷却结束，放一次探测请求决定是否恢复。
            self.get_image_failures = 0
            return False
        return True

    def _note_get_image_failure(self, error: BaseException) -> None:
        self.get_image_failures += 1
        if self.get_image_failures == GET_IMAGE_FAILURE_THRESHOLD:
            self.get_image_circuit_until = (
                time.monotonic() + GET_IMAGE_CIRCUIT_RESET_SECONDS
            )
            logger.warning(
                f"NapCat get_image 连续 {self.get_image_failures} 次失败"
                f"（{type(error).__name__}），"
                f"接下来 {GET_IMAGE_CIRCUIT_RESET_SECONDS} 秒改用直接下载取图",
            )
        else:
            logger.debug(
                f"合并转发原图 API 读取失败，回退直接下载：{type(error).__name__}",
            )

    async def _forward_image_base64(
        self,
        event: AstrMessageEvent,
        data: dict,
    ) -> str:
        # 合并转发里的 url/file 有时只是 QQ 生成的低清预览。只要存在
        # file/file_id，优先调用 get_image 让 NapCat 返回原图；API 失败后
        # 再回退到直接下载，兼容没有 file_id 的旧格式。
        file_ref = str(data.get("file_id") or data.get("file") or "").strip()
        bot = getattr(event, "bot", None)
        routing_params = {}
        self_id = str(getattr(event.message_obj, "self_id", "") or "").strip()
        if self_id:
            routing_params["self_id"] = self_id
        candidates = []

        async def collect(value: object) -> None:
            image = await self._download_forward_image(value)
            if image:
                candidates.append(image)

        # 原消息的 CDN URL 通常就是原图。完整读取成功后无需逐张等待
        # 不可用的 get_image；过期时再由 API 提供有效地址。
        await collect(data.get("url"))
        expected_size = int(data.get("file_size") or 0) if str(data.get("file_size") or "0").isdigit() else 0
        if candidates and (not expected_size or len(base64.b64decode(candidates[0])) >= expected_size):
            return candidates[0]

        if (file_ref
                and not file_ref.startswith(("http://", "https://", "base64://", "data:"))
                and bot
                and callable(getattr(bot, "call_action", None))
                and not self._get_image_circuit_open()):
            try:
                result = await asyncio.wait_for(
                    bot.call_action(
                        action="get_image",
                        file=file_ref,
                        **routing_params,
                    ),
                    timeout=GET_IMAGE_TIMEOUT_SECONDS,
                )
            except Exception as error:
                self._note_get_image_failure(error)
            else:
                self.get_image_failures = 0
                if isinstance(result, dict):
                    result = result.get("data") if isinstance(result.get("data"), dict) else result
                    for key in ("base64", "file", "url"):
                        await collect(result.get(key))

        # NapCat/OneBot 也可能直接给 URL 或内联 base64。
        for key in ("url", "file", "file_id"):
            if key == "url":
                continue
            await collect(data.get(key))
        # 同一图片可能同时提供缩略图 URL 和原图 file_id；选择体积最大的
        # 候选，避免先命中的低清预览遮蔽后续原图。
        return max(candidates, key=len, default="")

    async def _fetch_forward_nodes(
        self,
        event: AstrMessageEvent,
        forward_id: str,
        refresh: bool = False,
    ) -> list:
        normalized_id = str(forward_id or "").strip()
        if not normalized_id:
            return []
        now = time.monotonic()
        cached = self.forward_nodes_cache.get(normalized_id)
        if not refresh and cached and now - cached[0] <= FORWARD_CACHE_TTL_SECONDS:
            return cached[1]

        bot = getattr(event, "bot", None)
        if not bot or not callable(getattr(bot, "call_action", None)):
            logger.warning("当前 QQ 事件没有可用的 OneBot API 客户端，无法展开合并转发")
            return []
        routing_params = {}
        self_id = str(getattr(event.message_obj, "self_id", "") or "").strip()
        if self_id:
            routing_params["self_id"] = self_id
        try:
            result = await asyncio.wait_for(
                bot.call_action(
                    action="get_forward_msg",
                    message_id=normalized_id,
                    **routing_params,
                ),
                timeout=20,
            )
        except Exception as error:
            logger.warning(f"合并转发内容展开失败：{type(error).__name__}")
            return cached[1] if cached else []

        if isinstance(result, dict) and isinstance(result.get("data"), dict):
            result = result["data"]
        nodes = result.get("messages") if isinstance(result, dict) else None
        if not isinstance(nodes, list):
            logger.warning("合并转发 API 未返回可解析的消息节点")
            return cached[1] if cached else []
        self.forward_nodes_cache[normalized_id] = (now, nodes)
        if len(self.forward_nodes_cache) > FORWARD_CACHE_MAX_ENTRIES:
            oldest_id = min(
                self.forward_nodes_cache,
                key=lambda key: self.forward_nodes_cache[key][0],
            )
            self.forward_nodes_cache.pop(oldest_id, None)
        return nodes

    async def _collect_forward_images(
        self,
        event: AstrMessageEvent,
        nodes: list,
        depth: int = 0,
        budget: dict | None = None,
        seen_forward_ids: set | None = None,
        include_images: bool = True,
    ) -> list[str]:
        if not isinstance(nodes, list) or depth > MAX_FORWARD_DEPTH:
            return []
        if budget is None:
            budget = {"images": 0, "nodes": 0, "characters": 0}
        if seen_forward_ids is None:
            seen_forward_ids = set()
        images = []
        for node in nodes:
            if budget["nodes"] >= MAX_FORWARD_NODES:
                break
            if not isinstance(node, dict):
                continue
            budget["nodes"] += 1
            node_data = node.get("data") if isinstance(node.get("data"), dict) else {}
            segments = (
                node_data.get("message")
                or node_data.get("content")
                or node.get("message")
                or node.get("content")
                or []
            )
            if not isinstance(segments, list):
                segments = []
            for segment in segments:
                if not isinstance(segment, dict):
                    continue
                segment_type = str(segment.get("type") or "").lower()
                data = segment.get("data") if isinstance(segment.get("data"), dict) else {}
                ref = forward_reference(segment)
                if ref is not None:
                    # Materialize JSON/XML references in the shared text/image tree.
                    segment_type, data = "forward", ref
                    segment['type'], segment['data'] = segment_type, data
                if segment_type == "image":
                    data["_longtu_image_index"] = None
                    if not include_images:
                        data["_longtu_image_error"] = "本次仅读取文字"
                        continue
                    if budget["images"] >= MAX_FORWARD_IMAGE_COMPONENTS:
                        data["_longtu_image_error"] = f"超过 {MAX_FORWARD_IMAGE_COMPONENTS} 张图片的处理上限"
                        continue
                    image = await self._forward_image_base64(event, data)
                    if image and budget["characters"] + len(image) <= 40 * 1024 * 1024:
                        images.append(image)
                        budget["images"] += 1
                        budget["characters"] += len(image)
                        data["_longtu_image_index"] = budget["images"]
                        logger.info(
                            f"合并转发图片已读取：第 {budget['images']} 张，"
                            f"约 {len(image) * 3 / 4 / 1024 / 1024:.2f} MiB",
                        )
                    else:
                        data["_longtu_image_error"] = "下载失败" if not image else "图片总大小超过处理上限"
                        logger.warning(f"合并转发图片未读取：{data['_longtu_image_error']}")
                elif segment_type in {"node", "nodes"}:
                    nested = data.get("content") or data.get("message") or data.get("messages")
                    images.extend(await self._collect_forward_images(
                        event,
                        [segment] if segment_type == "node" else (nested if isinstance(nested, list) else []),
                        depth + 1,
                        budget,
                        seen_forward_ids,
                        include_images,
                    ))
                elif segment_type == "forward":
                    nested = data.get("content")
                    nested_id = str(data.get("id") or data.get("message_id") or "").strip()
                    if depth >= MAX_FORWARD_DEPTH:
                        data['_longtu_forward_error'] = f'超过 {MAX_FORWARD_DEPTH} 层递归上限'
                        continue
                    if nested_id and nested_id in seen_forward_ids:
                        data['_longtu_forward_error'] = '重复或循环记录引用'
                        data.pop('content', None)
                        continue
                    if isinstance(nested, list):
                        if nested_id:
                            seen_forward_ids.add(nested_id)
                        images.extend(await self._collect_forward_images(
                            event,
                            nested,
                            depth + 1,
                            budget,
                            seen_forward_ids,
                            include_images,
                        ))
                    elif nested_id and depth < MAX_FORWARD_DEPTH and nested_id not in seen_forward_ids:
                        seen_forward_ids.add(nested_id)
                        nested_nodes = await self._fetch_forward_nodes(event, nested_id, refresh=True)
                        # 图文共用同一棵展开树，避免识别了嵌套图片却丢掉对应文字。
                        data["content"] = copy.deepcopy(nested_nodes)
                        nested_nodes = data["content"]
                        if not nested_nodes:
                            data['_longtu_forward_error'] = '记录获取失败或为空'
                        images.extend(await self._collect_forward_images(
                            event,
                            nested_nodes,
                            depth + 1,
                            budget,
                            seen_forward_ids,
                            include_images,
                        ))
        return images[:MAX_FORWARD_IMAGE_COMPONENTS]

    async def _fetch_forward_content(
        self,
        event: AstrMessageEvent,
        forward_id: str,
        include_images: bool = True,
        refresh: bool = False,
    ) -> tuple[str, list[str]]:
        normalized_id = str(forward_id or "").strip()
        if not normalized_id:
            return "", []
        now = time.monotonic()
        # 同一条记录可在多个群同时被引用；读取状态标记只属于当前请求。
        nodes = copy.deepcopy(await self._fetch_forward_nodes(event, normalized_id, refresh=refresh))
        if not nodes:
            return "", []
        images = await self._collect_forward_images(
            event,
            nodes,
            seen_forward_ids={normalized_id},
            include_images=include_images,
        )
        # 读取后再格式化，成功图片用实际传输编号，失败图片明确标记，不能错位。
        formatted = self._format_forward_nodes(nodes)
        if not formatted and not images:
            logger.warning("合并转发 API 未返回可解析的消息节点")
            return "", []
        self.forward_cache[normalized_id] = (now, formatted)
        if len(self.forward_cache) > FORWARD_CACHE_MAX_ENTRIES:
            oldest_id = min(
                self.forward_cache,
                key=lambda key: self.forward_cache[key][0],
            )
            self.forward_cache.pop(oldest_id, None)
        logger.info(
            f"已展开合并转发内容：group={event.get_group_id()} forward={normalized_id} "
            f"共 {formatted.count(chr(10)) + 1 if formatted else 0} 行，"
            f"读取图片 {len(images)} 张",
        )
        return formatted, images

    async def _fetch_forward_text(
        self,
        event: AstrMessageEvent,
        forward_id: str,
    ) -> str:
        text, _ = await self._fetch_forward_content(
            event,
            forward_id,
            include_images=False,
        )
        return text

    async def _forwarded_content(
        self,
        event: AstrMessageEvent,
        components: list,
        refresh: bool = False,
    ) -> tuple[str, list[str]]:
        texts = []
        images = []
        seen = set()
        for component in self._forward_components(components):
            forward_id = str(getattr(component, "id", "") or "").strip()
            if not forward_id or forward_id in seen:
                continue
            seen.add(forward_id)
            text, nested_images = await self._fetch_forward_content(event, forward_id, refresh=refresh)
            offset = len(images)
            text = re.sub(r"\[图片#(\d+)\]", lambda match: (
                f"[图片#{offset + int(match.group(1))}]"
                if offset + int(match.group(1)) <= MAX_FORWARD_IMAGE_COMPONENTS
                else "[图片未读取：图片数量超过处理上限]"
            ), text)
            if text:
                texts.append(text)
            for image in nested_images:
                if len(images) >= MAX_FORWARD_IMAGE_COMPONENTS:
                    break
                images.append(image)
        return "\n\n".join(texts)[:MAX_FORWARD_CHARACTERS], images

    async def _forwarded_text(
        self,
        event: AstrMessageEvent,
        components: list,
    ) -> str:
        text, _ = await self._forwarded_content(event, components)
        return text

    @staticmethod
    def _quoted_author(reply_component) -> tuple[str, str]:
        if not reply_component:
            return "", ""
        sender = getattr(reply_component, "sender", None)

        def sender_value(*keys):
            for key in keys:
                if isinstance(sender, dict):
                    value = sender.get(key)
                else:
                    value = getattr(sender, key, None) if sender is not None else None
                if value:
                    return value
            return ""

        user_id = str(
            getattr(reply_component, "_longtu_quoted_user_id", "")
            or getattr(reply_component, "sender_id", "")
            or getattr(reply_component, "user_id", "")
            or getattr(reply_component, "userid", "")
            or getattr(reply_component, "quoted_user_id", "")
            or sender_value("user_id", "userid", "sender_id")
            or ""
        ).strip()
        name = str(
            getattr(reply_component, "_longtu_quoted_sender_name", "")
            or getattr(reply_component, "sender_nickname", "")
            or getattr(reply_component, "sender_name", "")
            or getattr(reply_component, "nickname", "")
            or getattr(reply_component, "name", "")
            or sender_value("nickname", "name", "card")
            or ""
        ).strip()
        return user_id, name

    @classmethod
    def _quoted_visual_chain(cls, event, reply_component, chain: list, text: str) -> list:
        """过滤机器人发出的龙图表情，保留普通机器人图片供视觉理解。"""
        quoted_user_id, _ = cls._quoted_author(reply_component)
        bot_user_id = str(event.get_self_id() or "").strip()
        if not bot_user_id or quoted_user_id != bot_user_id:
            return list(chain or [])
        # Keep the original bytes available for explicit library operations.
        # The Node management branch handles them without calling vision.
        if re.match(r"^(?:/(?:add|tag|del|rel-import)(?:\s|$)|(?:检查|查看|查询|确认)|(?:这张|这个).*(?:图库|标记|标签|关键词))", str(text or "").strip()):
            return list(chain or [])
        image_sub_types = list(
            getattr(reply_component, "_longtu_quoted_image_sub_types", []) or [],
        )
        image_index = 0
        filtered = []
        for component in chain or []:
            if not isinstance(component, Comp.Image):
                filtered.append(component)
                continue
            sub_type = (
                getattr(component, "_longtu_image_sub_type", None)
                or getattr(component, "sub_type", None)
            )
            if sub_type in (None, "") and image_index < len(image_sub_types):
                sub_type = image_sub_types[image_index]
            summary = str(
                getattr(component, "_longtu_image_summary", "")
                or getattr(component, "summary", "")
                or "",
            ).strip()
            image_index += 1
            # 只有明确的 OneBot sub_type=1 或本项目龙图摘要才是装饰表情。
            # 普通图片（包括机器人生成的分享卡）必须继续进入视觉链路。
            if str(sub_type).strip() == "1" or summary == "[龙图]":
                continue
            filtered.append(component)
        return filtered

    @staticmethod
    async def _image_base64(image_component) -> str:
        if not image_component:
            return ""
        converted = await image_component.convert_to_base64()
        candidates = [converted] if isinstance(converted, str) else []
        candidates.extend(
            str(getattr(converted, attribute, "") or "")
            for attribute in ("base64", "file")
        )
        for value in candidates:
            normalized = str(value or "").strip()
            if normalized.startswith("base64://"):
                normalized = normalized.removeprefix("base64://")
            match = re.match(r"^data:image/[a-z0-9.+-]+;base64,(.+)$", normalized, re.IGNORECASE)
            if match:
                normalized = match.group(1)
            if normalized and re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", normalized):
                return normalized
        return ""

    @classmethod
    async def _image_base64s(cls, components: list, limit: int = MAX_IMAGE_COMPONENTS) -> list[str]:
        images = []
        for component in components:
            if isinstance(component, Comp.Image):
                try:
                    image = await cls._image_base64(component)
                except Exception as error:
                    logger.warning(f"QQ 单张图片读取失败，继续后续图片：{type(error).__name__}")
                    continue
                if image:
                    images.append(image)
                if len(images) >= limit:
                    break
        return images

    @classmethod
    async def _quoted_image_base64s(cls, reply_component) -> list[str]:
        chain = getattr(reply_component, "chain", None) or []
        return await cls._image_base64s(chain)

    @staticmethod
    def _is_image_management_text(text: str) -> bool:
        if re.match(r"^/(?:add|tag|del|rel-import)(?:\s|$)", str(text or "").strip(), re.IGNORECASE):
            return True
        normalized = str(text or "").replace(" ", "")
        library_management = (
            ("龙图" in normalized or "图库" in normalized)
            and any(keyword in normalized for keyword in (
                "添加", "加入", "加进", "加到", "收录", "存入", "保存",
                "删除", "删掉", "移除", "强制",
            ))
        )
        alias_binding = (
            any(reference in normalized for reference in (
                "这张图", "这个图", "这张图片", "图片",
            ))
            and any(keyword in normalized for keyword in (
                "绑定", "关联", "标记", "打标", "标签", "设为", "设置",
                "指定", "固定", "调用", "使用",
            ))
        )
        return library_management or alias_binding

    async def _request_backend(self, payload: dict) -> dict:
        if not self.session or self.session.closed:
            raise RuntimeError("HTTP 客户端尚未初始化")
        token = self._api_token()
        if not token:
            raise RuntimeError("插件缺少 api_token / LONGTU_QQ_API_TOKEN")

        from .backend_request import request_backend
        return await request_backend(self.session, self._api_url(), token, payload)

    @staticmethod
    def _cover_cache_key(cover_url: str) -> str:
        """去掉查询串再做键。

        抖音每次解析同一条视频都会给出不同的 x-signature，但路径里的图片
        标识是稳定的；按完整地址缓存永远不会命中。
        """
        without_query = str(cover_url or "").split("?", 1)[0].split("#", 1)[0]
        return without_query.strip()

    def _cached_cover(self, cover_url: str) -> bytes:
        key = self._cover_cache_key(cover_url)
        cached = self.cover_cache.get(key)
        if not cached:
            return b""
        stored_at, payload = cached
        if time.monotonic() - stored_at > COVER_CACHE_TTL_SECONDS:
            self.cover_cache.pop(key, None)
            return b""
        return payload

    def _remember_cover(self, cover_url: str, payload: bytes) -> None:
        key = self._cover_cache_key(cover_url)
        if not key or not payload:
            return
        self.cover_cache[key] = (time.monotonic(), payload)
        if len(self.cover_cache) > COVER_CACHE_MAX_ENTRIES:
            oldest_key = min(
                self.cover_cache,
                key=lambda cache_key: self.cover_cache[cache_key][0],
            )
            self.cover_cache.pop(oldest_key, None)

    async def _cover_bytes(self, cover_url: str, message: dict, label: str = "视频封面") -> bytes:
        """取图片字节：先看缓存，再下载，失败重试几次。

        封面和图集预览共用这条路径。重复转发同一条分享时直接复用上次的
        字节，卡片和第一次完全一样；拿不到就返回空，由渲染侧退化处理，
        封面变成无封面卡片、预览变成灰格，都不影响卡片其余内容。
        """
        cached = self._cached_cover(cover_url)
        if cached:
            logger.info(f"{label}命中缓存：bytes={len(cached)}")
            return cached
        headers = {"User-Agent": "Mozilla/5.0"}
        if message.get("provider") == "xiaohongshu":
            headers["Referer"] = "https://www.xiaohongshu.com/"
        for attempt in range(COVER_FETCH_ATTEMPTS):
            if attempt:
                await asyncio.sleep(COVER_FETCH_RETRY_SECONDS)
            try:
                async with self.session.get(
                    signed_url(cover_url), headers=headers,
                    timeout=aiohttp.ClientTimeout(total=5),
                ) as response:
                    # 不看状态码的话，CDN 拒绝时返回的错误页 HTML 会被当成
                    # 图片数据，之前就是这样让整张卡片一起没了的。
                    response.raise_for_status()
                    content_type = str(response.headers.get("Content-Type") or "").lower()
                    payload = await response.read()
                if content_type and not content_type.startswith("image/"):
                    raise RuntimeError(f"封面返回非图片内容：{content_type}")
                if not payload:
                    raise RuntimeError("封面返回空内容")
                self._remember_cover(cover_url, payload)
                return payload
            except Exception as error:
                logger.warning(
                    f"{label}下载失败（第 {attempt + 1}/{COVER_FETCH_ATTEMPTS} 次）："
                    f"{type(error).__name__} status={getattr(error, 'status', None)}",
                )
        logger.warning(f"{label}全部重试失败，该位置留空")
        return b""

    async def _video_card(self, message: dict) -> str:
        cover = str(message.get("coverUrl") or "").strip()
        avatar_url = str(message.get("avatarUrl") or "").strip()
        try:
            cover_bytes = avatar_bytes = b""
            preview_bytes = None
            images = message.get("images") or []
            if len(images) > 1:
                # 预览图和封面走同一条取图路径，一并拿到重试和缓存：抖音图集
                # 的 CDN 会短时拒绝，没有重试时格子就空成灰块。
                # Keep source order, even if one download fails. Only nine
                # previews are fetched; original gallery delivery is unchanged.
                preview_bytes = await asyncio.gather(*(
                    self._cover_bytes(str(url), message, label="图文预览")
                    for url in images[:9]
                ))
            elif cover.startswith(("http://", "https://")):
                cover_bytes = await self._cover_bytes(cover, message)
            if avatar_url.startswith(("http://", "https://")):
                try:
                    avatar_headers = {"User-Agent": "Mozilla/5.0"}
                    if message.get("provider") == "xiaohongshu":
                        avatar_headers["Referer"] = "https://www.xiaohongshu.com/"
                    async with self.session.get(signed_url(avatar_url), headers=avatar_headers, timeout=aiohttp.ClientTimeout(total=2)) as response:
                        response.raise_for_status()
                        avatar_bytes = await response.read()
                except Exception as error:
                    logger.warning(f"视频原作者头像下载失败：{type(error).__name__} status={getattr(error, 'status', None)}")
            if preview_bytes is None:
                png = render_video_card(message, cover_bytes, avatar_bytes)
            else:
                png = render_video_card(message, cover_bytes, avatar_bytes, preview_bytes=preview_bytes)
            logger.info(
                f"视频分享卡片元数据：author={message.get('author') or ''} "
                f"avatar={'yes' if avatar_bytes else 'no'} "
                f"provider={message.get('provider') or ''} "
                f"description_chars={len(message.get('description') or '')} "
                f"tags={len(message.get('tags') or [])} bytes={len(png)}",
            )
            return base64.b64encode(png).decode("ascii")
        except Exception as error:
            logger.warning(f"视频分享卡片生成失败：{error}")
            return ""

    async def _send_media_limit_card(self, event: AstrMessageEvent, response: dict) -> bool:
        """Send a source cover before a size/duration limit explanation.

        The resolver deliberately refuses to register long media, so this
        path cannot use the regular video card delivery branch. Cover delivery
        remains independent and best effort: a CDN failure must not hide the
        precise limit message.
        """
        message = next((item for item in response.get("messages", [])
                        if item.get("type") == "media-limit"), None)
        if not message or not message.get("coverUrl"):
            return False
        try:
            card = await asyncio.wait_for(self._video_card(message), timeout=12)
            if not card:
                return False
            bot = getattr(event, "bot", None)
            call_action = getattr(bot, "call_action", None)
            if not callable(call_action):
                return False
            private = event.is_private_chat()
            action = "send_private_msg" if private else "send_group_msg"
            destination = ({"user_id": int(event.get_sender_id())} if private
                            else {"group_id": int(event.get_group_id())})
            result = await call_action(
                action, **destination,
                message=[{"type": "image", "data": {"file": f"base64://{card}"}}],
            )
            if isinstance(result, dict) and (result.get("status") == "failed"
                                              or result.get("retcode", 0) not in (0, None)):
                return False
            remember_outbound = getattr(self, '_remember_outbound_image', None)
            if callable(remember_outbound):
                remember_outbound(event, result, str(card))
            logger.info(f"媒体限制卡片：独立封面已发送 target={destination} result={result!r}")
            return True
        except Exception as error:
            logger.warning(f"媒体限制卡片发送失败（继续发送限制提示）：{error}")
            return False

    @staticmethod
    def _reply_chains_from_backend(response: dict) -> list[list]:
        """Convert backend messages to separate QQ sends.

        Backend text parts are already complete semantic units. Keep each part
        in its own chain so the bridge can yield them one after another; an
        optional meme/image therefore remains a final standalone message.
        """
        chains = []
        for message in response.get("messages", []):
            message_type = message.get("type")
            if message_type == "text" and message.get("text"):
                chains.append([Comp.Plain(str(message["text"]))])
            elif message_type == "media-limit" and message.get("text"):
                # A long/oversize video has no playable URL, but its source
                # metadata may still include a valid cover. The cover is sent
                # independently; keep this explanation in the normal chain.
                chains.append([Comp.Plain(str(message["text"]))])
            elif message_type == "image" and message.get("base64"):
                if message.get("sub_type") == 1:
                    chains.append([QqSticker(file=f"base64://{message['base64']}")])
                else:
                    chains.append([Comp.Image.fromBase64(str(message["base64"]))])
            elif message_type == "video" and message.get("url"):
                # OneBot accepts an HTTPS URL for video; keep it out of the
                # JSON bridge body as base64 because videos exceed API limits.
                video_url = str(message["url"])
                try:
                    chains.append([Comp.Video(file=video_url)])
                except TypeError:
                    chains.append([Comp.Plain(video_url)])
            elif message_type == "forward":
                forward_chain = []
                for url in message.get("images", [])[:18]:
                    if str(url).startswith(("http://", "https://")):
                        try:
                            forward_chain.append(Comp.Image(file=str(url)))
                        except TypeError:
                            forward_chain.append(Comp.Image(url=str(url)))
                if forward_chain:
                    chains.append(forward_chain)
        return chains

    @classmethod
    def _reply_chain_from_backend(cls, response: dict) -> list:
        return [component for chain in cls._reply_chains_from_backend(response)
                for component in chain]

    async def _deliver_reply_chains(self, event, reply_chains, prefix):
        """Keep text in AstrBot; deliver standalone QQ stickers via OneBot.

        RespondStage validates exact component classes, so a custom sticker
        alone is considered empty even though the OneBot serializer supports it.
        Send it directly with an acknowledgement instead of yielding that chain.
        """
        for index, original_chain in enumerate(reply_chains):
            chain = prefix + original_chain if index == 0 and prefix else original_chain
            if any(isinstance(component, QqSticker) for component in chain):
                private = event.is_private_chat()
                action = "send_private_msg" if private else "send_group_msg"
                destination = ({"user_id": int(event.get_sender_id())} if private
                               else {"group_id": int(event.get_group_id())})
                try:
                    result = await event.bot.call_action(
                        action, **destination,
                        message=[component.toDict() for component in chain],
                    )
                    if not isinstance(result, dict) or result.get("status") == "failed" or result.get("retcode", 0) not in (0, None):
                        raise RuntimeError("OneBot 未确认龙图发送成功")
                    data = result.get("data") if isinstance(result.get("data"), dict) else result
                    message_id = data.get("message_id")
                    if message_id is None:
                        raise RuntimeError("OneBot 龙图发送缺少 message_id 回执")
                    logger.info(f"龙图表情发送成功：target={destination} message_id={message_id}")
                except Exception as error:
                    # A timeout may already have delivered the sticker. Do not
                    # blindly resend and duplicate it; surface the failed send.
                    logger.warning(f"龙图表情发送失败：target={destination} error={error}")
                    raise
            else:
                yield event.chain_result(chain)
            if index + 1 < len(reply_chains):
                await asyncio.sleep(0.12)

    @staticmethod
    def _require_gallery_receipt(result):
        if not isinstance(result, dict) or result.get('status') == 'failed' or result.get('retcode', 0) not in (0, None):
            raise RuntimeError('QQ 图文接口未确认发送成功')
        receipt = result.get('data') if isinstance(result.get('data'), dict) else result
        if not receipt.get('message_id'):
            raise RuntimeError('QQ 图文接口未返回 message_id 回执')
        return receipt

    async def _send_forward_from_backend(self, event: AstrMessageEvent, response: dict) -> bool:
        message = next((item for item in response.get("messages", []) if item.get("type") == "forward"), None)
        if not message:
            return False
        bot = getattr(event, "bot", None)
        call_action = getattr(bot, "call_action", None)
        if not callable(call_action):
            return False
        private = event.is_private_chat()
        destination = {"user_id": int(event.get_sender_id())} if private else {"group_id": int(event.get_group_id())}
        forward_action = "send_private_forward_msg" if private else "send_group_forward_msg"
        image_action = "send_private_msg" if private else "send_group_msg"
        images = [str(url) for url in message.get("images", []) if str(url).startswith(("http://", "https://"))][:18]
        if not images:
            return False
        # The introduction is a separate image. Forward nodes contain only the
        # original gallery, including its first image, in source order.
        try:
            card = await self._video_card({**message, "coverUrl": images[0]})
            if card:
                result = await call_action(image_action, **destination,
                    message=[{"type": "image", "data": {"file": f"base64://{card}"}}])
                self._require_gallery_receipt(result)
                remember_outbound = getattr(self, '_remember_outbound_image', None)
                if callable(remember_outbound):
                    remember_outbound(event, result, str(card))
                logger.info(f"图文简介卡片：独立图片消息已发送 target={destination} result={result!r}")
        except Exception as error:
            logger.warning(f"图文简介卡片发送失败：{error}")
        sender_id = str(event.get_self_id() or "2170902293")
        sender_name = str(getattr(getattr(event, "message_obj", None), "self_id", "") or "龙玉涛")
        nodes = [{
            "type": "node", "data": {"uin": sender_id, "name": sender_name,
            "content": [{"type": "image", "data": {"file": url}}]},
        } for url in images]
        try:
            # NapCat's first request after a reconnect can race the QQ Highway
            # session refresh.  A timeout here is transient; retry the same
            # forward once after a short pause before falling back to separate
            # images.  Explicit OneBot failures are deterministic and should
            # not duplicate a rejected send.
            result = None
            for attempt in range(2):
                try:
                    result = await call_action(forward_action, **destination, messages=nodes)
                except Exception as error:
                    error_text = str(error).lower()
                    transient = any(marker in error_text for marker in (
                        "timeout", "timed out", "websocket", "highway",
                        "connection reset", "connection refused",
                    ))
                    if attempt == 0 and transient:
                        logger.warning(
                            f"小红书图文合并转发暂时失败，刷新 QQ 上传会话后重试："
                            f"group={event.get_group_id()} error={error}"
                        )
                        await asyncio.sleep(1.5)
                        continue
                    raise
                self._require_gallery_receipt(result)
                break
            logger.info(f"图文合并转发已发送：target={destination} images={len(images)} result={result!r}")
            return True
        except Exception as error:
            logger.warning(f"小红书图文合并转发失败，改为逐图发送：group={event.get_group_id()} error={error}")
            sent = 0
            for url in images:
                try:
                    result = await call_action(image_action, **destination, message=[{"type": "image", "data": {"file": url}}])
                    self._require_gallery_receipt(result)
                    sent += 1
                except Exception as image_error:
                    logger.warning(f"小红书图片发送失败：group={event.get_group_id()} error={image_error}")
            logger.info(f"图文逐图发送结果：target={destination} confirmed={sent}/{len(images)}")
            return sent == len(images)

    async def _recent_group_context(self, event: AstrMessageEvent, payload: dict) -> dict:
        if (event.is_private_chat() or payload.get("observe_only")
                or payload.get("media_share")
                or self._reply_component(event.get_messages()) is not None
                or not self._is_explicitly_at_bot(event)):
            return {}
        try:
            context = await fetch_recent_group_context(
                event, self._forward_image_base64,
                text=self._raw_text(event),
                pure_mention=bool(payload.get("pure_bot_mention")),
                include_images=not payload.get("has_image"),
            )
            logger.info(
                f"QQ 艾特回看群聊：group={event.get_group_id()} "
                f"messages={len(context.get('messages', []))} images={len(context.get('images', []))}",
            )
            return context
        except Exception as error:
            logger.warning(f"QQ 群聊回看暂不可用，沿用已有语境：{type(error).__name__}")
            return {}

    def _pure_mention_payload(
        self,
        event: AstrMessageEvent,
        group_info: dict[str, int] | None = None,
    ) -> dict:
        components = event.get_messages()
        return {
            "message_id": str(event.message_obj.message_id or ""),
            "message_type": "private" if event.is_private_chat() else "group",
            "group_id": event.get_group_id(),
            "group_member_count": (group_info or {}).get("group_member_count"),
            "group_member_limit": (group_info or {}).get("group_member_limit"),
            "user_id": event.get_sender_id(),
            "sender_name": event.get_sender_name(),
            "text": PURE_BOT_MENTION_TEXT,
            "quoted_text": "",
            "forwarded_text": "",
            "quoted_forwarded_text": "",
            "quoted_user_id": "",
            "quoted_sender_name": "",
            "mentions": self._mentions(components),
            "bot_user_id": str(event.get_self_id() or "").strip(),
            "has_image": False,
            "pure_bot_mention": True,
            "image_base64": "",
            "quoted_image_base64": "",
            "quoted_image_sub_types": [],
            "forward_image_base64s": [],
            "quoted_forward_image_base64s": [],
            "rich_segments": self._rich_segments(event),
            "media_share": any(
                isinstance(item, dict) and item.get("type") in {"json", "xml"}
                for item in self._rich_segments(event)
            ),
            "observe_only": False,
        }

    @filter.on_waiting_llm_request(priority=1000)
    @track_reply
    async def rescue_pure_mention_before_default_llm(
        self,
        event: AstrMessageEvent,
    ) -> None:
        """纯 At 未进入 Adapter handler 时，在默认 LLM 调用前改走 Node。"""
        if getattr(self, 'transport_mode', 'legacy') == 'adapter':
            from .adapter_bridge import AdapterBridge
            await AdapterBridge.rescue_pure_mention_before_default_llm(self, event)
            return
        if event.get_platform_name() != "aiocqhttp":
            return
        if event.is_private_chat() or not self._group_is_allowed(event):
            return
        if not self._is_pure_bot_mention(event):
            return
        if event.get_extra("longtu_pure_mention_sent", False):
            event.call_llm = True
            event.stop_event()
            return

        event.call_llm = True
        try:
            group_info = await self._group_info(event.get_group_id())
            payload = self._pure_mention_payload(event, group_info)
            payload["recent_group_context"] = await self._recent_group_context(event, payload)
            response = await self._request_backend(payload)
        except Exception as error:
            logger.error(f"纯 At 前置兜底请求失败，保持静默以避免默认客服回复：{error}")
            event.stop_event()
            return

        reply_chain = self._reply_chain_from_backend(response)
        if reply_chain:
            await self._sleep_before_reply(event, response)
            reply_chain = self._reply_prefix(event, event.get_messages()) + reply_chain
            await event.send(MessageChain(chain=reply_chain))
            event.set_extra("longtu_pure_mention_sent", True)
            logger.info(
                "纯 At 未进入 Adapter handler，已在默认 LLM 前改走 Node 人格回复",
            )
        else:
            logger.info("纯 At 前置兜底被 Node 判定为静默")
        event.stop_event()

    def _reply_delay_window(self) -> tuple[float, float]:
        """Return the configured human-like pre-send delay, capped at 60s."""
        def number(env_name: str, config_key: str, default: float) -> float:
            raw = os.getenv(env_name)
            if raw is None:
                raw = self.config.get(config_key, default)
            try:
                return float(raw)
            except (TypeError, ValueError):
                return default

        enabled = os.getenv("LONGTU_QQ_REPLY_DELAY_ENABLED")
        if enabled is None:
            enabled = self.config.get("reply_delay_enabled", True)
        if str(enabled).strip().lower() in {"0", "false", "no", "off"}:
            return (0.0, 0.0)

        minimum = max(
            0.0,
            number("LONGTU_QQ_REPLY_DELAY_MIN_SECONDS", "reply_delay_min_seconds", 15.0),
        )
        maximum = min(
            60.0,
            max(
                0.0,
                number("LONGTU_QQ_REPLY_DELAY_MAX_SECONDS", "reply_delay_max_seconds", 45.0),
            ),
        )
        if maximum < minimum:
            minimum, maximum = maximum, minimum
        return minimum, maximum

    async def _sleep_before_reply(self, event: AstrMessageEvent, response: dict) -> None:
        """Only pace unsolicited replies; direct answers send as soon as ready."""
        if getattr(event, 'get_platform_name', lambda: '')() in ('qq_official', 'qq_official_webhook'):
            return
        if not isinstance(response, dict) or not response.get("messages"):
            return
        if not response.get('active_reply'):
            return
        # A +1 must join the ongoing repeat run before the group moves on, and
        # a "let me look it up" reminder should land before the lookup does.
        if response.get("mode") in {"repeat-reply", "learning-pending", "web-meme-learning-report"}:
            return
        if response.get("mode") == "management-relation-import":
            return
        # Resolution, download and QQ upload already take time. Never hold a
        # ready media result behind the conversational delay, including cached
        # videos, galleries and failure/limit notices.
        if str(response.get("mode") or "").split("-", 1)[0] == "media":
            return
        minimum, maximum = self._reply_delay_window()
        if maximum <= 0:
            return
        delay = minimum if maximum <= minimum else random.uniform(minimum, maximum)
        if delay <= 0:
            return
        logger.info(
            f"QQ 回复打散：chat={'private' if event.is_private_chat() else event.get_group_id()} "
            f"mode={response.get('mode', '')} delay_ms={int(delay * 1000)}",
        )
        await asyncio.sleep(delay)

    @staticmethod
    def _relation_import_key(event) -> tuple:
        return ("private" if event.is_private_chat() else "group",
                "" if event.is_private_chat() else str(event.get_group_id()),
                str(event.get_sender_id()))

    def _relation_import_active(self, event) -> bool:
        sessions = getattr(self, "relation_import_sessions", {})
        key = self._relation_import_key(event)
        expires_at = sessions.get(key, 0)
        if expires_at <= time.time() * 1000:
            sessions.pop(key, None)
            return False
        return True

    def _update_relation_import(self, event, response: dict) -> None:
        state = response.get("relation_import")
        if not isinstance(state, dict):
            return
        if not hasattr(self, "relation_import_sessions"):
            self.relation_import_sessions = {}
        key = self._relation_import_key(event)
        if state.get("active"):
            now = time.time() * 1000
            self.relation_import_sessions = {k: v for k, v in self.relation_import_sessions.items() if v > now}
            self.relation_import_sessions[key] = min(float(state.get("expires_at", 0)), now + 15 * 60 * 1000)
        else:
            self.relation_import_sessions.pop(key, None)

    @filter.event_message_type(filter.EventMessageType.ALL, priority=1001)
    @track_reply
    async def on_official_qq_message(self, event: AstrMessageEvent):
        """Official trial has its own event boundary; OneBot remains untouched."""
        if event.get_platform_name() not in ('qq_official', 'qq_official_webhook'):
            return
        from .official_trial import handle_official_message
        await handle_official_message(self, event)

    @filter.platform_adapter_type(filter.PlatformAdapterType.AIOCQHTTP)
    @filter.event_message_type(filter.EventMessageType.ALL, priority=1000)
    @track_reply
    async def on_qq_message(self, event: AstrMessageEvent):
        """回复唤醒消息，并静默观察允许群中的普通消息。"""
        merchant_text = (self._raw_text(event) or event.message_str or '').strip()
        if merchant_text == '/远行商人':
            try:
                if str(event.get_sender_id()) != str(event.get_self_id()):
                    from .merchant_command import handle_merchant_command
                    await handle_merchant_command(self, event, merchant_text)
            finally:
                event.stop_event()
            return
        if getattr(self, 'transport_mode', 'legacy') == 'adapter':
            from .adapter_bridge import AdapterBridge
            async for result in AdapterBridge.on_qq_message(self, event):
                yield result
            return
        # OneBot normally does not echo this account's own outbound messages,
        # but some NapCat versions do. Never feed our own messages back into
        # the media pipeline.
        if str(event.get_sender_id() or "").strip() == str(event.get_self_id() or "").strip():
            return
        # 这是专用 QQ Bot：任何 AIOCQHTTP 消息都不得继续进入 AstrBot 的
        # 默认 LLM 或其他命令链路。先禁止 ProcessStage 的默认 LLM；不能在
        # yield 回复前 stop_event，否则 AstrBot 4.26 会跳过 RespondStage，纯 At
        # 便会落回默认模型。结果发送完成后再在 finally 中停止后续传播。
        event.call_llm = True

        try:
            if self._is_slash_command(event):
                # AstrBot 的 WakingCheck 会先剥掉 / 唤醒前缀；这里用原始 OneBot
                # 消息识别。仅放行图库管理命令与超管 /stop，其余斜杠命令继续
                # 停止，避免 /w、/help 等内置命令或其他插件被误触发。
                if not self._is_allowed_bridge_slash_command(event):
                    return
                entry_command, entry_value = self._crazy_thursday_entry_command(event)
                if entry_command:
                    # 文案收集只允许超管私聊，群里静默忽略，避免把管理命令
                    # 和长文案刷进群聊；实际权限和内容校验仍由 Node 再做一次。
                    if not event.is_private_chat():
                        return
                    requested_by = str(event.get_sender_id() or "").strip()
                    entry_payload = {
                        "message_id": str(event.message_obj.message_id or ""),
                        "message_type": "private",
                        "group_id": event.get_group_id(),
                        "user_id": requested_by,
                        "sender_name": event.get_sender_name(),
                        "text": "",
                        "crazy_thursday_request": True,
                        "crazy_thursday_add": entry_command == "add",
                        "crazy_thursday_list": entry_command == "list",
                        "crazy_thursday_delete": entry_value if entry_command == "delete" else "",
                        "crazy_thursday_entry": entry_value if entry_command == "add" else "",
                    }
                    try:
                        response = await self._request_backend(entry_payload)
                        texts = [
                            str(item.get("text") or "")
                            for item in response.get("messages", [])
                            if isinstance(item, dict) and item.get("type") == "text"
                        ]
                        if texts:
                            for generated in texts:
                                yield event.plain_result(generated)
                        else:
                            yield event.plain_result("文案管理没有返回结果，请检查 QQ Bot 服务日志。")
                    except Exception as error:
                        logger.error(f"疯狂星期四文案管理失败：{error}")
                        yield event.plain_result("疯狂星期四文案管理失败，请检查服务日志。")
                    return
                if self._crazy_thursday_command(event):
                    # /crazy-thursday 是超管私聊调试入口；群聊只保留定时推送，
                    # 不回权限提示，避免把测试命令本身刷进群里。
                    if not event.is_private_chat():
                        return
                    requested_by = str(event.get_sender_id() or "").strip()
                    target_date = datetime.now(REPORT_TIMEZONE).date()
                    test_payload = {
                        "message_id": str(event.message_obj.message_id or ""),
                        "message_type": "private" if event.is_private_chat() else "group",
                        "group_id": event.get_group_id(),
                        "user_id": requested_by,
                        "sender_name": event.get_sender_name(),
                        "text": "",
                        "crazy_thursday_request": True,
                        "crazy_thursday_test": True,
                        "crazy_thursday_date": target_date.isoformat(),
                        "crazy_thursday_holiday_context": nearby_holiday_context(target_date),
                    }
                    try:
                        response = await self._request_backend(test_payload)
                        texts = [
                            str(item.get("text") or "")
                            for item in response.get("messages", [])
                            if isinstance(item, dict) and item.get("type") == "text"
                        ]
                        if texts:
                            for generated in texts:
                                yield event.plain_result(generated)
                        else:
                            yield event.plain_result("没有生成文案，请检查 QQ Bot 服务日志。")
                    except Exception as error:
                        logger.error(f"手动测试疯狂星期四失败：{error}")
                        yield event.plain_result("疯狂星期四测试失败，请检查服务日志。")
                    return
                usage_report_argument = self._usage_report_command_argument(event)
                if usage_report_argument is not None:
                    requested_by = str(event.get_sender_id() or "")
                    try:
                        if usage_report_argument:
                            report_date, end_at = self._usage_report_period(
                                usage_report_argument,
                            )
                            recipient_count = await self._send_requested_usage_report(
                                report_date,
                                requested_by,
                                end_at=end_at,
                            )
                        else:
                            recipient_count = await self._send_current_usage_report(
                                requested_by,
                            )
                    except PermissionError:
                        yield event.plain_result("只有超级管理员可以查询用量日报。")
                    except ValueError as error:
                        yield event.plain_result(str(error))
                    except Exception as error:
                        logger.error(f"手动查询用量日报失败：{error}")
                        yield event.plain_result("用量日报查询失败，请检查服务日志。")
                    else:
                        logger.info(
                            f"手动用量日报查询完成：已发送给 "
                            f"{recipient_count} 个收件账号",
                        )
                    return
            should_reply = self._should_reply(event)
            import_lookup = getattr(self, '_relation_import_active', None)
            importing = bool(callable(import_lookup) and import_lookup(event))
            if importing and (event.is_private_chat() or self._group_is_allowed(event)):
                should_reply = True
            observe_only = not should_reply and self._should_observe(event)
            if not should_reply and not observe_only:
                return

            components = event.get_messages()
            raw_text = self._raw_text(event)
            text = (
                raw_text
                if self._is_allowed_bridge_slash_command(event) and raw_text
                else event.message_str.strip()
            )
            import_images = importing or bool(re.match(r"^/rel-import(?:\s|$)", text, re.IGNORECASE))
            reply_component = self._reply_component(components)
            quoted_chain = getattr(reply_component, "chain", None) or []
            if should_reply and reply_component:
                quoted_chain = await self._quoted_message_chain(
                    event,
                    reply_component,
                    quoted_chain,
                )
            quoted_visual_chain = self._quoted_visual_chain(event, reply_component, quoted_chain, '/rel-import' if import_images else text)
            outbound_quote_lookup = getattr(self, '_outbound_images_for_quote', None)
            cached_outbound_quote_images = (
                outbound_quote_lookup(reply_component)
                if should_reply and reply_component and callable(outbound_quote_lookup)
                else []
            )
            # 回捞成功时也保留这个标记：短时回执缓存不仅用于补回图片字节，
            # 还用于告诉 Node 这不是用户图片，而是 Bot 自己发出的分享卡。
            bot_generated_image_reference = bool(cached_outbound_quote_images)
            has_image = any(
                isinstance(component, Comp.Image)
                for component in components
            ) or any(
                isinstance(component, Comp.Image)
                for component in quoted_visual_chain
            )
            has_forward = bool(
                self._forward_components(components)
                or self._forward_components(quoted_chain)
            )
            if self._forward_components(components) and not reply_component and not self._raw_text(event).strip():
                return
            rich_segments = [segment for segment in self._rich_segments(event, quoted_chain)
                             if forward_reference(segment) is None]
            has_rich = bool(rich_segments)
            raw_media_text = self._raw_text(event) or event.message_str or ""
            # 平台白名单要看链接才能判断，分享地址可能只在富段卡片里。
            media_group_enabled = self._media_group_enabled(
                event, " ".join([raw_media_text, str(rich_segments)]),
            )
            if (
                not media_group_enabled
                and (
                    has_rich
                    or MEDIA_SHARE_PATTERN.search(raw_media_text)
                )
            ):
                logger.info(
                    f"群 {event.get_group_id()} 已禁用外部视频分享解析，保持静默",
                )
                return
            media_signal_text = " ".join(
                [
                    raw_media_text,
                    str(rich_segments),
                ],
            )
            has_media_signal = bool(MEDIA_ACK_PATTERN.search(media_signal_text))
            # 外部分享可能由 QQ 表示为 video/json/xml 富段；纯原生视频没有
            # 分享链接或卡片元数据时才跳过媒体解析。
            has_media_payload = any(
                isinstance(item, dict)
                and item.get("type") in {"json", "xml"}
                for item in rich_segments
            ) or any(
                isinstance(item, dict)
                and item.get("type") == "video"
                and isinstance(item.get("data"), dict)
                and not NATIVE_QQ_VIDEO_PATTERN.search(
                    str(item["data"].get("url") or ""),
                )
                for item in rich_segments
            ) or bool(
                MEDIA_SHARE_PATTERN.search(
                    self._raw_text(event) or event.message_str or "",
                ),
            )

            # Send a lightweight acknowledgement before the potentially slow
            # yt-dlp request. Keep one acknowledgement per message id so a
            # duplicate OneBot delivery cannot produce duplicate notices.
            if should_reply and has_media_signal:
                ack_key = str(getattr(event.message_obj, "message_id", "") or "").strip()
                if not ack_key:
                    ack_key = f"{event.get_group_id()}:{event.get_sender_id()}:{hash(str(rich_segments))}"
                now = time.monotonic()
                previous_ack = self.media_status_cache.get(ack_key)
                if previous_ack is None or now - previous_ack > 600:
                    self.media_status_cache[ack_key] = now
                    if len(self.media_status_cache) > 2000:
                        oldest_key = min(self.media_status_cache, key=self.media_status_cache.get)
                        self.media_status_cache.pop(oldest_key, None)
                    try:
                        # 直接挂在原分享消息上的 QQ 原生表情回应；不发送任何
                        # 可见的普通消息，因此不会在群里产生“收到分享”的废话。
                        if media_group_enabled:
                            await self._react_media_share(event)
                    except Exception as error:
                        logger.debug(f"QQ 原生媒体回应失败：{type(error).__name__}")

            # event.message_str 会把 At 组件渲染成“@机器人昵称”，不能用它判断
            # 用户是否附带正文。只检查 OneBot 原始 text 段和 Plain 组件。
            pure_bot_mention = bool(
                should_reply and self._is_pure_bot_mention(event)
            )
            text = (
                PURE_BOT_MENTION_TEXT
                if pure_bot_mention
                else self._text_for_backend(
                    event,
                    text,
                    should_reply=should_reply,
                    has_image=has_image,
                    has_forward=has_forward,
                )
            )
            if not text and not has_image and not has_forward and not has_rich:
                return
            if (
                should_reply
                and bool(self.config.get("send_processing_hint", False))
                and text
            ):
                yield event.plain_result("正在翻龙图小本本……")

            quoted_user_id, quoted_sender_name = self._quoted_author(reply_component)
            quoted_text = self._quoted_text(quoted_chain)
            if not quoted_text and reply_component:
                quoted_text = str(
                    getattr(reply_component, "message_str", "") or "",
                ).strip()
            # 合并记录只读取本次明确引用的链；不旁观展开、不预下载当前转发。
            forwarded_text, forward_image_base64s = "", []
            quoted_forwarded_text, quoted_forward_image_base64s = "", []
            observed_forward_images, observed_quoted_forward_images = [], []
            if should_reply and reply_component:
                quoted_forwarded_text, quoted_forward_image_base64s = await self._forwarded_content(
                    event, quoted_chain, refresh=True,
                )
            image_base64s = []
            quoted_image_base64s = []
            quoted_image_sub_types = []
            import_image_notice = ""
            # 被动旁观消息不调用 Node/模型，但把最近一批图片短暂缓存在
            # AstrBot 插件内，支持“先发图、下一条再 @ 机器人评价”的消息习惯。
            # 缓存有严格的群数、图片数、总字节和 TTL 上限，不会进入旁观用量统计。
            if has_image:
                try:
                    if import_images:
                        image_base64s = await self._image_base64s(components, limit=MAX_FORWARD_IMAGE_COMPONENTS)
                        quoted_image_base64s = await self._image_base64s(quoted_visual_chain, limit=MAX_FORWARD_IMAGE_COMPONENTS)
                        expected_images = sum(isinstance(item, Comp.Image) for item in [*components, *quoted_visual_chain])
                        if expected_images > len(image_base64s) + len(quoted_image_base64s):
                            import_image_notice = "部分图片读取失败或超过单次 24 张上限，请分批重发未导入图片。"
                    else:
                        image_base64s = await self._image_base64s(components)
                        quoted_image_base64s = await self._image_base64s(quoted_visual_chain)
                except Exception as error:
                    logger.warning(f"QQ 图片读取失败：{type(error).__name__}")
                    if import_images:
                        import_image_notice = "部分图片读取失败，请分批重发未导入图片。"

            # NapCat 回捞不到机器人自己刚发的普通图片时，使用发送回执对应
            # 的短时副本。龙图表情从不写入此缓存，因此仍保持静默。
            if should_reply and cached_outbound_quote_images and not quoted_image_base64s:
                quoted_image_base64s = cached_outbound_quote_images
                quoted_image_sub_types = ["0"] * len(quoted_image_base64s)
                has_image = True
                logger.info(
                    f"已从机器人发送回执缓存恢复 {len(quoted_image_base64s)} 张引用图片",
                )

            self._cache_recent_images(event, [*image_base64s, *forward_image_base64s, *observed_forward_images])

            # 历史图片只作为带来源的候选，禁止按词命中后冒充本条附件。
            # Node 结合整句、发言人和历史决定是否使用，空选择也必须尊重。

            bot_user_id = str(event.get_self_id() or "").strip()
            group_info = (
                await self._group_info(event.get_group_id())
                if not event.is_private_chat()
                else {}
            )
            bot_generated_image_only = bot_generated_image_reference and (
                not any((
                    image_base64s,
                    quoted_forward_image_base64s,
                    forward_image_base64s,
                    observed_forward_images,
                    observed_quoted_forward_images,
                ))
            )

            payload = {
                "message_id": str(event.message_obj.message_id or ""),
                "message_type": "private" if event.is_private_chat() else "group",
                "group_id": event.get_group_id(),
                "group_member_count": group_info.get("group_member_count"),
                "group_member_limit": group_info.get("group_member_limit"),
                "user_id": event.get_sender_id(),
                "sender_name": event.get_sender_name(),
                "text": text,
                "quoted_text": quoted_text,
                "quoted_message_id": str(getattr(reply_component, "id", "") or ""),
                "quoted_message_ids": getattr(event, "_longtu_learning_quote_ids", []),
                "forwarded_text": forwarded_text,
                "quoted_forwarded_text": quoted_forwarded_text,
                "quoted_user_id": quoted_user_id,
                "quoted_sender_name": quoted_sender_name,
                "mentions": self._mentions(components),
                "bot_user_id": bot_user_id,
                "has_image": has_image,
                "pure_bot_mention": pure_bot_mention,
                "image_base64s": image_base64s,
                "image_input_notice": import_image_notice,
                "quoted_image_base64s": quoted_image_base64s,
                "forward_image_base64s": forward_image_base64s,
                "quoted_forward_image_base64s": quoted_forward_image_base64s,
                # _quoted_visual_chain 已过滤明确的 sub_type=1 龙图表情；
                # 发送显式的普通图片标记，让 Node 不再按旧版兼容逻辑把
                # 机器人引用消息里的所有图片一并清空。
                "quoted_image_sub_types": quoted_image_sub_types or ["0"] * len(quoted_image_base64s),
                "quoted_bot_generated_image": bot_generated_image_reference,
                "bot_generated_image_only": bot_generated_image_only,
                "rich_segments": rich_segments,
                "video_urls": [
                    str(item.get("data", {}).get("url"))
                    for item in rich_segments
                    if item.get("type") == "video"
                    and str(item.get("data", {}).get("url", "")).startswith(("http://", "https://"))
                ][:4],
                "media_share": media_group_enabled and (
                    has_media_payload
                    or bool(MEDIA_SHARE_PATTERN.search(text or ""))
                    or bool(MEDIA_ACK_PATTERN.search(str(rich_segments)))
                ),
                # 保留旧字段，便于旧版 Node 服务平滑升级。
                "image_base64": image_base64s[0] if image_base64s else "",
                "quoted_image_base64": quoted_image_base64s[0] if quoted_image_base64s else "",
                "observe_only": observe_only,
            }

            try:
                payload["recent_group_context"] = await self._recent_group_context(event, payload)
                if (should_reply and not event.is_private_chat() and not payload["media_share"]
                        and reply_component is None and not payload["has_image"]):
                    candidate_lookup = getattr(self, "_recent_image_candidates", None)
                    if callable(candidate_lookup):
                        cached = candidate_lookup(event)
                        context = payload["recent_group_context"] or {"group_id": event.get_group_id(), "messages": [], "images": []}
                        known = {str(row["message_id"]) for row in context.get("images", [])}
                        for row in cached.get("messages", []):
                            if row["message_id"] not in known:
                                if not any(str(item["message_id"]) == row["message_id"] for item in context.get("messages", [])):
                                    context.setdefault("messages", []).append(row)
                                context.setdefault("images", []).extend(
                                    image for image in cached["images"] if image["message_id"] == row["message_id"])
                        payload["recent_group_context"] = context
                from .web_learning_progress import request_learning_backend
                response = await request_learning_backend(self, event, payload)
                import_update = getattr(self, '_update_relation_import', None)
                if callable(import_update):
                    import_update(event, response)
            except Exception as error:
                logger.error(f"龙图 QQ Bridge 请求失败：{error}")
                if has_media_signal:
                    with contextlib.suppress(Exception):
                        await self._react_media_result(event, False)
                if observe_only:
                    return
                error_message = self.config.get(
                    "error_message",
                    "龙图服务暂时不可用，请稍后再试。",
                )
                yield event.plain_result(str(error_message))
                return

            if response.get("mode") == "merchant-current":
                # Natural-language current-store questions share the explicit
                # command's live snapshot and image delivery path.
                from .merchant_command import handle_merchant_command
                await handle_merchant_command(self, event, "/远行商人")
                return

            # 普通群消息原本以 observe_only 进入 Node 服务。Node 现在可能通过
            # “读空气”判定把它升级为主动回复；只有确实没有返回消息时才保持静默。
            if observe_only and not response["messages"]:
                return

            from .web_learning_progress import deliver_learning_report
            if await deliver_learning_report(event, response, self):
                return

            await self._sleep_before_reply(event, response)

            if response.get("mode") == "media-unavailable":
                with contextlib.suppress(Exception):
                    await self._react_media_result(event, False)
                # A known cover is still useful when the video is rejected by
                # the size/duration guard. Send it before the textual reason;
                # failures here must not suppress that reason.
                with contextlib.suppress(Exception):
                    await self._send_media_limit_card(event, response)

            # 图文分享（小红书图集）在这里就把结果发完了，和视频一样要给出
            # 结果回应。判据用 _send_forward_from_backend 的返回值：它是照
            # OneBot 回执得出的，比 yield 有没有抛异常可靠——RespondStage
            # 发送失败只记日志、不会让 yield 抛出。
            gallery_mode = response.get("mode") == "media-gallery"
            if await self._send_forward_from_backend(event, response):
                if gallery_mode:
                    with contextlib.suppress(Exception):
                        await self._react_media_result(event, True)
                return
            if gallery_mode:
                # Partial or unconfirmed delivery is not success. Do not yield
                # the whole gallery again: that duplicates confirmed images
                # and RespondStage cannot report a reliable final receipt.
                with contextlib.suppress(Exception):
                    await self._react_media_result(event, False)
                yield event.plain_result('图集未能全部确认发送成功，请稍后重试。')
                return

            reply_chains = self._reply_chains_from_backend(response)

            # Send each backend part in order. This lets a complete answer read
            # like a short group conversation and keeps the optional meme last.
            if reply_chains:
                if response.get("mode") == "media":
                    video_messages = [item for item in response.get("messages", [])
                                      if item.get("type") == "video" and item.get("url")]
                    video_message = video_messages[0] if video_messages else {}
                    # Card identity belongs to the source video author.
                    video_message = dict(video_message)
                    logger.info(
                        f"视频分享数据：title={str(video_message.get('title') or '')[:80]} "
                        f"cover={'yes' if video_message.get('coverUrl') else 'no'} "
                        f"videos={len(video_messages)} previews={len(video_message.get('images') or [])}",
                    )
                    # Keep the card separate: a cover failure must not cancel
                    # video delivery, and neither result proves video success.
                    async def _deliver_card() -> bool:
                        try:
                            card = await self._video_card(video_message)
                            logger.info(f"视频分享卡片：{'generated' if card else 'fallback'}")
                            if not card:
                                return
                            bot = getattr(event, "bot", None)
                            call_action = getattr(bot, "call_action", None)
                            private = event.is_private_chat()
                            action = "send_private_msg" if private else "send_group_msg"
                            destination = {"user_id": int(event.get_sender_id())} if private else {"group_id": int(event.get_group_id())}
                            if not callable(call_action):
                                raise RuntimeError("QQ Bot API 不支持 call_action")
                            result = await call_action(
                                action, **destination,
                                message=[{"type": "image", "data": {"file": f"base64://{card}"}}],
                            )
                            if isinstance(result, dict) and (result.get("status") == "failed" or result.get("retcode", 0) not in (0, None)):
                                raise RuntimeError(f"QQ 图片接口返回失败：{result!r}")
                            remember_outbound = getattr(self, '_remember_outbound_image', None)
                            if callable(remember_outbound):
                                remember_outbound(event, result, str(card))
                            logger.info(f"视频分享卡片：OneBot 图片回执={result!r}")
                            logger.info("视频分享卡片：独立图片消息已发送")
                            return True
                        except Exception as error:
                            logger.warning(f"视频分享卡片发送失败（不影响视频）：{error}")
                            return False
                    # Keep the visible order consistent with XHS: card first,
                    # then video. Card delivery is bounded and best effort; a
                    # failed/slow cover must still fall through to the video.
                    try:
                        await asyncio.wait_for(_deliver_card(), timeout=12)
                    except Exception as error:
                        logger.warning(f"视频分享卡片等待失败（继续发送视频）：{error}")
                    if len(video_messages) > 1:
                        # Prefer a single QQ merged-forward record so a
                        # multi-video share remains one coherent chat item.
                        if await self._send_video_bundle_from_backend(event, video_messages):
                            with contextlib.suppress(Exception):
                                await self._react_media_result(event, True)
                            return
                        delivered = 0
                        for item in video_messages:
                            if await self._send_video_from_backend(
                                event, item, react_result=False, send_failure_notice=False,
                            ):
                                delivered += 1
                        with contextlib.suppress(Exception):
                            await self._react_media_result(event, delivered == len(video_messages))
                        if delivered != len(video_messages) and delivered == 0:
                            source_id = str(getattr(getattr(event, 'message_obj', None), 'message_id', '') or '')
                            notice = '多视频分享发送失败，未收到 QQ 成功回执。请稍后重试，或点击分享前往平台观看。'
                            with contextlib.suppress(Exception):
                                segments = [{'type': 'text', 'data': {'text': notice}}]
                                if source_id:
                                    segments.insert(0, {'type': 'reply', 'data': {'id': source_id}})
                                await asyncio.wait_for(event.bot.call_action(
                                    'send_private_msg' if event.is_private_chat() else 'send_group_msg',
                                    **({'user_id': int(event.get_sender_id())} if event.is_private_chat()
                                       else {'group_id': int(event.get_group_id())}),
                                    message=segments,
                                ), timeout=15)
                    else:
                        await self._send_video_from_backend(event, video_message)
                    return
                # 主动插话应该像群友自己发言，不挂在触发它的普通消息下面；明确
                # @、引用和私聊等被动问答仍保留原有引用/送达前缀。
                # 媒体结果直接发成可播放视频，不再挂引用；普通对话继续保留
                # 原有引用和 @ 送达前缀。
                prefix = [] if bool(response.get("active_reply")) else self._reply_prefix(event, components)
                async for result in self._deliver_reply_chains(event, reply_chains, prefix):
                    yield result
        finally:
            event.stop_event()

    async def terminate(self):
        if getattr(self, 'video_delivery_cache', None):
            await self.video_delivery_cache.close()
        self.report_stop.set()
        for task in (self.report_task, self.crazy_thursday_task, self.learning_delivery_task,
                     getattr(self, 'merchant_alert_task', None)):
            if task:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
        if self.session and not self.session.closed:
            await self.session.close()
        if self.internal_send_runner:
            await self.internal_send_runner.cleanup()
