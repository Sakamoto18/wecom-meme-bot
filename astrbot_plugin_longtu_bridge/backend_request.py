"""Recover one media API transport failure without replaying QQ sends."""
import asyncio
import logging
import uuid

import aiohttp

logger = logging.getLogger(__name__)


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
    if payload.get('media_share') is not True or not payload.get('message_id'):
        return await read_response(session, url, payload, headers)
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
