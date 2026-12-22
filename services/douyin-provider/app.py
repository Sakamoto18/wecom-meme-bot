import asyncio
import html
import json
import logging
import os
import tempfile
import time
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from playwright.async_api import async_playwright, TimeoutError as PlaywrightTimeoutError, Error as PlaywrightError
from browser_work import browser_pool, sample_cpu, while_connected, metadata_assets, VIDEO, LIVE
from video_search import manual_check, douyin_state
from learning_report import render_report
from tieba_public import read_public as read_tieba_public
from bilibili_watch import watch_page, watch_url, WatchBusyError, WatchSetupError, WatchStartupError
from browser_asr_worker import worker as asr_worker
from profile_guard import acquire_profile
from runtime_config import browser_options, data_path, douyin_profile_path
from xhs_content import clean_author_name, is_note_url, normalize_note, parse_public_note
from xhs_search import search_notes, SearchUnavailable
from work_metadata import PAGE_DATA_SCRIPT, work_id, page_payloads, public_page_payloads, find_work, normalize_work, is_profile_url, ProfileShareError

logger = logging.getLogger('uvicorn.error')
context = None
playwright = None
profile_guard = None
xhs_profile_guard = None
login_page = None
bilibili_browser = None
bilibili_context = None
bilibili_login_page = None
xhs_context = None
xhs_login_page = None
# Each resolve owns a page and its response payloads. Bound browser load while
# allowing independent group shares to progress together; login/context setup
# remains protected by the separate locks below.
douyin_resolve_slots = asyncio.BoundedSemaphore(2)
context_lock = asyncio.Lock()
bilibili_context_lock = asyncio.Lock()
xhs_context_lock = asyncio.Lock()
xhs_resolve_slots = asyncio.BoundedSemaphore(2)
xhs_search_slots = asyncio.BoundedSemaphore(1)
# One full 35s resolve plus page cleanup must fit before a queued request fails.
# HTTP clients allow 85s for queue + resolve + cleanup/transport overhead.
QUEUE_TIMEOUT = 40
RESOLVE_TIMEOUT = 35
NAVIGATION_TIMEOUT_MS = 10000
BILIBILI_NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
XHS_NAVIGATION_TIMEOUT_MS = 15000
XHS_DATA_WAIT_MS = 8000
XHS_HOSTS = ('www.xiaohongshu.com', 'xiaohongshu.com')
XHS_REMOVED_MARKERS = (
    '笔记不存在', '内容不存在', '当前笔记已删除', '该内容已被删除',
    '无法查看该笔记', '页面不见了', '访问的页面不见了',
)
DOUYIN_METADATA_WAIT_SECONDS = 18
DOUYIN_DETAIL_PATH = '/aweme/v1/web/aweme/detail'


def is_real_video_url(url):
    low = str(url or '').lower()
    return low.startswith(('https://', 'http://')) and 'uuu_265.mp4' not in low and any(
        token in low for token in (
            '.mp4', '.m3u8', 'playwm', 'play/',
            'douyinvod.com/', '/video/', 'mime_type=video_',
        )
    )


async def get_context():
    global context, playwright
    async with context_lock:
        if context is not None:
            return context
        if playwright is None:
            playwright = await async_playwright().start()
        try:
            context = await playwright.chromium.launch_persistent_context(
                str(douyin_profile_path()), **browser_options(),
            )
            context.set_default_timeout(3000)
            context.on('close', context_closed)
            return context
        except BaseException:
            await playwright.stop()
            playwright = None
            raise


def context_closed(*_):
    global context, login_page
    context = None
    login_page = None


def bilibili_state_path():
    return data_path('BILIBILI_AUTH_STATE', '/data/bilibili-auth/state.json', 'bilibili-auth/state.json')


def xhs_profile_path():
    return data_path('XHS_PROFILE', '/data/xhs-profile', 'xhs-profile')


async def get_xhs_context():
    """Open the persistent Chromium profile used by the XHS resolver.

    This deliberately reuses the Chromium binary from this provider instead
    of adding a second image.  The profile is separate from Douyin's profile
    so logging in or out of one source cannot invalidate the other account.
    """
    global xhs_context, playwright
    async with xhs_context_lock:
        if xhs_context is not None:
            return xhs_context
        if playwright is None:
            playwright = await async_playwright().start()
        profile = xhs_profile_path()
        profile.mkdir(parents=True, exist_ok=True)
        try:
            xhs_context = await playwright.chromium.launch_persistent_context(
                str(profile), **browser_options(cache=True),
            )
            xhs_context.set_default_timeout(5000)
            xhs_context.on('close', xhs_context_closed)
            return xhs_context
        except BaseException:
            xhs_context = None
            raise


def xhs_context_closed(*_):
    global xhs_context, xhs_login_page
    xhs_context = None
    xhs_login_page = None


def xhs_removed_marker(text):
    body = str(text or '')
    return next((marker for marker in XHS_REMOVED_MARKERS if marker in body), '')


def is_xhs_host(hostname):
    host = str(hostname or '').lower().rstrip('.')
    return host == 'xiaohongshu.com' or host.endswith('.xiaohongshu.com')


