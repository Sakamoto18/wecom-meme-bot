"""Recover backend results without re-executing jobs or replaying QQ sends."""
import asyncio
import logging
import time
import uuid
from typing import NamedTuple
from weakref import WeakKeyDictionary

import aiohttp

logger = logging.getLogger(__name__)
REPLY_REQUEST_SECONDS = 35
REPLY_MAX_WAIT_SECONDS = 900


class _ReplyWindow(NamedTuple):
    expires: float
    ids: frozenset
    bare: bool


_windows = WeakKeyDictionary()


def _track_reply(session, payload):
    """Mirror the bounded QQ follow-up scope for transport recovery only."""
    key = tuple(str(payload.get(field) or '').strip()
                for field in ('bot_user_id', 'group_id', 'user_id'))
    if payload.get('message_type') != 'group' or not all(key):
        return None
    bot = key[0]
    mentions = {str(item.get('user_id')) for item in payload.get('mentions') or []}
    quoted = str(payload.get('quoted_user_id') or '')
    bare = bool(payload.get('pure_bot_mention'))
    if (mentions - {bot} or (quoted and quoted != bot)
            or any(payload.get(field) for field in ('forwarded_text', 'quoted_forwarded_text',
                                                     'forward_image_base64s', 'quoted_forward_image_base64s'))
            or str(payload.get('text') or '').lstrip().startswith('/')):
        return None
    now = time.monotonic()
    windows = _windows.setdefault(session, {})
    pending = windows.get(key)
    previous = pending[-1] if pending else None
    if previous and previous.expires < now:
        del windows[key]
        previous = None
    if not previous and not (bare or bot in mentions or quoted == bot):
        return None
    if previous and ((bare and not previous.bare)
                     or not (bare or payload.get('text') or payload.get('image_base64s')
                             or payload.get('quoted_image_base64s'))):
        return None
    ids = previous.ids if previous else frozenset()
    message_id = str(payload['message_id'])
    if message_id in ids or len(ids) >= 5:
        return None
    if not previous and len(windows) >= 1000:
        del windows[next(iter(windows))]
    window = _ReplyWindow(now + (30 if bare else 120), ids | {message_id}, bare)
    # A bare @ only opens a window. Once a candidate arrives it has no
    # in-flight answer of its own to protect.
    if not previous or previous.bare:
        pending = windows[key] = []
    pending.append(window)
    return windows, key, pending, window


async def request_reply(session, url, payload, headers):
    request_id = uuid.uuid4().hex
    headers = {**headers, 'X-Longtu-Reply-Request': request_id}
    poll_url = url.rsplit('/', 1)[0] + '/reply-result'
    polling = False
    failures = 0
    try:
        async with asyncio.timeout(REPLY_MAX_WAIT_SECONDS), aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=REPLY_REQUEST_SECONDS),
            connector=aiohttp.TCPConnector(force_close=True),
        ) as fresh:
            while True:
                try:
                    async with fresh.request(
                        'GET' if polling else 'POST', poll_url if polling else url,
                        headers=headers, **({'params': {'request_id': request_id}} if polling else {'json': payload}),
                    ) as response:
                        if response.status not in (200, 202):
                            raise RuntimeError(f'QQ Bot API 返回 HTTP {response.status}')
                        body = await response.json(content_type=None)
                        if not body.get('ok') or not isinstance(body.get('messages'), list):
                            raise RuntimeError('QQ Bot API 返回格式无效')
                        if response.status == 200:
                            if body.get('mode') == 'reply-pending':
                                raise RuntimeError('QQ Bot API 续取状态无效')
                            return body
                        if body.get('mode') != 'reply-pending' or body.get('request_id') != request_id:
                            raise RuntimeError('QQ Bot API 续取标识不一致')
                        polling = True
                        failures = 0
                except (aiohttp.ClientOSError, aiohttp.ServerDisconnectedError,
                        aiohttp.ClientPayloadError, asyncio.TimeoutError) as error:
                    if isinstance(error, aiohttp.ClientSSLError) or failures >= 2:
                        raise
                    failures += 1
                    logger.warning('回复连接中断，续取同一任务：group=%s message=%s error=%s',
                                   payload.get('group_id', ''), payload['message_id'], type(error).__name__)
                # Successful long polls normally wait 20s on the server. Also
                # bound retry/poll frequency if a proxy responds immediately.
                await asyncio.sleep(.2)
    except asyncio.TimeoutError as error:
        raise RuntimeError('回复结果续取超时；未重新执行模型任务') from error


async def read_response(session, url, payload, headers):
    async with session.post(url, json=payload, headers=headers) as response:
        if response.status != 200:
            detail = (await response.text())[:500]
            raise RuntimeError(f"QQ Bot API 返回 HTTP {response.status}: {detail}")
        body = await response.json(content_type=None)
        if not body.get("ok") or not isinstance(body.get("messages"), list):
            raise RuntimeError("QQ Bot API 返回格式无效")
        return body


async def request_backend(session, url, token, payload):
    headers = {"Authorization": f"Bearer {token}"}
    if not payload.get('message_id'):
        return await read_response(session, url, payload, headers)
    if payload.get('media_share') is not True:
        tracked = _track_reply(session, payload)
        # Node alone decides whether to merge and reply. Never rewrite observe_only.
        if tracked is None:
            if payload.get('observe_only') is True:
                return await read_response(session, url, payload, headers)
            return await request_reply(session, url, payload, headers)
        windows, key, pending, window = tracked
        waiting = False
        try:
            result = await request_reply(session, url, payload, headers)
            waiting = result.get('mode') == 'awaiting-followup'
            return result
        finally:
            # Node may treat an apparent follow-up as an independent repeat
            # or command. Leave every other in-flight request protected.
            if not waiting and windows.get(key) is pending:
                pending.remove(window)
                if not pending:
                    del windows[key]
    headers['X-Longtu-Media-Request'] = uuid.uuid4().hex
    # A fresh local connection avoids races with the server closing an idle
    # pooled socket. Both attempts share one deadline and one replay token.
    async with asyncio.timeout(session.timeout.total):
        for attempt in range(2):
            try:
                async with aiohttp.ClientSession(
                    timeout=session.timeout,
                    connector=aiohttp.TCPConnector(force_close=True),
                ) as fresh:
                    return await read_response(fresh, url, payload, headers)
            except (aiohttp.ClientOSError, aiohttp.ServerDisconnectedError,
                    aiohttp.ClientPayloadError) as error:
                if attempt or isinstance(error, aiohttp.ClientSSLError):
                    raise
                logger.warning(
                    '媒体后端连接中断，使用同一请求标识补试一次：group=%s message=%s error=%s',
                    payload.get('group_id', ''), payload['message_id'], type(error).__name__,
                )
                await asyncio.sleep(.2)
