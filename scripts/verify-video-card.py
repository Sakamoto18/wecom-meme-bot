"""Render the deployed Bridge's actual _video_card method without sending a chat.

Run inside AstrBot with a JSON video message returned by the live Node resolver:
  python verify-video-card.py PLUGIN_DIR message.json result.png
"""
import asyncio
import base64
import importlib
import json
import logging
import sys
from pathlib import Path

import aiohttp


async def main():
    plugin_dir, message_file, output = map(Path, sys.argv[1:])
    sys.path.insert(0, str(plugin_dir.resolve().parent))
    bridge_type = importlib.import_module(plugin_dir.name + '.main').LongtuQqBridge
    bridge = bridge_type.__new__(bridge_type)
    bridge.cover_cache = {}
    message = json.loads(message_file.read_text())
    async with aiohttp.ClientSession() as session:
        bridge.session = session
        encoded = await bridge._video_card(message)
    if not encoded:
        raise RuntimeError("Live Bridge returned no card")
    output.write_bytes(base64.b64decode(encoded))
    print(json.dumps({"provider": message.get("provider"), "title": message.get("title"),
        "author": message.get("author"), "avatar": bool(message.get("avatarUrl")),
        "description_chars": len(message.get("description") or ""),
        "tags": message.get("tags", []), "image_bytes": output.stat().st_size}, ensure_ascii=False))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    asyncio.run(main())
