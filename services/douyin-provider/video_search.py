"""Search the three providers' own sites. No generic URL or browser RPC."""
import asyncio
import base64
import json
import logging
import re
import time
from contextlib import suppress
from urllib.parse import parse_qs, quote, unquote, urlencode, urlsplit

from browser_work import metadata_assets as search_assets, search_page
from xhs_search import PageCapture, SearchUnavailable, close_page, page_gate, search_cards, text

SITES = {'bilibili': 'www.bilibili.com', 'douyin': 'www.douyin.com',
         'xiaohongshu': 'www.xiaohongshu.com'}
# Keep page URLs issued by search server-side. Sampling never opens a client-supplied URL.
_issued = {}
_sample_slot = asyncio.Semaphore(1)


def search_url(site, query):
    if site == 'bilibili':
        return 'https://search.bilibili.com/video?' + urlencode({'keyword': query})
    if site == 'douyin':
        if query.strip() in {'.', '..'}:
            raise SearchUnavailable('invalid')
        return 'https://www.douyin.com/search/' + quote(query, safe='') + '?type=video'
    if site == 'xiaohongshu':
        return 'https://www.xiaohongshu.com/search_result?' + urlencode(
            {'keyword': query, 'source': 'web_explore_feed'})
    raise SearchUnavailable('unsupported')


def native_rows(site, rows):
    results = {}
    for row in rows[:40]:
        path = urlsplit(row.get('url') or '')
        if site == 'bilibili':
            match = re.fullmatch(r'/video/(BV[0-9a-zA-Z]{10})/?', path.path)
        else:
            match = re.fullmatch(r'/video/([0-9]{8,24})/?', path.path)
        if not match or path.netloc != SITES[site] or path.scheme != 'https':
            continue
        identity = match[1]
        if identity in results or not text(row.get('title')):
            continue
        results[identity] = dict(url='https://' + SITES[site] + '/video/' + identity,
                                 title=text(row.get('title'), 220), author=text(row.get('author'), 90),
                                 description=text(row.get('description'), 320),
                                 cover=text(row.get('cover'), 1750), duration=text(row.get('duration'), 24))
    return list(results.values())[:5]


def video_notes(payloads):
    videos = []
    covers = {}
    for payload in payloads:
        items = (payload.get('data') or {}).get('items')
        if payload.get('success') is False or not isinstance(items, list):
            raise SearchUnavailable('unavailable')
        for item in items[:40]:
            if not isinstance(item, dict):
                continue
            card = item.get('note_card') or {}
            if not isinstance(card, dict) or card.get('type') != 'video':
                continue
            videos.append(item)
            image = card.get('cover') or {}
            covers[item.get('id')] = image.get('url_default') or image.get('url_pre') or ''
    rows = search_cards([{'data': {'items': videos}}], [], 5)
    if videos and not rows:
        raise SearchUnavailable('unavailable')
    return [dict(url=r['url'], title=r['title'], author=r['author'],
                 cover=text(covers.get(r['noteId']), 1750)) for r in rows]


_CARDS = """links => links.slice(0,60).map(a => {
 const box = a.closest('.bili-video-card, .video-list-item, [data-e2e="search-result-video-item"],li') || a;
 const pick = selector => box.querySelector(selector);
 const name = pick('h3, [data-e2e="search-card-desc"], [class*="videoTitle"],[class*="video-title"]');
 const author = pick('.bili-video-card__info--author, [data-e2e="search-card-user-unique-id"],a[href*="/user/"]');
 const img = pick('img');
 return {url:a.href, title:name?.title || name?.innerText || img?.alt || a.innerText || box.innerText,
         author:author?.innerText, cover:img?.currentSrc || img?.src || img?.dataset.src,
         duration:pick('.bili-video-card__stats__duration,[class*="duration"]')?.innerText,
         description:box.innerText};
})"""


log = logging.getLogger('uvicorn.error')


async def douyin_state(page):
    if page is None or page.is_closed():
        return 'unknown'
    # A hidden or empty captcha container and the generic "我的" sidebar
    # are not evidence of a challenge or an authenticated account.
    return await page.evaluate("""() => {
      const visible = el => el && el.getClientRects().length && el.offsetWidth && el.offsetHeight
        && getComputedStyle(el).visibility === 'visible';
      const shown = s => [...document.querySelectorAll(s)].some(visible);
      if (shown('iframe[src*="captcha"],iframe[src*="verifycenter"],.geetest_panel,'
        + '#captcha_container canvas,#captcha_container img,#captcha_container iframe,'
        + '#captcha_container [role="slider"],#captcha_container button')) return 'challenge';
      if (shown('[data-e2e="login-modal"],.login-panel-popover,[class*="login-modal"],'
        + 'input[placeholder*="手机号"]') ||
        [...document.querySelectorAll('button,[role="dialog"],[role="tab"],[class*="login"]')]
        .some(el => visible(el) && /^(扫码登录|验证码登录|密码登录|登录注册)$/.test(el.innerText?.trim())))
        return 'login_required';
      if (shown('[data-e2e="user-info"] a[href^="/user/"],[data-e2e="user-avatar"] a[href^="/user/"]')
        || [...document.querySelectorAll('button,[role="menuitem"],li,a')].some(
          el => visible(el) && el.innerText?.trim() === '退出登录')) return 'logged_in';
      return 'unknown';
    }""")


