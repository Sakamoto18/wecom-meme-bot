"""Welcome a member on first speech and after subsequent periods of silence."""
import asyncio
import base64
from io import BytesIO
import os
from pathlib import Path
import re
import sqlite3
import time

from PIL import Image

from .adapters.types import delivery_receipt
from .reply_activity import track_reply


COMMANDS = {'/进场添加', '/进场文案', '/进场冷却', '/进场换图', '/进场删除', '/进场列表', '/进场预览'}
USAGE = (
    '超管私聊 · 进场特效\n'
    '/进场添加 群号 QQ号 30m 欢迎词（同条附 GIF，首次发言立即欢迎，覆盖会重新计时）\n'
    '/进场文案 群号 QQ号 新欢迎词\n'
    '/进场冷却 群号 QQ号 30m\n'
    '/进场换图 群号 QQ号（同条附 GIF）\n'
    '/进场列表 [群号] [第N页]（含动图）\n/进场预览 群号 QQ号\n/进场删除 群号 QQ号\n'
    '单项修改保留上次发言时间。欢迎词中可用一次 {at} 指定艾特位置。'
)
MAX_GIF = 10 * 1024 * 1024
LIST_PAGE_SIZE = 5


def interval_seconds(text):
    match = re.fullmatch(r'([1-9][0-9]{0,5})(m|h|分钟|小时)', text)
    if not match:
        raise ValueError('请填写时长，如 30m、30分钟、6h 或 6小时。')
    seconds = int(match[1]) * (60 if match[2] in ('m', '分钟') else 3600)
    if seconds > 365 * 86400:
        raise ValueError('间隔最长为 365 天。')
    return seconds


def validate_caption(caption):
    if not 0 < len(caption.strip()) <= 500 or caption.count('{at}') > 1:
        raise ValueError('请填写 1～500 字的欢迎词，{at} 最多出现一次。')


async def attached_gif(bridge, event):
    images = await bridge._image_base64s(event.get_messages(), limit=2)
    if len(images) != 1:
        raise ValueError('请把一张 GIF 动图和指令放在同一条私聊消息中。')
    try:
        return base64.b64decode(images[0], validate=True)
    except ValueError as error:
        raise ValueError('动图读取失败，请重新发送原 GIF。') from error


def validate_gif(data):
    if not data or len(data) > MAX_GIF:
        raise ValueError('请附一张不超过 10 MB 的 GIF 动图。')
    try:
        with Image.open(BytesIO(data), formats=['GIF']) as image:
            if not image.is_animated:
                raise ValueError
            image.seek(1)
            image.load()
    except Exception as error:
        raise ValueError('没有读到多帧 GIF，请发送原动图，旧设置已保留。') from error


def gif_segment(gif):
    return {'type': 'image', 'data': {'file': 'base64://' + base64.b64encode(gif).decode('ascii')}}


def segments(user, caption, gif, *, preview=False):
    before, marker, after = caption.partition('{at}')
    message = [
        gif_segment(gif),
        {'type': 'text', 'data': {'text': '\n' + before + ('' if marker else '\n')}},
        {'type': 'text', 'data': {'text': '@' + user}} if preview else {'type': 'at', 'data': {'qq': user}},
    ]
    if after:
        message.append({'type': 'text', 'data': {'text': after}})
    return message


