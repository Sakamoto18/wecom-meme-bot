import asyncio
import unittest
from astrbot_plugin_longtu_bridge.reply_activity import activity_for, track_reply


class Bridge:
    @track_reply
    async def handle(self):
        yield 'reply'
        await asyncio.sleep(0)

    @track_reply
    async def official(self, wait):
        await wait.wait()


class ActivityTests(unittest.IsolatedAsyncioTestCase):
    async def test_generator_remains_busy_during_yielded_delivery(self):
        bridge = Bridge()
        generator = bridge.handle()
        self.assertEqual(await generator.__anext__(), 'reply')
        self.assertEqual(activity_for(bridge).status()['activeMessages'], 1)
        with self.assertRaises(StopAsyncIteration):
            await generator.__anext__()
        self.assertEqual(activity_for(bridge).status()['activeMessages'], 0)

    async def test_generator_closed_on_failed_delivery_releases_activity(self):
        bridge = Bridge()
        generator = bridge.handle()
        await generator.__anext__()
        await generator.aclose()
        self.assertEqual(activity_for(bridge).status()['activeMessages'], 0)

    async def test_official_and_onebot_share_activity_and_cancellation_cleans_up(self):
        bridge = Bridge()
        wait = asyncio.Event()
        official = asyncio.create_task(bridge.official(wait))
        await asyncio.sleep(0)
        onebot = bridge.handle()
        await onebot.__anext__()
        self.assertEqual(activity_for(bridge).status()['activeMessages'], 2)
        official.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await official
        self.assertEqual(activity_for(bridge).status()['activeMessages'], 1)
        await onebot.aclose()
        self.assertEqual(activity_for(bridge).status()['activeMessages'], 0)