class ManualCheck:
    """One visible site challenge, no automated clicks, refresh or retries."""
    def __init__(self, ttl=180, interval=3):
        self.page = self.task = None
        self.ttl, self.interval = ttl, interval

    def current(self):
        return self.page if self.page and not self.page.is_closed() else None

    async def offer(self, page):
        if self.current():
            return False
        await page.unroute('**/*', search_assets)
        if self.current() or page.is_closed():
            return False
        self.page = page
        self.task = asyncio.create_task(self.watch(page))
        return True

    async def watch(self, page):
        try:
            async with asyncio.timeout(self.ttl):
                clear = 0
                while not page.is_closed():
                    await asyncio.sleep(self.interval)
                    clear = 0 if await douyin_state(page) == 'challenge' else clear + 1
                    if clear >= 2:
                        break
        except Exception:
            pass
        finally:
            if self.page is page:
                self.page = None
            await close_page(page, None)

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        if self.page:
            await close_page(self.page, None)
            self.page = None


manual_check = ManualCheck()


async def player_assets(route):
    if route.request.resource_type in {'image', 'font'}:
        await route.abort()
    else:
        await route.continue_()


def douyin_rows(payload):
    if payload.get('status_code') != 0 or not isinstance(payload.get('data'), list):
        return None
    rows = []
    for item in payload['data'][:30]:
        work = item.get('aweme_info') if isinstance(item, dict) else None
        if not isinstance(work, dict) or work.get('images') or work.get('is_ads'):
            continue
        video = work.get('video') or {}
        if not video.get('duration') or not work.get('aweme_id'):
            continue
        covers = (video.get('cover') or {}).get('url_list') or []
        rows.append(dict(url='https://www.douyin.com/video/' + str(work['aweme_id']),
                         title=work.get('desc'), author=(work.get('author') or {}).get('nickname'),
                         cover=covers[0] if covers else ''))
    return native_rows('douyin', rows)