def _looks_like_xhs_note(value):
    if not isinstance(value, dict):
        return False
    kind = str(value.get('type') or value.get('noteType') or '').lower()
    return kind in {'normal', 'video', 'image', 'gallery'} or any(
        key in value for key in ('imageList', 'image_list', 'video')
    )


def _find_xhs_note(value, depth=0, seen=None, target_id=''):
    """Find a note object in the initial state or captured API payload."""
    if depth > 8 or value is None:
        return None
    if seen is None:
        seen = set()
    if isinstance(value, dict):
        marker = id(value)
        if marker in seen:
            return None
        seen.add(marker)
        identity = str(value.get('noteId') or value.get('note_id') or value.get('noteID') or '')
        fallback = None
        if _looks_like_xhs_note(value) and (not target_id or identity == target_id):
            try:
                fallback = normalize_note(value)
                if target_id and identity == target_id:
                    return fallback
            except (TypeError, ValueError, KeyError):
                pass
        for key in ('note', 'note_card', 'noteCard', 'noteDetail', 'note_detail'):
            candidate = value.get(key)
            found = _find_xhs_note(candidate, depth + 1, seen, target_id)
            if found:
                return found
        for candidate in value.values():
            found = _find_xhs_note(candidate, depth + 1, seen, target_id)
            if found:
                return found
        if fallback:
            return fallback
    elif isinstance(value, list):
        for candidate in value:
            found = _find_xhs_note(candidate, depth + 1, seen, target_id)
            if found:
                return found
    return None


async def rendered_xhs_author(page):
    """Read the note author's visible profile link as a last metadata fallback."""
    script = """() => {
      const ignored = new Set(['我', '首页', '发现', '通知', '消息', '登录', '注册']);
      const links = [...document.querySelectorAll('a[href*="/user/profile/"]')];
      for (const link of links) {
        const text = (link.innerText || link.textContent || '').trim();
        if (!text || ignored.has(text)) continue;
        const image = link.querySelector('img');
        const avatar = image?.currentSrc || image?.src || image?.getAttribute('data-src') || '';
        return {author: text, avatarUrl: avatar};
      }
      return {author: '', avatarUrl: ''};
    }"""
    with suppress(Exception):
        result = await page.evaluate(script)
        if isinstance(result, dict):
            return {
                'author': clean_author_name(result.get('author')),
                'avatarUrl': str(result.get('avatarUrl') or '').strip()
                if clean_author_name(result.get('author')) else '',
            }
    return {'author': '', 'avatarUrl': ''}


def merge_xhs_author(data, author_data):
    if not isinstance(data, dict):
        return data
    if not isinstance(author_data, dict):
        return data
    return {
        **data,
        'author': clean_author_name(data.get('author')) or author_data.get('author') or '',
        'avatarUrl': (data.get('avatarUrl') if clean_author_name(data.get('author'))
                      else author_data.get('avatarUrl') or '') or '',
    }


async def xhs_login_state():
    """Return login metadata without ever returning cookies or tokens."""
    ctx = await get_xhs_context()
    page = xhs_login_page
    if page is None or page.is_closed():
        pages = [item for item in ctx.pages if not item.is_closed()]
        page = pages[0] if pages else None
    cookies = await ctx.cookies(['https://www.xiaohongshu.com'])
    cookie_names = {str(item.get('name') or '') for item in cookies}
    has_session_cookie = bool(cookie_names & {'web_session', 'a1', 'webId'})
    body = ''
    if page is not None:
        with suppress(Exception):
            body = (await page.locator('body').inner_text())[:8000]
    login_words = ('登录', '扫码登录', '登录后')
    logged_in = has_session_cookie and not any(word in body for word in login_words)
    return {
        'logged_in': logged_in,
        'browser_ready': xhs_context is not None,
        'profile_exists': xhs_profile_path().is_dir(),
        'cookie_count': len(cookies),
    }


async def save_xhs_state():
    """Flush the persistent profile and keep a redacted storage-state backup."""
    profile = xhs_profile_path()
    profile.mkdir(parents=True, exist_ok=True)
    ctx = await get_xhs_context()
    fd, temporary = tempfile.mkstemp(prefix='.state-', suffix='.json', dir=profile)
    os.close(fd)
    state = profile / 'state.json'
    try:
        await ctx.storage_state(path=temporary)
        os.chmod(temporary, 0o600)
        os.replace(temporary, state)
        os.chmod(state, 0o600)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(temporary)
    return state


async def read_xhs_page(ctx, url):
    """Use the current session's HTML before starting an expensive renderer."""
    source = urlsplit(url)
    host = (source.hostname or '').lower()
    if source.scheme not in {'http', 'https'} or source.username or source.password or not any(
        host == domain or host.endswith('.' + domain)
        for domain in ('xiaohongshu.com', 'xhslink.com', 'xhslink.cn')
    ):
        return None
    response = None
    try:
        async with asyncio.timeout(6):
            # Keep the full signed URL and reuse browser cookies. No login gate:
            # public notes remain usable when a session expires.
            response = await ctx.request.get(url, timeout=5000, max_redirects=5, headers={
                'Referer': 'https://www.xiaohongshu.com/',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
                              'AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
            })
            if not response.ok or not is_note_url(response.url):
                return None
            if is_note_url(url) and urlsplit(url).path.rstrip('/').rsplit('/', 1)[-1] != urlsplit(response.url).path.rstrip('/').rsplit('/', 1)[-1]:
                return None
            data = parse_public_note(await response.text(), response.url)
            if data and data.get('author'):
                logger.info('XHS resolve method=session_html')
                return data
    except (TimeoutError, PlaywrightError, ValueError, TypeError, KeyError):
        logger.info('XHS session HTML unavailable; using browser metadata')
    finally:
        if response is not None:
            with suppress(Exception):
                await asyncio.wait_for(response.dispose(), 1)
    return None


