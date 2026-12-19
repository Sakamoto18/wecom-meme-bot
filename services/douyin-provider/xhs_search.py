"""Bounded reads through the normal XHS UI and its own page responses.

No signed API client: authentication/challenges remain owned by the website.
Search cards, note text, sampled comments and local OCR stay separate evidence.
"""
import asyncio
import csv
import io
import logging
import json
import os
import re
import tempfile
import time
from contextlib import suppress
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit, urlunsplit

from browser_work import browser_pool, LIVE, metadata_assets, search_page
from xhs_content import clean_author_name, initial_note

log = logging.getLogger('uvicorn.error')


async def note_assets(page, read_images):
    async def with_images(route):
        if route.request.resource_type in {'media', 'font'}:
            await route.abort()
        else:
            await route.continue_()
    await page.route('**/*', with_images if read_images else metadata_assets)

ORIGIN = 'https://www.xiaohongshu.com'


class SearchUnavailable(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def text(value, limit=1800):
    return ' '.join(value.split())[:limit] if isinstance(value, str) else ''


def note_id(url):
    try:
        parsed = urlsplit(url)
        if parsed.scheme != 'https' or parsed.username or parsed.password or parsed.port \
                or parsed.hostname not in {'www.xiaohongshu.com', 'xiaohongshu.com'}:
            return ''
        match = re.fullmatch(r'/(?:explore|search_result|discovery/item)/([a-zA-Z0-9]+)/?', parsed.path)
        return match[1] if match else ''
    except ValueError:
        return ''


def note_link(value):
    """Keep the website-issued signature; identity is independent of it."""
    url = urljoin(ORIGIN, str(value or ''))
    identity = note_id(url)
    if not identity:
        return ''
    parsed = urlsplit(url)
    return urlunsplit(('https', 'www.xiaohongshu.com', '/explore/' + identity, parsed.query, ''))


def search_cards(payloads, anchors, limit):
    result = []
    seen = set()

    def add(url, title='', author=''):
        url = note_link(url)
        identity = note_id(url)
        if not identity or identity in seen or len(result) >= limit:
            return
        seen.add(identity)
        result.append({'noteId': identity, 'url': url, 'title': text(title, 180),
                       'author': clean_author_name(author), 'body': '', 'imageText': [], 'comments': [],
                       'readStatus': {'body': 'unread', 'images': 'unread', 'comments': 'unread', 'video': 'unread'}})

    # Rendered links take precedence; title/author then come from structured cards.
    by_id = {}
    for payload in payloads:
        for item in (payload.get('data') or {}).get('items', [])[:30]:
            if not isinstance(item, dict) or not isinstance(item.get('note_card'), dict):
                continue
            identity = str(item.get('id') or '')
            if not re.fullmatch(r'[a-zA-Z0-9]+', identity):
                continue
            card = item['note_card']
            by_id[identity] = card
    for anchor in anchors[:60]:
        identity = note_id(urljoin(ORIGIN, str(anchor.get('url') or '')))
        if payloads and identity not in by_id:
            continue
        card = by_id.get(identity, {})
        add(anchor.get('url'), card.get('display_title') or card.get('title') or anchor.get('title'),
            (card.get('user') or {}).get('nickname', ''))
    for payload in payloads:
        for item in (payload.get('data') or {}).get('items', [])[:30]:
            if not isinstance(item, dict) or not isinstance(item.get('note_card'), dict):
                continue
            identity, token = str(item.get('id') or ''), item.get('xsec_token')
            if not re.fullmatch(r'[a-zA-Z0-9]+', identity) or not isinstance(token, str) or not token:
                continue
            card = item['note_card']
            add('/explore/' + identity + '?' + urlencode({'xsec_token': token, 'xsec_source': 'pc_search'}),
                card.get('display_title') or card.get('title'), (card.get('user') or {}).get('nickname', ''))
    return result


def find_note(value, identity, depth=0):
    if depth > 9:
        return None
    if isinstance(value, list):
        children = value[:60]
    elif isinstance(value, dict):
        own_id = str(value.get('noteId') or value.get('note_id') or value.get('id') or '')
        if own_id == identity:
            candidate = value.get('note_card') or value.get('note') or value
            declared = str(candidate.get('noteId') or candidate.get('note_id') or candidate.get('id') or identity) if isinstance(candidate, dict) else ''
            if declared == identity and any(key in candidate for key in ('desc', 'description')):
                return candidate
        # Some page state maps put identity on the map key, not on the note.
        mapped = value.get('noteDetailMap', {}).get(identity) if isinstance(value.get('noteDetailMap'), dict) else None
        if isinstance(mapped, dict) and isinstance(mapped.get('note'), dict):
            candidate = mapped['note']
            declared = str(candidate.get('noteId') or candidate.get('note_id') or candidate.get('id') or identity)
            if declared == identity and any(key in candidate for key in ('desc', 'description')):
                return candidate
        children = list(value.values())[:80]
    else:
        return None
    for child in children:
        found = find_note(child, identity, depth + 1)
        if found is not None:
            return found
    return None


def comment_samples(payloads, limit=5):
    result, seen = [], set()
    for payload in payloads:
        for item in (payload.get('data') or {}).get('comments', [])[:20]:
            if not isinstance(item, dict):
                continue
            content = text(item.get('content'), 240)
            identity = text(item.get('id'), 80)
            if content and content not in seen:
                seen.add(content)
                result.append({'id': identity, 'text': content})
            if len(result) >= limit:
                return result
    return result


class PageCapture:
    def __init__(self, page, *, query='', identity='', comments=False):
        self.page, self.query, self.identity, self.comments = page, query, identity, comments
        self.payloads, self.comment_payloads, self.tasks = [], [], set()

    def start(self):
        self.page.on('response', self.capture)

    def capture(self, response):
        parsed = urlsplit(response.url)
        host = parsed.hostname or ''
        if not (host == 'xiaohongshu.com' or host.endswith('.xiaohongshu.com')) \
                or response.status != 200 or 'json' not in response.headers.get('content-type', ''):
            return
        comment = parsed.path.endswith('/comment/page') and self.comments \
            and parse_qs(parsed.query).get('note_id') == [self.identity]
        search = parsed.path.endswith('/search/notes') and bool(self.query)
        detail = parsed.path.endswith('/feed') and bool(self.identity)
        if not (comment or search or detail) or len(self.tasks) >= 6 or len(self.payloads) + len(self.comment_payloads) >= 16:
            return
        if search:
            try:
                if response.request.post_data_json.get('keyword') != self.query:
                    return
            except Exception:
                return
        task = asyncio.create_task(self.read(response, comment))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def read(self, response, comment):
        try:
            # Headers can arrive several seconds before the browser finishes
            # receiving a search response. The caller still owns the deadline.
            async with asyncio.timeout(8):
                raw = await response.body()
                if len(raw) > 2 * 1024 * 1024:
                    return
                payload = json.loads(raw)
                if isinstance(payload, dict) and isinstance(payload.get('data'), dict):
                    (self.comment_payloads if comment else self.payloads).append(payload)
        except Exception:
            pass

    async def close(self):
        self.page.remove_listener('response', self.capture)
        tasks = list(self.tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def page_gate(page):
    # UI state checks are protocol handling, not natural-language routing.
    if await page.locator('input[placeholder="输入手机号"]').is_visible():
        raise SearchUnavailable('login_required')
    if '/captcha' in urlsplit(page.url).path or '/website-login' in urlsplit(page.url).path:
        raise SearchUnavailable('challenge')


def ocr_lines(tsv):
    lines = {}
    for row in csv.DictReader(io.StringIO(tsv), delimiter='\t'):
        try:
            if row.get('level') != '5' or float(row.get('conf', '-1')) < 50:
                continue
            word = text(row.get('text'), 300)
            if word:
                key = tuple(row.get(k) for k in ('page_num', 'block_num', 'par_num', 'line_num'))
                lines.setdefault(key, []).append(word)
        except (ValueError, TypeError):
            continue
    return '\n'.join(re.sub(r'(?<=[\u3400-\u9fff]) (?=[\u3400-\u9fff])', '', ' '.join(words))
                     for words in lines.values())[:900]


async def image_ocr(png):
    command = os.environ.get('XHS_SEARCH_OCR_COMMAND') or os.environ.get('QQ_IMAGE_OCR_COMMAND')
    if not command:
        return '', 'ocr_unavailable'
    process = None
    with tempfile.TemporaryDirectory(prefix='xhs-search-') as directory:
        filename = os.path.join(directory, 'image.png')
        with open(filename, 'wb') as output:
            output.write(png)
        # File-backed output bounds process pipe memory and avoids a pipe deadlock
        # on cancellation. The image is a bounded browser screenshot.
        with tempfile.TemporaryFile() as stdout:
            try:
                async with asyncio.timeout(3):
                    process = await asyncio.create_subprocess_exec(command, filename, 'stdout', '-l',
                        os.environ.get('QQ_IMAGE_OCR_LANGUAGES', 'chi_sim+eng'), '--psm', '6', 'tsv',
                        stdout=stdout, stderr=asyncio.subprocess.DEVNULL)
                    await process.wait()
                    if process.returncode:
                        return '', 'ocr_failed'
                    stdout.seek(0)
                    raw = stdout.read(512 * 1024 + 1)
                    if len(raw) > 512 * 1024:
                        return '', 'ocr_failed'
                    result = ocr_lines(raw.decode('utf-8', errors='replace'))
                    return result, 'sampled' if result else 'sampled_no_text'
            except (OSError, TimeoutError):
                return '', 'ocr_failed'
            finally:
                if process and process.returncode is None:
                    with suppress(ProcessLookupError):
                        process.kill()
                    await process.wait()


async def read_image(page, note):
    urls = []
    for item in (note.get('imageList') or note.get('image_list') or [])[:1]:
        if not isinstance(item, dict):
            continue
        for key in ('urlDefault', 'url_default', 'urlPre', 'url_pre', 'url'):
            if item.get(key):
                urls.append(item[key])
        for info in (item.get('infoList') or item.get('info_list') or [])[:8]:
            if isinstance(info, dict) and info.get('url'):
                urls.append(info['url'])
    # Select only an image whose URL belongs to the verified note object.
    # No account avatars, search cards or page-wide screenshots enter OCR.
    index = await page.locator('img').evaluate_all('''(images, urls) => images.findIndex(img =>
      urls.includes(img.currentSrc || img.src) && img.complete && img.naturalWidth > 100
      && img.getBoundingClientRect().width > 100 && img.getBoundingClientRect().height > 100)''', urls)
    if index < 0:
        return [], 'unread'
    image = page.locator('img').nth(index)
    box = await image.bounding_box()
    if not box or box['width'] * box['height'] > 3_000_000:
        return [], 'unread'
    png = await image.screenshot(type='png', timeout=1500)
    if len(png) > 3 * 1024 * 1024:
        return [], 'unread'
    content, status = await image_ocr(png)
    return ([{'imageIndex': 0, 'text': content}] if content else []), status


async def close_page(page, capture):
    if capture:
        await capture.close()
    if page:
        with suppress(Exception):
            await asyncio.wait_for(page.close(), 1)


def apply_note(row, note):
    row['title'] = text(note.get('title') or row['title'], 180)
    row['body'] = text(note.get('desc') or note.get('description'))
    row['author'] = clean_author_name((note.get('user') or {}).get('nickname')) or row['author']
    timestamp = note.get('time')
    if isinstance(timestamp, (int, float)) and not isinstance(timestamp, bool):
        with suppress(ValueError, OverflowError, OSError):
            row['publishedDate'] = datetime.fromtimestamp(timestamp / 1000 if timestamp > 10**11 else timestamp,
                                                          timezone.utc).isoformat()
    row['readStatus']['body'] = 'read'


async def read_note_html(ctx, row):
    """Use the same session's ordinary note HTML before waiting on rendering."""
    response = None
    try:
        async with asyncio.timeout(2.5):
            response = await ctx.request.get(row['url'], timeout=2200, max_redirects=3,
                                             headers={'Referer': ORIGIN + '/'})
            if not response.ok or note_id(response.url) != row['noteId']:
                return None
            raw = await response.body()
            if len(raw) > 2 * 1024 * 1024:
                return None
            note = initial_note(raw.decode('utf-8', errors='replace'), response.url)
            if note is not None and any(key in note for key in ('desc', 'description')):
                return note
    except Exception:
        pass
    finally:
        if response:
            with suppress(Exception):
                await asyncio.wait_for(response.dispose(), 0.5)
    return None


async def read_note(ctx, row, *, include_comments=False, read_images=False, page=None, priority=LIVE):
    owned_page, capture = page is None, None
    try:
        start = time.monotonic()
        note = await read_note_html(ctx, row)
        log.info('XHS note html_ms=%d hit=%s', (time.monotonic()-start)*1000, bool(note))
        if note is not None:
            apply_note(row, note)
            if not include_comments and not read_images:
                return row
        async with browser_pool.load('xhs-note', priority):
            if owned_page:
                page = await search_page(ctx)
                await note_assets(page, read_images)
            capture = PageCapture(page, identity=row['noteId'], comments=include_comments)
            capture.start()
            if owned_page:
                await page.goto(row['url'], wait_until='commit', timeout=5000)
            else:
                # Open this result using the site's own link and detail overlay.
                # Keeping the loaded search tab avoids reinitializing the whole
                # application for every note and preserves the website's signature.
                identity = row['noteId']
                try:
                    await page.locator(f'a[href*="/search_result/{identity}?"], a[href*="/explore/{identity}?"]').first.click(
                        timeout=3000, no_wait_after=True)
                except Exception:
                    # Navigation may commit before Playwright's action finishes.
                    # Read that exact note instead of discarding it or clicking twice.
                    if note_id(page.url) != identity:
                        raise
                for _ in range(10):
                    if note_id(page.url) == identity:
                        break
                    await asyncio.sleep(0.1)
            # A redirect cannot silently replace the requested note with another.
            if note_id(page.url) != row['noteId']:
                return row
            deadline = time.monotonic() + 2
            while note is None and time.monotonic() < deadline:
                await page_gate(page)
                state = await page.evaluate('() => window.__INITIAL_STATE__?.note || null')
                for source in [state, *capture.payloads]:
                    note = find_note(source, row['noteId'])
                    if note is not None:
                        break
                if note is not None:
                    break
                await page.wait_for_timeout(150)
            if note is None:
                return row
        apply_note(row, note)
        if include_comments:
            # Only comments actually loaded by this page are used; no pagination
            # crawl or clicks on expand/reply/post controls.
            start = time.monotonic()
            await page.wait_for_timeout(250)
            log.info('XHS comments_ms=%d sampled=%s', (time.monotonic()-start)*1000, bool(capture.comment_payloads))
            row['comments'] = comment_samples(capture.comment_payloads)
            row['readStatus']['comments'] = 'sampled' if capture.comment_payloads else 'unread'
        if read_images:
            start = time.monotonic()
            row['imageText'], row['readStatus']['images'] = await read_image(page, note)
            log.info('XHS ocr_ms=%d status=%s', (time.monotonic()-start)*1000, row['readStatus']['images'])
        return row
    finally:
        await close_page(page if owned_page else None, capture)


async def search_notes(ctx, query, *, limit=3, include_comments=False, read_images=False, priority=LIVE):
    page, capture = None, None
    rows = []
    partial = False
    operation_deadline = time.monotonic() + 33
    try:
        async with asyncio.timeout(24), browser_pool.load('xhs-notes', priority):
            page = await search_page(ctx)
            await note_assets(page, read_images)
            capture = PageCapture(page, query=query)
            capture.start()
            # Open the site's ordinary search page in a fresh tab. Loading the
            # home feed first doubles initialization work on a cold browser.
            await page.goto(ORIGIN + '/search_result?' + urlencode({
                'keyword': query, 'source': 'web_explore_feed',
            }), wait_until='commit', timeout=5000)
            await page_gate(page)
            deadline = min(time.monotonic() + 22, operation_deadline - 9)
            matched = False
            while time.monotonic() < deadline:
                # Only a matching response generated by this page establishes
                # candidates; home-feed recommendations are never evidence.
                if capture.payloads and urlsplit(page.url).path.rstrip('/') == '/search_result' and parse_qs(urlsplit(page.url).query).get('keyword') == [query]:
                    rows = search_cards(capture.payloads, [], min(3, limit))
                    matched = True
                    break
                await asyncio.sleep(0.15)
            if not matched:
                await page_gate(page)
                raise SearchUnavailable('unavailable')
        await capture.close()
        capture = None
        # Share-link replies retain their own semaphore. Sequential bounded
        # reads reuse this search tab and leave room for foreground requests.
        deadline = min(time.monotonic() + 12, operation_deadline)
        for index, row in enumerate(rows):
            remaining = deadline - time.monotonic()
            if remaining < 0.5:
                partial = True
                break
            try:
                async with asyncio.timeout(min(7, remaining)):
                    await read_note(ctx, row, include_comments=include_comments,
                                    read_images=read_images and index < 2, page=page, priority=priority)
                    if index + 1 < len(rows) and note_id(page.url):
                        async with browser_pool.load('xhs-back', priority):
                            await page.go_back(wait_until='commit', timeout=1500)
            except Exception:
                partial = True
                # A failed overlay transition must not turn unrelated links
                # on a note page into further search results.
                if note_id(page.url):
                    break
            if row['readStatus']['body'] != 'read' or (include_comments and row['readStatus']['comments'] == 'unread') \
                    or (read_images and row['readStatus']['images'] not in {'sampled', 'sampled_no_text'}):
                partial = True
        return {'status': 'success', 'results': rows, 'partial': partial}
    finally:
        await close_page(page, capture)
