"""Deliver requested daily reports privately, keeping durable send receipts."""
import asyncio
import base64
import contextlib
from datetime import datetime, timedelta
import hashlib
import json
import time
from zoneinfo import ZoneInfo

from astrbot.api import logger
from astrbot.api.event import MessageChain
import astrbot.api.message_components as Comp
from .learning_report_receipt import connect, send_with_receipt
from .usage_report_card import render_usage_report


async def deliver_daily_reports(bridge, event, response):
    if response.get('mode') != 'daily-report':
        return False
    if not event.is_private_chat():
        await event.send(MessageChain([Comp.Plain('请到管理员私聊中补发日报。')]))
        return True
    reports = response.get('daily_reports', [])
    message_id = str(getattr(event.message_obj, 'message_id', '') or '')
    if not message_id or not 1 <= len(reports) <= 2:
        raise ValueError('Invalid daily report request')
    owner = f'{event.get_platform_name()}:{event.get_self_id()}:{event.get_sender_id()}'
    key = hashlib.sha256(f'{owner}:{message_id}'.encode()).hexdigest()
    fingerprint = json.dumps([owner, [(r['kind'], r['day']) for r in reports]])
    now = time.time()
    with connect(bridge) as db:
        db.execute('CREATE TABLE IF NOT EXISTS daily_report_requests '
                   '(request_key TEXT PRIMARY KEY, fingerprint TEXT, created_at REAL, state TEXT, receipts TEXT)')
        if db.execute('SELECT 1 FROM daily_report_requests WHERE request_key=?', (key,)).fetchone():
            return True
        recent = db.execute('SELECT state FROM daily_report_requests WHERE fingerprint=? AND created_at>? '
                            'ORDER BY created_at DESC LIMIT 1', (fingerprint, now - 60)).fetchone()
        if not recent:
            db.execute('INSERT INTO daily_report_requests VALUES (?,?,?,?,?)', (key, fingerprint, now, 'pending', '[]'))
            db.execute("DELETE FROM daily_report_requests WHERE state='sent' AND created_at<?", (now - 30 * 86400,))
    if recent:
        text = '刚才这份日报已发送，请查看上面的消息。' if recent[0] == 'sent' else '同一份日报正在处理或上次发送尚未确认，请先查看聊天记录，稍后再试。'
        await event.send(MessageChain([Comp.Plain(text)]))
        return True
    receipts, failures = [], []
    for report in reports:
        label = f"{report['day']} {'学习' if report['kind'] == 'learning' else '用量'}日报"
        stage = '制作失败'
        try:
            if report['kind'] == 'usage':
                zone = ZoneInfo('Asia/Shanghai')
                day = datetime.strptime(report['day'], '%Y-%m-%d').date()
                current = datetime.now(zone)
                # The backend already checked the actual requester against its admin list.
                names = {}
                body, text = await bridge._prepare_usage_report(
                    day, end_at=current + timedelta(milliseconds=1) if day == current.date() else None,
                    group_names=names)
                try:
                    pngs = await asyncio.to_thread(render_usage_report, body['report'], names)
                    if not pngs:
                        raise ValueError('Empty usage report')
                    chains = [[Comp.Image(file='base64://' + base64.b64encode(png).decode())] for png in pngs]
                except Exception as error:
                    logger.warning(f'补发用量日报出图失败，改用文字：{type(error).__name__}')
                    chains = [[Comp.Plain(text[i:i + 1800])] for i in range(0, len(text), 1800)]
            else:
                chains = [bridge._reply_chain_from_backend({'messages': report['messages']})]
            if not chains or not all(chains):
                raise ValueError('Empty daily report')
            for parts in chains:
                chain = MessageChain([Comp.Plain(f"【补发｜{label}】\n"), *parts])
                chain.use_markdown_ = False
                stage = '未全部确认送达'
                receipt = await send_with_receipt(event, chain)
                if not receipt:
                    raise RuntimeError('Daily report send has no receipt')
                receipts.append(receipt)
                with connect(bridge) as db:
                    db.execute('UPDATE daily_report_requests SET receipts=? WHERE request_key=?', (json.dumps(receipts), key))
        except Exception as error:
            # Never retry an uncertain page. The other requested report has
            # its own content and can still be delivered to the same person.
            failures.append(f'{label}{stage}。')
            logger.warning(f'补发{label}{stage}：{type(error).__name__}')
    # A backend preparation error already supplied its own user-facing notice.
    incomplete = failures or any(report.get('preparation_failed') for report in reports)
    with connect(bridge) as db:
        db.execute('UPDATE daily_report_requests SET state=?, receipts=? WHERE request_key=?',
                   ('uncertain' if incomplete else 'sent', json.dumps(receipts), key))
    if failures:
        notice = '\n'.join([*failures, '请先查看已收到的内容，稍后可单独请求缺少的日报。'])
        with contextlib.suppress(Exception):
            await event.send(MessageChain([Comp.Plain(notice)]))
    return True