async def resolve_xhs_request(url, retrieval=False):
    """Resolve a note in the logged-in browser, preserving author metadata."""
    ctx = await get_xhs_context()
    data = await read_xhs_page(ctx, url)
    if data:
        return data
    page = None
    payloads = []
    response_tasks = set()

    async def capture_response(response):
        try:
            parsed = urlsplit(response.url)
            if not is_xhs_host(parsed.hostname):
                return
            content_type = response.headers.get('content-type', '')
            if response.status != 200:
                return
            if 'json' not in content_type.lower():
                return
            payload = await response.json()
            if len(payloads) < 128:
                payloads.append(payload)
        except Exception:
            return

    def capture(response):
        if not is_xhs_host(urlsplit(response.url).hostname) or response.status != 200 \
                or 'json' not in response.headers.get('content-type', '').lower():
            return
        task = asyncio.create_task(capture_response(response))
        response_tasks.add(task)
        task.add_done_callback(response_tasks.discard)

    async with browser_pool.load('xhs-resolve', VIDEO if retrieval else LIVE):
        try:
            page = await ctx.new_page()
            await page.route('**/*', metadata_assets)
            page.on('response', capture)
            try:
                response = await page.goto(
                    url, wait_until='commit', timeout=XHS_NAVIGATION_TIMEOUT_MS,
                )
            except PlaywrightTimeoutError:
                logger.warning('XHS navigation deadline reached; inspecting rendered page')
                response = None
            await page.wait_for_timeout(800)
            deadline = time.monotonic() + XHS_DATA_WAIT_MS / 1000
            html_text = ''
            canonical = page.url
            target_id = urlsplit(canonical).path.rstrip('/').rsplit('/', 1)[-1]
            author_data = {'author': '', 'avatarUrl': ''}
            author_checked_at = 0.0
            while time.monotonic() < deadline:
                # Captures finish independently; a slow analytics/API body must not
                # block already available note state or consume the whole deadline.
                canonical = page.url
                target_id = urlsplit(canonical).path.rstrip('/').rsplit('/', 1)[-1]
                if time.monotonic() - author_checked_at >= 1.0:
                    author_checked_at = time.monotonic()
                    with suppress(Exception):
                        rendered = await asyncio.wait_for(rendered_xhs_author(page), 1)
                        author_data = {
                            'author': author_data.get('author') or rendered.get('author') or '',
                            'avatarUrl': author_data.get('avatarUrl') or rendered.get('avatarUrl') or '',
                        }
                # Prefer structured note/API data over OG metadata so a video
                # cover is never returned as a gallery before its stream arrives.
                with suppress(Exception):
                    state = await asyncio.wait_for(page.evaluate('() => window.__INITIAL_STATE__ || null'), 1)
                    parsed = _find_xhs_note(state, target_id=target_id)
                    if parsed:
                        return merge_xhs_author(parsed, author_data)
                with suppress(Exception):
                    for script in await asyncio.wait_for(page.locator('script').all_text_contents(), 1):
                        source = script.strip()
                        if not source or not source.startswith(('{', '[')):
                            continue
                        parsed = _find_xhs_note(json.loads(source), target_id=target_id)
                        if parsed:
                            return merge_xhs_author(parsed, author_data)
                for payload in payloads:
                    parsed = _find_xhs_note(payload, target_id=target_id)
                    if parsed:
                        return merge_xhs_author(parsed, author_data)
                await page.wait_for_timeout(250)
            html_text = await page.content()
            if is_note_url(canonical):
                with suppress(Exception):
                    parsed = parse_public_note(html_text, canonical)
                    if parsed:
                        return merge_xhs_author(parsed, author_data)
            marker = xhs_removed_marker(await page.locator('body').inner_text())
            if marker:
                raise ValueError(f'content_removed: 小红书提示「{marker}」')
            status = await xhs_login_state()
            if not status['logged_in']:
                raise ValueError('小红书登录态无效，请访问 /xhs-login.png 扫码登录')
            logger.warning('XHS page no data payloads=%d', len(payloads))
            raise ValueError('小红书页面未返回可用笔记数据')
        finally:
            if page is not None:
                page.remove_listener('response', capture)
                with suppress(Exception):
                    await asyncio.wait_for(page.close(), 2)
            for task in response_tasks:
                task.cancel()
            await asyncio.gather(*response_tasks, return_exceptions=True)