class DouyinSearchCapture:
    """Only read the search response issued by this tab for this keyword."""
    def __init__(self, page, query):
        self.page, self.query = page, query
        self.rows = None
        self.tasks = set()

    def start(self):
        self.page.on('response', self.capture)

    def capture(self, response):
        parsed = urlsplit(response.url)
        if response.status != 200 or parsed.hostname != SITES['douyin'] or len(self.tasks) >= 3 \
                or parsed.path.rstrip('/') not in {'/aweme/v1/web/search/item', '/aweme/v1/web/general/search/single'} \
                or parse_qs(parsed.query).get('keyword') != [self.query]:
            return
        task = asyncio.create_task(self.read(response))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def read(self, response):
        with suppress(Exception):
            raw = await response.body()
            if len(raw) <= 4 * 1024 * 1024:
                rows = douyin_rows(json.loads(raw))
                if rows is not None and not self.rows:
                    self.rows = rows

    async def close(self):
        self.page.remove_listener('response', self.capture)
        tasks = list(self.tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def search_videos(ctx, site, query, visual=False):
    if site == 'douyin' and manual_check.current():
        raise SearchUnavailable('challenge')
    started = time.monotonic()
    page = await search_page(ctx)
    capture = None
    try:
        await page.route('**/*', search_assets)
        if site in {'xiaohongshu', 'douyin'}:
            capture = PageCapture(page, query=query) if site == 'xiaohongshu' else DouyinSearchCapture(page, query)
            capture.start()
        target = search_url(site, query)
        await page.goto(target, wait_until='commit', timeout=14000)
        opened = time.monotonic()
        log.info('Video page site=%s open_ms=%d', site, (opened-started)*1000)
        for _ in range(48):
            await asyncio.sleep(.3)
            addr = urlsplit(page.url)
            if addr.scheme != 'https' or addr.hostname != urlsplit(target).hostname:
                raise SearchUnavailable('unavailable')
            if site == 'xiaohongshu':
                await page_gate(page)
                if capture.payloads and addr.path.rstrip('/') == '/search_result' \
                        and parse_qs(addr.query).get('keyword') == [query]:
                    rows = video_notes(capture.payloads)
                    break
                continue
            if unquote(addr.path.rstrip('/')) != unquote(urlsplit(target).path.rstrip('/')) \
                    or (site == 'bilibili' and parse_qs(addr.query).get('keyword') != [query]):
                raise SearchUnavailable('unavailable')
            if site == 'douyin':
                state = await douyin_state(page)
                if state == 'challenge':
                    await capture.close()
                    capture = None
                    if await manual_check.offer(page):
                        page = None
                    raise SearchUnavailable('challenge')
                if state == 'login_required':
                    raise SearchUnavailable(state)
            else:
                if await page.locator('iframe[src*="captcha"], .geetest_panel, #captcha_container').first.is_visible():
                    raise SearchUnavailable('challenge')
                if await page.locator('[data-e2e="login-modal"],.login-panel-popover').first.is_visible():
                    raise SearchUnavailable('login_required')
            if site == 'douyin' and capture.rows is not None:
                rows = capture.rows
                break
            selector = ('.bili-video-card a[href*="/video/BV"], .video-list-item a[href*="/video/BV"]'
                        if site == 'bilibili' else 'main a[href*="/video/"], [data-e2e="search-result-list"] a[href*="/video/"], li a[href*="/video/"]')
            rows = native_rows(site, await page.locator(selector).evaluate_all(_CARDS))
            if rows:
                break
            if await page.locator('.search-empty, .empty-state, [data-e2e="search-empty"]').first.is_visible():
                rows = []
                break
        else:
            raise SearchUnavailable('timeout')
        log.info('Video results site=%s ready_ms=%d count=%d', site, (time.monotonic()-opened)*1000, len(rows))
        if visual:
            import secrets
            now = time.monotonic()
            for key, (_, _, expiry) in list(_issued.items()):
                if expiry <= now:
                    _issued.pop(key)
            for row in rows:
                while len(_issued) >= 256:
                    _issued.pop(next(iter(_issued)))
                row['sampleId'] = secrets.token_hex(16)
                _issued[row['sampleId']] = (site, row['url'], now + 300)
        return rows
    finally:
        await close_page(page, capture)


async def sample_video(get_context, site, sample_id):
    entry = _issued.get(sample_id)
    if not entry or entry[0] != site or time.monotonic() >= entry[2] or _sample_slot.locked():
        return []
    async with _sample_slot:
        ctx = await get_context()
        p = await search_page(ctx)
        try:
            await p.route('**/*', player_assets)
            await p.set_viewport_size({'width': 960, 'height': 720})
            target = entry[1] + '/' if site == 'bilibili' else entry[1]
            await p.goto(target, wait_until='commit', timeout=9000)
            player = p.locator('video:visible, bwp-video:visible').first
            await player.wait_for(state='visible', timeout=15500)
            expected = urlsplit(entry[1])
            if urlsplit(p.url).hostname != expected.hostname or urlsplit(p.url).path.rstrip('/') != expected.path.rstrip('/'):
                return []
            await p.wait_for_function("""() => [...document.querySelectorAll('video,bwp-video')].some(
                v => v.offsetWidth && Number.isFinite(v.duration) && v.duration>0 && v.readyState>=2)""", timeout=6500)
            frames = []
            from bilibili_watch import VIDEO_FRAME
            for ratio in (None, .35, .75):
                try:
                    if ratio is None:
                        await player.evaluate('(v) => { v.muted=true; v.pause(); }')
                    else:
                        await player.evaluate("""async (v,ratio) => {
                            v.muted=true; v.pause();
                            if(!Number.isFinite(v.duration)||v.duration<=0) throw Error('not ready');
                            await new Promise((resolve,reject)=>{
                              const fail=setTimeout(()=>reject(Error('seek timeout')),3500);
                              v.addEventListener('seeked',()=>{clearTimeout(fail);resolve()}, {once:true});
                              v.currentTime=v.duration*ratio;
                            });
                        }""", ratio)
                    if urlsplit(p.url).hostname != expected.hostname or urlsplit(p.url).path.rstrip('/') != expected.path.rstrip('/'):
                        break
                    rendered = await p.evaluate(VIDEO_FRAME) if site == 'bilibili' else None
                    if isinstance(rendered, str) and rendered.startswith('data:image/jpeg;base64,'):
                        jpg = base64.b64decode(rendered.split(',', 1)[1])
                    else:
                        jpg = await player.screenshot(type='jpeg', quality=55, timeout=2800)
                    if 0 < len(jpg) <= 250_000:
                        frames.append(base64.b64encode(jpg).decode('ascii'))
                except Exception:
                    continue
            if not frames:
                raise SearchUnavailable('frames_unavailable')
            return frames
        finally:
            await close_page(p, None)