class Entrances:
    def __init__(self, path='data/plugin_data/longtu_entrance.sqlite'):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, timeout=0.2)
        # Keep frequently updated timestamps separate from the original GIF bytes.
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS rules (
                gid TEXT, uid TEXT, seconds INTEGER NOT NULL, caption TEXT NOT NULL,
                gif BLOB NOT NULL, PRIMARY KEY(gid, uid));
            CREATE TABLE IF NOT EXISTS activity (
                gid TEXT, uid TEXT, last_at INTEGER NOT NULL, last_id TEXT NOT NULL,
                PRIMARY KEY(gid, uid));
        """)
        self.targets = set(self.db.execute('SELECT gid, uid FROM rules'))
        self.refresh_at = time.monotonic() + 5
        self.version = self.db.execute('PRAGMA data_version').fetchone()
        self.tasks = set()

    def configure(self, key, seconds, caption, gif, now):
        if not all(re.fullmatch('[1-9][0-9]{0,18}', x) for x in key):
            raise ValueError('群号和 QQ 号应为数字。')
        if not 60 <= seconds <= 365 * 86400:
            raise ValueError('间隔应在 1 分钟至 365 天之间。')
        validate_caption(caption)
        validate_gif(gif)
        with self.db:
            self.db.execute('INSERT OR REPLACE INTO rules VALUES (?,?,?,?,?)', (*key, seconds, caption, gif))
            # Empty last_id means the member has never spoken since enrollment.
            # A full overwrite restarts the timer without granting another first greeting.
            self.db.execute('INSERT INTO activity (gid,uid,last_at,last_id) VALUES (?,?,?,?) '
                            'ON CONFLICT(gid,uid) DO UPDATE SET last_at=excluded.last_at',
                            (*key, int(now), ''))
            last_id, = self.db.execute('SELECT last_id FROM activity WHERE gid=? AND uid=?', key).fetchone()
        self.targets.add(key)
        return not last_id

    def remove(self, key):
        with self.db:
            self.db.execute('DELETE FROM rules WHERE gid=? AND uid=?', key)
            self.db.execute('DELETE FROM activity WHERE gid=? AND uid=?', key)
        self.targets.discard(key)

    def content(self, key):
        return self.db.execute('SELECT caption, gif FROM rules WHERE gid=? AND uid=?', key).fetchone()

    def record(self, key, timestamp, message_id, now):
        """Advance the silence window on every message, before any network await."""
        if key not in self.targets or not message_id:
            return None
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            row = self.db.execute('SELECT last_at,last_id,seconds FROM activity JOIN rules USING(gid,uid) '
                                  'WHERE gid=? AND uid=?', key).fetchone()
            if not row:
                return None
            last_at, last_id, seconds = row
            first = not last_id
            # QQ times have second precision. A real first message can have the
            # same timestamp as enrollment. History must not consume that first.
            if timestamp < last_at or (not first and (timestamp == last_at or last_id == message_id)):
                return None
            fresh = now - timestamp <= 60
            if first and not fresh:
                return None
            self.db.execute('UPDATE activity SET last_at=?,last_id=? WHERE gid=? AND uid=?',
                            (timestamp, message_id, *key))
            if fresh and (first or timestamp - last_at >= seconds):
                return self.content(key)
        return None

    def observe(self, bridge, event, logger):
        if event.is_private_chat():
            return
        # An operator may import a GIF through the same store while the bot runs.
        # Poll only the SQLite change counter on incoming traffic, never the GIFs.
        if time.monotonic() >= self.refresh_at:
            self.refresh_at = time.monotonic() + 5
            version = self.db.execute('PRAGMA data_version').fetchone()
            if version != self.version:
                self.targets = set(self.db.execute('SELECT gid, uid FROM rules'))
                self.version = version
        key = str(event.get_group_id()), str(event.get_sender_id())
        if key not in self.targets or key[1] == str(event.get_self_id()) or not bridge._group_is_allowed(event):
            return
        raw = event.message_obj.raw_message
        if raw.get('post_type') != 'message' or raw.get('message_type') != 'group':
            return
        now = int(time.time())
        sent = min(int(raw.get('time') or now), now)
        content = self.record(key, sent, str(event.message_obj.message_id or ''), now)
        if content:
            task = asyncio.create_task(_send_greeting(bridge, event, logger, key, content))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)

    async def close(self):
        if self.tasks:
            await asyncio.gather(*self.tasks, return_exceptions=True)
        self.db.close()

    async def handle(self, bridge, event, text, logger):
        if not text or text.split(maxsplit=1)[0] not in COMMANDS:
            try:
                self.observe(bridge, event, logger)
            except Exception as error:
                logger.warning(f'进场计时失败，继续处理聊天：{type(error).__name__}')
            return False
        try:
            if event.is_private_chat() and str(event.get_sender_id()) != str(event.get_self_id()):
                try:
                    result = await self.manage(bridge, event, text)
                except ValueError as error:
                    result = str(error)
                if result:
                    await bridge._send_onebot_segments(event, [{'type': 'text', 'data': {'text': result}}])
        except Exception as error:
            logger.warning(f'进场管理失败：{type(error).__name__}')
        finally:
            event.stop_event()
        return True

    async def send_list(self, bridge, event, args):
        page = 1
        if args and (match := re.fullmatch(r'第([1-9][0-9]{0,5})页', args[-1])):
            page = int(match[1])
            args = args[:-1]
        if len(args) > 1 or (args and not re.fullmatch('[1-9][0-9]{0,18}', args[0])):
            return USAGE
        selected = args[0] if args else None
        offset = (page - 1) * LIST_PAGE_SIZE
        # Page keys first. Do not hold a DB cursor or a collection of large GIFs
        # across network awaits. Each image travels with its own rule.
        keys = self.db.execute(
            'SELECT gid,uid FROM rules WHERE (? IS NULL OR gid=?) ORDER BY gid,uid LIMIT ? OFFSET ?',
            (selected, selected, LIST_PAGE_SIZE + 1, offset)).fetchall()
        if not keys:
            return '没有进场特效。' if page == 1 else '这一页没有进场特效。'
        status = []
        for key in keys[:LIST_PAGE_SIZE]:
            group, user = key
            row = self.db.execute('SELECT seconds,caption,gif FROM rules WHERE gid=? AND uid=?', key).fetchone()
            if not row:
                continue
            seconds, caption, gif = row
            text = f'群 {group} · QQ {user} · {seconds // 60} 分钟\n{caption}'
            parts = [{'type': 'text', 'data': {'text': text + '\n'}}, gif_segment(gif)]
            try:
                result = await asyncio.wait_for(bridge._send_onebot_segments(event, parts), 20)
                if delivery_receipt(result).outcome == 'success':
                    continue
            except Exception:
                pass
            status.append(f'{text}\n动图未确认送达，可用 /进场预览 {group} {user} 查看。')
        if len(keys) > LIST_PAGE_SIZE:
            status.append('查看下一页，请发送 ' + ' '.join(['/进场列表', *args, f'第{page + 1}页']))
        return '\n'.join(status)

    async def manage(self, bridge, event, text):
        sender = str(event.get_sender_id())
        admins = {s.strip() for s in os.getenv('LONGTU_QQ_ADMIN_USERS', '').split(',') if s.strip()}
        if sender not in admins:
            return '只有超级管理员可以设置进场特效。'
        parts = text.strip().split(maxsplit=3)
        command = parts[0]
        if command == '/进场列表':
            return await self.send_list(bridge, event, parts[1:])
        takes_value = command in ('/进场添加', '/进场文案', '/进场冷却')
        if command not in COMMANDS or len(parts) != (4 if takes_value else 3):
            return USAGE
        group, user = parts[1:3]
        key = (group, user)
        if command == '/进场删除':
            if key not in self.targets:
                return '未找到这条进场特效。'
            self.remove(key)
            return f'已删除群 {group} 中 QQ {user} 的进场特效。'
        groups = bridge._allowed_groups()
        if groups and group not in groups:
            return '该群未开启机器人。'
        if command == '/进场添加':
            args = parts[3].split(maxsplit=1)
            if len(args) != 2 or user == str(event.get_self_id()):
                return USAGE
            seconds = interval_seconds(args[0])
            validate_caption(args[1])
            data = await attached_gif(bridge, event)
            first_pending = self.configure(key, seconds, args[1], data, time.time())
            timing = '首次发言立即欢迎，之后' if first_pending else '已重新计时，'
            return f'已设置群 {group} 中 QQ {user} 的进场特效。{timing}连续沉默 {seconds // 60} 分钟后再发言触发。'
        if command in ('/进场文案', '/进场冷却', '/进场换图'):
            if not self.db.execute('SELECT 1 FROM rules WHERE gid=? AND uid=?', key).fetchone():
                return '未找到这条进场特效，请先用 /进场添加 设置。'
            if command == '/进场文案':
                value = parts[3]
                validate_caption(value)
                sql = 'UPDATE rules SET caption=? WHERE gid=? AND uid=?'
                change = '欢迎词'
            elif command == '/进场冷却':
                value = interval_seconds(parts[3])
                sql = 'UPDATE rules SET seconds=? WHERE gid=? AND uid=?'
                change = f'冷却时长为 {value // 60} 分钟'
            else:
                value = await attached_gif(bridge, event)
                validate_gif(value)
                sql = 'UPDATE rules SET gif=? WHERE gid=? AND uid=?'
                change = '动图'
            # No write transaction across a GIF download. Update only the requested
            # column, even if another admin edited the rule or someone spoke meanwhile.
            with self.db:
                if not self.db.execute(sql, (value, *key)).rowcount:
                    return '这条进场特效已删除，未做修改。'
            return f'群 {group} 中 QQ {user} 已更新{change}，保留上次发言时间。'
        content = self.content(key)
        if not content:
            return '未找到这条进场特效。'
        await asyncio.wait_for(bridge._send_onebot_segments(event, segments(user, *content, preview=True)), 20)
        return ''


@track_reply
async def _send_greeting(bridge, event, logger, key, content):
    try:
        result = await asyncio.wait_for(bridge._send_onebot_segments(event, segments(key[1], *content)), 20)
        receipt = delivery_receipt(result)
        logger.info(f'进场特效 group={key[0]} outcome={receipt.outcome} receipt={receipt.message_id}')
    except Exception as error:
        logger.warning(f'进场特效未确认送达，不重发 group={key[0]} {type(error).__name__}')