async def get_bilibili_context():
    """Open a temporary Chromium context backed by a small storage-state file.

    The Douyin provider already owns the Chromium binary. Bilibili does not get
    another image or a full user-data directory: only cookies/local storage are
    persisted in ``BILIBILI_AUTH_STATE``.
    """
    global bilibili_browser, bilibili_context, playwright
    async with bilibili_context_lock:
        if bilibili_context is not None:
            return bilibili_context
        if playwright is None:
            playwright = await async_playwright().start()
        if bilibili_browser is None:
            bilibili_browser = await playwright.chromium.launch(
                **browser_options(cache=True),
            )
        state = bilibili_state_path()
        kwargs = {'viewport': {'width': 1440, 'height': 1000}}
        if state.is_file() and state.stat().st_size > 0:
            kwargs['storage_state'] = str(state)
        try:
            bilibili_context = await bilibili_browser.new_context(**kwargs)
        except Exception as error:
            # A truncated state file must not stop the whole Douyin provider.
            logger.warning('Bilibili storage state invalid; starting a clean context: %s', error)
            kwargs.pop('storage_state', None)
            bilibili_context = await bilibili_browser.new_context(**kwargs)
        bilibili_context.set_default_timeout(5000)
        bilibili_context.on('close', bilibili_context_closed)
        return bilibili_context


def bilibili_context_closed(*_):
    global bilibili_context, bilibili_login_page
    bilibili_context = None
    bilibili_login_page = None


async def reset_bilibili_context(failed_context):
    """Reset only the stalled B站 browser; persisted login state remains on disk."""
    global bilibili_browser, bilibili_context
    async with bilibili_context_lock:
        if bilibili_context is not failed_context:
            return
        browser = bilibili_browser
        bilibili_context_closed()
        bilibili_browser = None
        if browser is not None:
            with suppress(Exception):
                await asyncio.wait_for(browser.close(), 5)


async def bilibili_login_state():
    ctx = await get_bilibili_context()
    try:
        response = await ctx.request.get(
            BILIBILI_NAV_URL,
            headers={
                'referer': 'https://www.bilibili.com/',
                'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
            },
            timeout=5000,
        )
        if not response.ok:
            return {'logged_in': False, 'code': response.status, 'message': 'nav_http_error'}
        payload = await response.json()
        data = payload.get('data') if isinstance(payload, dict) else {}
        return {
            'logged_in': payload.get('code') == 0 and bool(data.get('isLogin')),
            'code': payload.get('code'),
            'message': payload.get('message', ''),
        }
    except Exception as error:
        return {'logged_in': False, 'code': None, 'message': type(error).__name__}


async def save_bilibili_state():
    state = bilibili_state_path()
    state.parent.mkdir(parents=True, exist_ok=True)
    state.parent.chmod(0o700)
    ctx = await get_bilibili_context()
    fd, temporary = tempfile.mkstemp(prefix='.state-', suffix='.json', dir=state.parent)
    os.close(fd)
    try:
        await ctx.storage_state(path=temporary)
        os.chmod(temporary, 0o600)
        os.replace(temporary, state)
        os.chmod(state, 0o600)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(temporary)
    return state


async def bilibili_cookie_header():
    if not bilibili_state_path().is_file():
        return {'logged_in': False, 'code': None, 'message': 'state_file_missing', 'cookie': ''}
    status = await bilibili_login_state()
    if not status['logged_in']:
        return status | {'cookie': ''}
    ctx = await get_bilibili_context()
    cookies = await ctx.cookies(['https://www.bilibili.com', 'https://api.bilibili.com'])
    header = '; '.join(
        f"{item['name']}={item['value']}"
        for item in cookies
        if item.get('name') and item.get('value')
    )
    if header:
        await save_bilibili_state()
    return status | {'cookie': header}


@asynccontextmanager
async def lifespan(app):
    global profile_guard, xhs_profile_guard
    # This lock is held for the entire process lifetime, including browser startup.
    profile_guard = acquire_profile(douyin_profile_path())
    xhs_profile_guard = None
    monitor = asyncio.create_task(sample_cpu(browser_pool))
    try:
        xhs_profile_guard = acquire_profile(xhs_profile_path())
        await get_context()
        logger.info('Douyin browser ready; persistent login profile preserved')
        yield
    finally:
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        await manual_check.close()
        await asr_worker.close()
        if bilibili_context is not None:
            with suppress(Exception):
                await asyncio.wait_for(bilibili_context.close(), 5)
        if bilibili_browser is not None:
            with suppress(Exception):
                await asyncio.wait_for(bilibili_browser.close(), 5)
        if xhs_context is not None:
            with suppress(Exception):
                await asyncio.wait_for(xhs_context.close(), 5)
        if context is not None:
            with suppress(Exception):
                await asyncio.wait_for(context.close(), 5)
        if playwright is not None:
            await playwright.stop()
        if xhs_profile_guard is not None:
            xhs_profile_guard.close()
        profile_guard.close()


app = FastAPI(lifespan=lifespan)


class TiebaReadRequest(BaseModel):
    kind: str = Field(pattern=r'^(list|thread)$')
    forum: str = Field(pattern=r'^(抗压背锅|孙笑川)$')
    page: int = Field(default=1, ge=1, le=1_000_000)
    threadId: str = Field(default='', max_length=30)
    sort: str = Field(default='latest', pattern=r'^(latest|active)$')


@app.post('/tieba/read')
async def tieba_read(body: TiebaReadRequest):
    try:
        return await asyncio.wait_for(read_tieba_public(body.kind, body.forum, body.page, body.threadId, body.sort), 45)
    except Exception as error:
        # Do not expose response bodies, cookies or verification redirects.
        reason = str(error) if isinstance(error, ValueError) else type(error).__name__
        return JSONResponse({'ok': False, 'error': reason[:200]}, status_code=503)


