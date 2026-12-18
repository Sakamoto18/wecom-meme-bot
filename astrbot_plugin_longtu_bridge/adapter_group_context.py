"""Adapter-backed history lookup; selection limits are shared with legacy."""
import asyncio
import time

from .group_context import MAX_MESSAGES, context_from_history


async def fetch_recent_group_context(event, image_loader, *, text="", pure_mention=False, include_images=True,
                                     transport=None, image_cache=None):
    if transport is None or not transport.available or not transport.capabilities.history:
        return {}
    group_id = str(event.get_group_id())
    # Capture time before the lookup, so later messages cannot silently change
    # the question while an earlier @ is being processed.
    now = time.time()
    raw_event = getattr(event.message_obj, "raw_message", None)
    if isinstance(raw_event, dict) and isinstance(raw_event.get("time"), (int, float)):
        now = min(now, raw_event["time"])
    raw = await asyncio.wait_for(transport.history(group_id, str(event.message_obj.message_id), MAX_MESSAGES), timeout=3)
    return await context_from_history(event, raw, now, image_loader, include_images, image_cache)
