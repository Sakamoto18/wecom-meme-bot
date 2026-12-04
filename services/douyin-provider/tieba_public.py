"""Read-only public Tieba PC interface, as used by the public web client.

No account cookies, captcha handling, user profiles or write APIs. The request
checksum is the public PC client's checksum (base.4b3c29af.js); it is not a
session credential. Access challenges and unknown schemas fail closed.
"""
import asyncio
import hashlib
import json
import time
from urllib.parse import urlencode, quote
from urllib.request import Request, urlopen

FORUMS = {'抗压背锅': '17019292', '孙笑川': '21841105'}
PC_CHECKSUM_SUFFIX = '36770b1f34c9bbf2e7d1a99d2b82fa9e'
slots = asyncio.Semaphore(1)
last_request = 0.0


def signed_params(params):
    data = {k: str(v) for k, v in params.items()}
    data.update(subapp_type='pc', _client_type='20')
    text = ''.join(k + '=' + data[k] for k in sorted(data)) + PC_CHECKSUM_SUFFIX
    data['sign'] = hashlib.md5(text.encode()).hexdigest()
    return data


def public_request(endpoint, params):
    req = Request('https://tieba.baidu.com' + endpoint,
                  data=urlencode(signed_params(params)).encode(), headers={
                      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                      'User-Agent': 'Mozilla/5.0', 'Referer': 'https://tieba.baidu.com/'})
    with urlopen(req, timeout=25) as response:
        raw = response.read(3_000_001)
    if len(raw) > 3_000_000:
        raise ValueError('tieba response too large')
    try:
        data = json.loads(raw)
    except (ValueError, UnicodeError):
        raise ValueError('tieba access challenge or non-JSON response') from None
    if not isinstance(data, dict) or data.get('error_code') not in (0, '0'):
        raise ValueError('tieba access/error code: ' + str(data.get('error_code', 'unknown')))
    return data


def content_text(items):
    result = []
    for item in items or []:
        kind = str(item.get('type'))
        if kind in ('0', '1'):
            result.append(str(item.get('text') or ''))
        elif kind == '2':
            result.append('[' + str(item.get('c') or '表情') + ']')
        elif kind == '4':
            result.append('[回复对象]')
        elif kind in ('3', '5', '10', '20'):
            result.append('[媒体内容未读取]')
    return ''.join(result).strip()[:2400]


def verify(data, forum, page):
    actual = data.get('forum') or {}
    if actual.get('name') != forum or str(actual.get('id')) != FORUMS[forum]:
        raise ValueError('tieba forum mismatch')
    paging = data.get('page') or {}
    if int(paging.get('current_page') or 0) != page or 'has_more' not in paging:
        raise ValueError('tieba pagination mismatch')
    return paging


def normalize_list(data, forum, page):
    paging = verify(data, forum, page)
    feeds = (data.get('page_data') or {}).get('feed_list')
    if not isinstance(feeds, list):
        raise ValueError('unknown tieba list schema')
    threads = {}
    for entry in feeds:
        components = {c.get('component'): c.get(c.get('component'))
                      for c in (entry.get('feed') or {}).get('components', [])}
        social = components.get('feed_social') or {}
        # Ads and cross-promoted threads must never enter a forum's corpus.
        if str(social.get('fid')) != FORUMS[forum] or not str(social.get('tid', '')).isdigit():
            continue
        title = ''.join(str((part.get('text_info') or {}).get('text') or '')
                        for part in (components.get('feed_title') or {}).get('data', []))
        tid = str(social['tid'])
        threads[tid] = {'id': tid, 'title': title[:500], 'replies': int(social.get('comment_num') or 0)}
    if not threads and paging.get('has_more'):
        raise ValueError('empty or restricted tieba feed')
    return {'ok': True, 'forum': forum, 'page': page, 'threads': list(threads.values()),
            'hasMore': bool(paging['has_more'])}


def normalize_thread(data, forum, tid, page):
    paging = verify(data, forum, page)
    thread = data.get('thread') or {}
    if str(thread.get('id')) != tid or not isinstance(data.get('post_list'), list):
        raise ValueError('tieba thread mismatch/schema')
    first = data.get('first_floor') or {}
    root = (str(thread.get('title') or '') + '\n' + content_text(first.get('content'))).strip()[:2400]
    root_id = str(first.get('id') or thread.get('post_id') or '')
    comments = {}
    incomplete = bool(data.get('has_fold_comment'))
    for post in data['post_list']:
        pid = str(post.get('id') or '')
        if not pid.isdigit() or pid == root_id:
            continue
        text = content_text(post.get('content'))
        if text:
            comments[pid] = {'id': pid, 'parentId': root_id, 'context': root, 'text': text}
        children = (post.get('sub_post_list') or {}).get('sub_post_list') or []
        if int(post.get('sub_post_number') or 0) > len(children):
            incomplete = True
        for child in children:
            cid = str(child.get('id') or '')
            reply = content_text(child.get('content'))
            if cid.isdigit() and reply and text:
                # The PC protocol names a recipient user, not a quoted post.
                # Resolve only an unambiguous preceding reply in a complete
                # inline conversation. Never relabel the floor as its quote.
                parts = child.get('content') or []
                addressed = len(parts) > 1 and parts[0].get('text', '').strip() == '回复' and str(parts[1].get('type')) == '4'
                parent, before, known = pid, text, True
                if addressed:
                    targets = [c for c in children if c.get('author_id') == parts[1].get('uid')
                               and c.get('id') != child.get('id') and c.get('time', 0) <= child.get('time', 0)]
                    if len(targets) == 1 and int(post.get('sub_post_number') or 0) <= len(children):
                        parent, before = str(targets[0]['id']), content_text(targets[0].get('content'))
                        known = bool(before)
                    else:
                        parent, before, known = '', '[具体被回复的楼中楼原文未取得]', False
                comments[cid] = {'id': cid, 'parentId': parent, 'context': before, 'text': reply, 'contextKnown': known}
    restricted = bool(thread.get('is_partial_visible') or data.get('is_purchase'))
    if not comments and paging['has_more']:
        raise ValueError('empty or restricted tieba comments')
    return {'ok': True, 'forum': forum, 'threadId': tid, 'page': page,
            'title': thread.get('title', ''), 'comments': list(comments.values()),
            'hasMore': bool(paging['has_more']), 'restricted': restricted,
            'incomplete': incomplete, 'nestedCoverage': 'public inline replies only'}


async def read_public(kind, forum, page=1, thread_id='', sort='latest'):
    global last_request
    if forum not in FORUMS or kind not in ('list', 'thread') or not 1 <= page <= 1_000_000:
        raise ValueError('invalid tieba request')
    if kind == 'thread' and not thread_id.isdigit():
        raise ValueError('invalid tieba thread ID')
    async with slots:
        await asyncio.sleep(max(0, 3 - (time.monotonic() - last_request)))
        try:
            if kind == 'list':
                params = dict(kw=quote(forum), pn=page, sort_type=-1, is_newfrs=1, is_newfeed=1, rn=30, rn_need=10)
                if sort == 'latest':
                    params.update(sort_type=0, tab_id=503, tab_type=14, tab_name='最新', forum_id=FORUMS[forum], is_good=0, cid='')
                data = await asyncio.to_thread(public_request, '/c/f/frs/page_pc', params)
                return normalize_list(data, forum, page)
            data = await asyncio.to_thread(public_request, '/c/f/pb/page_pc', dict(kz=thread_id, pn=page, r=0, lz=0))
            return normalize_thread(data, forum, thread_id, page)
        finally:
            last_request = time.monotonic()