class Req(BaseModel):
    url: str
    retrieval: bool = False


@app.get('/healthz')
async def health():
    ready = context is not None
    return JSONResponse({'status': 'ok' if ready else 'unavailable', 'browser_ready': ready,
                         'xhs_profile': str(xhs_profile_path()),
                         'xhs_browser_ready': xhs_context is not None},
                        status_code=200 if ready else 503)


@app.get('/login.png')
async def login_png():
    global login_page
    page = manual_check.current()
    if page:
        return Response(await page.screenshot(type='png', full_page=False), media_type='image/png')
    ctx = await get_context()
    if login_page is None or login_page.is_closed():
        login_page = await ctx.new_page()
        expire_login_page(login_page)
        await login_page.goto('https://www.douyin.com/', wait_until='domcontentloaded', timeout=20000)
    return Response(await login_page.screenshot(type='png', full_page=False), media_type='image/png')


_login_timers = set()


def expire_login_page(page):
    async def expire():
        await asyncio.sleep(300)
        with suppress(Exception):
            await asyncio.wait_for(page.close(), 2)
    task = asyncio.create_task(expire())
    _login_timers.add(task)
    task.add_done_callback(_login_timers.discard)


@app.get('/login-status')
async def login_status():
    page = manual_check.current() or login_page
    try:
        state = await asyncio.wait_for(douyin_state(page), 2)
    except Exception:
        state = 'unknown'
    return {'logged_in': {'logged_in': True, 'login_required': False}.get(state),
            'state': state, 'manual_check': bool(manual_check.current()), 'browser_ready': context is not None}


@app.get('/bilibili-login.png')
async def bilibili_login_png():
    global bilibili_login_page
    ctx = await get_bilibili_context()
    if bilibili_login_page is None or bilibili_login_page.is_closed():
        bilibili_login_page = await ctx.new_page()
        expire_login_page(bilibili_login_page)
        await bilibili_login_page.goto('https://www.bilibili.com/', wait_until='domcontentloaded', timeout=20000)
    return Response(await bilibili_login_page.screenshot(type='png', full_page=False), media_type='image/png')


@app.get('/bilibili-login-status')
async def bilibili_login_status():
    status = await bilibili_login_state()
    status['state_file'] = bilibili_state_path().is_file()
    return status


@app.post('/bilibili-save-session')
async def bilibili_save_session():
    status = await bilibili_login_state()
    if not status['logged_in']:
        return JSONResponse(status | {'saved': False}, status_code=409)
    state = await save_bilibili_state()
    return {'logged_in': True, 'saved': True, 'state_file': str(state)}


class LearningReportItem(BaseModel):
    bvid: str = Field(pattern=r'^BV[0-9A-Za-z]{10}$')
    title: str = Field(max_length=300)
    status: str = Field(max_length=20)
    term: str = Field(default='', max_length=100)
    meaning: str = Field(default='', max_length=4000)
    usage: list[str] = Field(default_factory=list, max_length=10)
    replyHooks: list[str] = Field(default_factory=list, max_length=10)
    error: str = Field(default='', max_length=1000)
    seconds: float = Field(default=0, ge=0, le=10000)
    audioStatus: str = Field(default='', max_length=1000)


class LearningReportRequest(BaseModel):
    items: list[LearningReportItem] = Field(default_factory=list, max_length=10)
    text: str = Field(min_length=1, max_length=30000)


@app.post('/learning-report.png')
async def learning_report(body: LearningReportRequest):
    ctx = await get_bilibili_context()
    try:
        return Response(await render_report(bilibili_browser, body.text, [item.model_dump() for item in body.items], ctx), media_type='image/png')
    except (ValueError, PlaywrightError, TimeoutError) as error:
        return JSONResponse({'error': str(error) or '报告图片生成超时'}, status_code=502)


class BilibiliWatchRequest(BaseModel):
    url: str
    seconds: int = Field(default=27, ge=2, le=300)


@app.post('/bilibili-watch')
async def bilibili_watch(body: BilibiliWatchRequest, request: Request):
    try:
        watch_url(body.url)
        # Use the saved browser session directly. Public videos can still play
        # when nav temporarily rejects it; only actual player progress is evidence.
        for attempt in range(2):
            try:
                ctx = await get_bilibili_context()
            except (PlaywrightError, TimeoutError) as error:
                raise WatchStartupError(f'浏览器启动失败：{type(error).__name__}') from error
            try:
                result = await watch_page(ctx, body.url, body.seconds, request.is_disconnected)
                break
            except WatchSetupError:
                await reset_bilibili_context(ctx)
                if attempt:
                    raise
                logger.warning('Bilibili browser setup stalled; retrying once with a fresh context')
        with suppress(Exception):
            await save_bilibili_state()
        return result
    except WatchBusyError as error:
        logger.warning('Bilibili browser watch busy: %s', error)
        return JSONResponse({'error': str(error), 'code': 'WATCH_BUSY'}, status_code=503)
    except WatchStartupError as error:
        logger.warning('Bilibili player startup failed: %s', str(error)[:300])
        return JSONResponse({'error': str(error)[:300], 'code': 'WATCH_STARTUP_FAILED'}, status_code=502)
    except (ValueError, PlaywrightError, TimeoutError) as error:
        logger.warning('Bilibili browser watch failed: %s', str(error)[:300])
        return JSONResponse({'error': str(error)[:300] or '网页观看超时'}, status_code=502)


