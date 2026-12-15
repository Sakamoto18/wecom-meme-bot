"""Render platform metadata without mixing in the QQ sharer's identity."""
import io
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps

ASSETS = Path(__file__).resolve().parent / "assets"
LOGOS = {"bilibili": "bilibili.png", "xiaohongshu": "xiaohongshu.png", "douyin": "douyin.png"}

try:
    from .card_text import SystemFont, TextDraw, encode_card, fit_text, wrap_text, text_clusters, renderable_text
except ImportError:  # Standalone image verification script.
    from card_text import SystemFont, TextDraw, encode_card, fit_text, wrap_text, text_clusters, renderable_text


card_font = SystemFont


def text_width(text, font):
    return font.getlength(text)


def draw_rich_text(card, xy, text, font, fill, max_width=None):
    TextDraw(card).text(xy, text, font=font, fill=fill, max_width=max_width)


def draw_author(card, author, font):
    draw_rich_text(card, (78, 26), fit_text(author, font, 490), font, "#333333")


def card_footer(message):
    description = str(message.get("description") or "").strip()
    if message.get("provider") == "bilibili":
        ai_summary = str(message.get("aiSummary") or "").strip()
        if ai_summary:
            # Keep the source description visually separate from the optional
            # AI conclusion.  A blank line makes the two independently sourced
            # sections readable on the compact share card.
            summary = "AI总结：" + ai_summary
            return "\n\n".join(part for part in (description, summary) if part)
        # B 站 AI 总结依赖视频自身的能力和登录态。卡片明确标记不可用，
        # 避免用户误以为机器人漏抓了简介；这不会影响视频发送。
        if message.get("aiSummaryStatus"):
            summary = "AI总结：该视频不支持 AI 总结"
            return "\n\n".join(part for part in (description, summary) if part)
        return description
    tags = message.get("tags")
    if not isinstance(tags, list):
        tags = []
    topics = []
    for tag in tags:
        if isinstance(tag, dict):
            tag = tag.get("name") or tag.get("tag_name") or ""
        if isinstance(tag, str):
            tag = tag.replace("[话题]", "").strip().strip("#").strip()
            if tag and tag not in topics:
                topics.append(tag)
    description = description.replace("[话题]", "")
    missing = ["#" + tag for tag in topics if "#" + tag not in description]
    return "\n".join(part for part in (description, "  ".join(missing)) if part)



def gallery_grid(previews, total, width=712):
    count = min(total, 9)
    columns = min(count, 3)
    gap = 5
    cell = (width - gap * (columns - 1)) // columns
    rows = (count + columns - 1) // columns
    grid = Image.new("RGB", (width, rows * cell + (rows - 1) * gap), "white")
    for index in range(count):
        tile = Image.new("RGB", (cell, cell), "#eeeeee")
        raw = previews[index] if index < len(previews) else b""
        if raw:
            try:
                with Image.open(io.BytesIO(raw)) as source:
                    tile = ImageOps.fit(ImageOps.exif_transpose(source).convert("RGB"),
                                        (cell, cell), method=Image.Resampling.LANCZOS)
            except (OSError, ValueError):
                pass
        if index == 8 and total > 9:
            tile = Image.blend(tile, Image.new("RGB", tile.size, "black"), 0.48)
            TextDraw(tile).text((cell / 2, cell / 2), f"+{total - 9}",
                                     font=card_font(48), fill="white", anchor="mm")
        if tile.info.get('_card_text'):
            tile = Image.open(io.BytesIO(encode_card(tile))).convert('RGB')
        grid.paste(tile, ((index % columns) * (cell + gap), (index // columns) * (cell + gap)))
    return grid


def render_video_card(message, cover_bytes=b"", avatar_bytes=b"", preview_bytes=None):
    width, padding = 760, 24
    font, small = card_font(30), card_font(22)
    title = str(message.get("title") or "").strip()
    if re.fullmatch(r"[a-fA-F0-9]{24,}(?:[_-]\w+)*", title):
        title = ""
    title_lines = wrap_text(title, font, width - padding * 2) if title else []
    title_y, title_step = 82, 40
    cover_y = title_y + len(title_lines) * title_step + 20
    cover = None
    portrait = False
    if preview_bytes is not None and len(message.get("images") or []) > 1:
        cover = gallery_grid(preview_bytes, len(message["images"]))
    elif cover_bytes:
        # 状态码正常但内容不是图片（CDN 的 200 错误页、截断的响应）时，只
        # 放弃封面，卡片其余部分照常渲染。gallery_grid 同理。
        try:
            cover = Image.open(io.BytesIO(cover_bytes)).convert("RGB")
        except (OSError, ValueError):
            cover = None
        if cover:
            portrait = cover.height > cover.width
            target = (430, 760) if portrait else (712, 400)
            scale = min(target[0] / cover.width, target[1] / cover.height)
            cover = cover.resize((round(cover.width * scale), round(cover.height * scale)), Image.Resampling.LANCZOS)
    cover_height = cover.height if cover else 0
    footer = card_footer(message)
    footer_lines = wrap_text(footer, small, width - padding * 2) if footer else []
    footer_y = cover_y + cover_height + 24
    # Fixed height previously clipped all footer text under portrait covers.
    height = footer_y + len(footer_lines) * 32 + padding
    card = Image.new("RGB", (width, height), "white")
    draw = TextDraw(card)
    author = str(message.get("author") or "").strip()
    if avatar_bytes:
        try:
            avatar = Image.open(io.BytesIO(avatar_bytes)).convert("RGB")
        except (OSError, ValueError):
            avatar = None
        if avatar:
            avatar = ImageOps.fit(avatar, (44, 44), method=Image.Resampling.LANCZOS)
            # Supersample the circular mask for a smooth edge at the displayed size.
            mask = Image.new("L", (176, 176), 0)
            ImageDraw.Draw(mask).ellipse((0, 0, 175, 175), fill=255)
            mask = mask.resize(avatar.size, Image.Resampling.LANCZOS)
            card.paste(avatar, (padding, 20), mask)
    if author:
        draw_author(card, author, small)
    if message.get("provider") == "bilibili" and message.get("publishedAt"):
        try:
            published = datetime.fromtimestamp(float(message["publishedAt"]), timezone(timedelta(hours=8)))
            draw.text((78, 55), published.strftime("%Y-%m-%d %H:%M"),
                      font=card_font(16), fill="#888888")
        except (ValueError, TypeError, OverflowError, OSError):
            pass
    logo_file = LOGOS.get(str(message.get("provider") or ""))
    if logo_file:
        # Official website assets downloaded once, with provenance.
        with Image.open(ASSETS / "logos" / logo_file) as original:
            logo = original.convert("RGBA")
        logo.thumbnail((112, 52), Image.Resampling.LANCZOS)
        card.paste(logo, (width - padding - logo.width, 20 + (44 - logo.height) // 2), logo)
    for i, line in enumerate(title_lines):
        draw_rich_text(card, (padding, title_y + i * title_step), line, font, "#44208f")
    if cover:
        card.paste(cover, (padding if portrait else (width - cover.width) // 2, cover_y))
    is_bilibili = message.get("provider") == "bilibili"
    color = "#666666" if is_bilibili else "#333333"
    summary_started = False
    for i, line in enumerate(footer_lines):
        if is_bilibili and line.startswith("AI总结："):
            summary_started = True
        # Keep the source description black while the separately sourced AI
        # conclusion retains its gray tone, making the two sections distinct.
        line_color = color if summary_started or not is_bilibili else "#000000"
        draw_rich_text(card, (padding, footer_y + i * 32), line, small, line_color)
    return encode_card(card)