@app.get('/bilibili-cookie')
async def bilibili_cookie():
    # Internal Docker-network endpoint. Never log or expose the cookie in any
    # status response; qq-bot consumes it only for the upstream API call.
    status = await bilibili_cookie_header()
    return JSONResponse(status if status.get('cookie') else {k: v for k, v in status.items() if k != 'cookie'},
                        status_code=200 if status.get('logged_in') and status.get('cookie') else 401)


@app.get('/xhs-login.png')
async def xhs_login_png():
    global xhs_login_page
    ctx = await get_xhs_context()
    if xhs_login_page is None or xhs_login_page.is_closed():
        xhs_login_page = await ctx.new_page()
        expire_login_page(xhs_login_page)
        await xhs_login_page.goto(
            'https://www.xiaohongshu.com/',
            wait_until='domcontentloaded', timeout=XHS_NAVIGATION_TIMEOUT_MS,
        )
    return Response(await xhs_login_page.screenshot(type='png', full_page=False), media_type='image/png')


@app.get('/xhs-login-status')
async def xhs_login_status():
    return await xhs_login_state()


@app.post('/xhs-save-session')
async def xhs_save_session():
    status = await xhs_login_state()
    if not status['logged_in']:
        return JSONResponse(status | {'saved': False}, status_code=409)
    state = await save_xhs_state()
    return {'logged_in': True, 'saved': True, 'state_file': str(state)}


@app.post('/xhs/resolve')
async def xhs_resolve(req: Req):
    started = time.monotonic()
    stage = 'queue'
    try:
        await asyncio.wait_for(xhs_resolve_slots.acquire(), QUEUE_TIMEOUT)
        try:
            logger.info('XHS resolve start queue_ms=%d', (time.monotonic() - started) * 1000)
            stage = 'resolve'
            async with asyncio.timeout(RESOLVE_TIMEOUT):
                if getattr(req, 'retrieval', False):
                    data = await resolve_xhs_request(req.url, retrieval=True)
                else:
                    data = await resolve_xhs_request(req.url)
            logger.info('XHS resolve ok duration_ms=%d kind=%s images=%d author=%s',
                        (time.monotonic() - started) * 1000,
                        data.get('media_type', ''), len(data.get('images') or []),
                        bool(data.get('author')))
            return {'status': 'success', 'data': data}
        finally:
            xhs_resolve_slots.release()
    except TimeoutError:
        logger.warning('XHS resolve timeout stage=%s duration_ms=%d', stage, (time.monotonic() - started) * 1000)
        return {'status': 'failed', 'msg': f'小红书 Provider 超时 stage={stage}'}
    except Exception as error:
        reason = str(error).strip() or type(error).__name__
        removed = reason.startswith('content_removed')
        logger.warning('XHS resolve %s reason=%s', 'removed' if removed else 'failed', reason[:200])
        return {'status': 'failed', 'removed': removed, 'msg': reason[:300]}


class VideoLookup(BaseModel):
    provider: str = Field(pattern='^(bilibili|douyin|xiaohongshu)$')
    query: str = Field(default='', max_length=240)
    visual: bool = False
    sample_id: str = Field(default='', max_length=40)


_video_slots = {'bilibili': asyncio.Semaphore(1), 'douyin': asyncio.Semaphore(1),
                'xiaohongshu': asyncio.Semaphore(1)}


@app.post('/video/search')
async def video_lookup(req: VideoLookup, request: Request):
    return await while_connected(request, run_video_lookup(req))


async def search_context(factory):
    # Browser startup owns a persistent profile. Finish that shared startup
    # even if its first search disconnects, without opening the search tab.
    task = asyncio.create_task(factory())
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await asyncio.gather(task, return_exceptions=True)
        raise


async def run_video_lookup(req: VideoLookup):
    from video_search import search_videos, sample_video
    site = req.provider
    context_for = {'bilibili': get_bilibili_context, 'douyin': get_context,
                   'xiaohongshu': get_xhs_context}
    if site not in context_for or not (req.query.strip() or req.sample_id):
        return {'status': 'failed', 'code': 'invalid'}
    slot = _video_slots[site]
    if site == 'douyin' and not req.sample_id and manual_check.current():
        return {'status': 'failed', 'code': 'challenge'}
    try:
        async with asyncio.timeout(36 if req.sample_id else 32), slot, browser_pool.load('video-' + site, VIDEO):
            if req.sample_id:
                frames = await sample_video(context_for[site], site, req.sample_id)
                return {'status': 'success', 'frames': frames}
            ctx = await search_context(context_for[site])
            rows = await search_videos(ctx, site, req.query.strip(), req.visual)
            return {'status': 'success', 'results': rows}
    except SearchUnavailable as error:
        return {'status': 'failed', 'code': error.code}
    except (TimeoutError, PlaywrightTimeoutError):
        return {'status': 'failed', 'code': 'timeout'}
    except Exception as error:
        logger.warning('Video search %s failed (%s)', site, type(error).__name__)
        return {'status': 'failed', 'code': 'unavailable'}


class XhsSearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=240)
    limit: int = Field(default=3, ge=1, le=3)
    include_comments: bool = False
    read_images: bool = False
    priority: int = Field(default=1, ge=1, le=4)


@app.post('/xhs/search')
async def xhs_search(req: XhsSearchRequest, request: Request):
    return await while_connected(request, run_xhs_search(req))


async def run_xhs_search(req: XhsSearchRequest):
    try:
        async with asyncio.timeout(35), xhs_search_slots:
            if xhs_context is None:
                async with browser_pool.load('xhs-start', req.priority):
                    ctx = await search_context(get_xhs_context)
            else:
                ctx = xhs_context
            return await search_notes(ctx, req.query.strip(), limit=req.limit,
                                      include_comments=req.include_comments, read_images=req.read_images, priority=req.priority)
    except SearchUnavailable as error:
        return {'status': 'failed', 'code': error.code}
    except TimeoutError:
        return {'status': 'failed', 'code': 'timeout'}
    except Exception:
        # Do not log browser exceptions: they can contain signed URLs/session data.
        logger.warning('XHS search unavailable')
        return {'status': 'failed', 'code': 'unavailable'}


# 作品被删或下架时，抖音整页只给一句提示。把这种情况和"我们没抓到"分开，
# 否则每次都要人去翻页面才能确认不是解析逻辑坏了。
REMOVED_MARKERS = (
    '你要观看的图文不存在',
    '你要观看的视频不存在',
    '你要观看的内容不存在',
    '作品不存在',
    '视频不存在',
    '已被作者删除',
    '内容已被删除',
)
REMOVED_REASON_PREFIX = 'content_removed'


def removed_marker(text):
    """页面文案里是否有"内容不存在"的明确说法。"""
    body = str(text or '')
    return next((marker for marker in REMOVED_MARKERS if marker in body), '')


async def read_public_page(ctx, url):
    """Try the public mobile share data before spending CPU on a full page."""
    source = urlsplit(url)
    host = (source.hostname or '').lower().rstrip('.')
    if source.scheme not in {'http', 'https'} or not any(
        host == domain or host.endswith('.' + domain)
        for domain in ('douyin.com', 'iesdouyin.com')
    ):
        return None
    target_id = work_id(url)
    if target_id:
        kind = 'slides' if '/note/' in source.path or '/slides/' in source.path else 'video'
        url = f'https://www.iesdouyin.com/share/{kind}/{target_id}/'
    response = None
    try:
        async with asyncio.timeout(5):
            response = await ctx.request.get(url, timeout=4000, max_redirects=5, headers={
                'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) '
                              'AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1',
            })
            if is_profile_url(response.url):
                raise ProfileShareError()
            if not response.ok:
                return None
            target_id = target_id or work_id(response.url)
            if not target_id:
                return None
            for payload in public_page_payloads(await response.text()):
                detail = find_work(payload, target_id)
                data = normalize_work(detail, target_id) if detail else None
                if data:
                    return {'status': 'success', 'data': data}
    except (TimeoutError, PlaywrightError, ValueError, TypeError, KeyError):
        # No login gate and no guessed media URL. The existing browser path can
        # still use its persistent login if the public page is unavailable.
        logger.info('Douyin public page unavailable; using browser metadata')
    finally:
        if response is not None:
            with suppress(Exception):
                await asyncio.wait_for(response.dispose(), 1)
    return None


async def read_page(page, url, payloads, state):
    state['stage'] = 'navigation'
    target_id = work_id(url)
    try:
        response = await page.goto(url, wait_until='domcontentloaded', timeout=NAVIGATION_TIMEOUT_MS)
        if response and is_profile_url(response.url):
            raise ProfileShareError()
        target_id = target_id or work_id(response.url if response else page.url)
    except PlaywrightTimeoutError:
        logger.warning('Douyin navigation deadline reached; inspecting work metadata')
    target_id = target_id or work_id(page.url)
    state['stage'] = 'work_metadata'
    # Short-link pages now hydrate the authoritative aweme_detail response
    # asynchronously.  Waiting on a fixed polling interval used to race the
    # response-capture task, especially on www-hj.douyin.com.
    deadline = time.monotonic() + globals().get('DOUYIN_METADATA_WAIT_SECONDS', 8)
    capture_event = state.get('capture_event')
    snapshot_task = None
    snapshot = {}
    state['target_id'] = target_id
    try:
        while time.monotonic() < deadline:
            if not target_id and is_profile_url(page.url):
                raise ProfileShareError()
            target_id = target_id or work_id(page.url)
            state['target_id'] = target_id
            # A response body may take seconds to arrive. Never wait_for() its
            # capture task with a polling timeout: that cancels the download.
            # Consume captured details before asking a busy renderer for DOM data.
            for payload in [*payloads, *page_payloads(snapshot)]:
                detail = find_work(payload, target_id)
                if detail:
                    data = normalize_work(detail, target_id)
                    if data:
                        logger.info('Douyin work verified id=%s kind=%s', target_id, data['media_type'])
                        return {'status': 'success', 'data': data}
            snapshot = {}
            if snapshot_task is not None and snapshot_task.done():
                try:
                    snapshot = snapshot_task.result()
                except PlaywrightError as error:
                    # A short-link redirect can replace the document mid-read.
                    if ('Execution context was destroyed' not in str(error)
                            and 'Cannot find context' not in str(error)):
                        raise
                finally:
                    snapshot_task = None
                if snapshot:
                    continue
            if snapshot_task is None:
                snapshot_task = asyncio.create_task(page.evaluate(PAGE_DATA_SCRIPT))
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            # Do not let an unresponsive renderer hide an already captured API
            # response. Keep one DOM read in flight and check both every 250ms.
            if capture_event is not None:
                capture_event.clear()
                with suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(capture_event.wait(), min(0.25, remaining))
            else:
                await asyncio.sleep(min(0.25, remaining))
    finally:
        if snapshot_task is not None:
            snapshot_task.cancel()
            await asyncio.gather(snapshot_task, return_exceptions=True)
    marker = ''
    with suppress(TimeoutError, PlaywrightError):
        marker = removed_marker(await asyncio.wait_for(
            page.evaluate('() => document.body?.innerText || ""'), 1,
        ))
    if marker:
        raise ValueError(f'{REMOVED_REASON_PREFIX}: 抖音提示「{marker}」')
    raise ValueError('work_metadata_unavailable: 未取得当前作品的完整类型和资源，请稍后重试')


@app.post('/resolve')
async def resolve(req: Req):
    started = time.monotonic()
    state = {'stage': 'queue'}
    page = None
    acquired = False
    source = urlsplit(req.url)
    label = source.netloc + source.path  # Never log cookies or signed query parameters.
    try:
        if is_profile_url(req.url):
            raise ProfileShareError()
        await asyncio.wait_for(douyin_resolve_slots.acquire(), QUEUE_TIMEOUT)
        acquired = True
        logger.info('Douyin resolve start source=%s queue_ms=%d', label, (time.monotonic()-started)*1000)
        async with asyncio.timeout(RESOLVE_TIMEOUT):
            state['stage'] = 'browser'
            ctx = await get_context()
            state['stage'] = 'public_page'
            result = await read_public_page(ctx, req.url)
            state['method'] = 'public_html' if result else 'browser'
            if result is None:
                async with browser_pool.load('douyin-resolve', VIDEO if getattr(req, 'retrieval', False) else LIVE):
                    page = await ctx.new_page()
                    await page.route('**/*', metadata_assets)
                    payloads = []
                    capture_tasks = set()
                    capture_event = asyncio.Event()

                    async def capture_detail(response):
                        parsed = urlsplit(response.url)
                        host = (parsed.hostname or '').lower().rstrip('.')
                        if not (host == 'douyin.com' or host.endswith('.douyin.com')):
                            return
                        if parsed.path.rstrip('/') != globals().get(
                            'DOUYIN_DETAIL_PATH', '/aweme/v1/web/aweme/detail',
                        ):
                            return
                        if response.status != 200:
                            return
                        with suppress(Exception):
                            payload = await response.json()
                            if len(payloads) < 20:
                                payloads.append(payload)
                                capture_event.set()

                    def capture(response):
                        task = asyncio.create_task(capture_detail(response))
                        capture_tasks.add(task)
                        task.add_done_callback(capture_tasks.discard)

                    state['payloads'] = payloads
                    state['capture_event'] = capture_event
                    page.on('response', capture)
                    try:
                        result = await read_page(page, req.url, payloads, state)
                    finally:
                        page.remove_listener('response', capture)
                        for task in capture_tasks:
                            task.cancel()
                        await asyncio.gather(*capture_tasks, return_exceptions=True)
        logger.info('Douyin resolve ok source=%s duration_ms=%d kind=%s cover=%s images=%d method=%s',
                    label, (time.monotonic()-started)*1000,
                    result['data'].get('media_type', ''), bool(result['data']['cover']),
                    len(result['data'].get('images') or []), state['method'])
        return result
    except ProfileShareError:
        logger.info('Douyin profile share has no selected work source=%s duration_ms=%d',
                    label, (time.monotonic() - started) * 1000)
        return {'status': 'failed', 'code': 'DOUYIN_PROFILE_SHARE',
                'msg': '这是抖音用户主页，请打开具体视频或图文，再复制作品的分享链接。'}
    except TimeoutError:
        logger.warning('Douyin resolve timeout source=%s stage=%s duration_ms=%d id=%s details=%d',
                       label, state['stage'], (time.monotonic()-started)*1000,
                       state.get('target_id', ''), len(state.get('payloads', [])))
        return {'status': 'failed', 'msg': f"抖音 Provider 超时 stage={state['stage']}"}
    except Exception as error:
        # 原因要带出去。只回类型名的话，"作品被删了"和"页面没加载完"在上游
        # 看起来都是 (ValueError)，排查时只能靠人去翻页面。
        reason = str(error).strip() or type(error).__name__
        removed = reason.startswith('content_removed')
        logger.warning('Douyin resolve %s source=%s stage=%s reason=%s',
                       'removed' if removed else 'failed',
                       label, state['stage'], reason[:160])
        return {
            'status': 'failed',
            'removed': removed,
            'msg': f"抖音 Provider 失败 stage={state['stage']}：{reason}"[:300],
        }
    finally:
        if page is not None:
            with suppress(Exception):
                await asyncio.wait_for(page.close(), 2)
        if acquired:
            douyin_resolve_slots.release()
