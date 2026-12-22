"""Admission control for renderer work. Never interrupt an admitted reply or playback."""
import asyncio
import ctypes
import itertools
import logging
import os
import tempfile
import time
from contextlib import asynccontextmanager
from pathlib import Path

log = logging.getLogger('uvicorn.error')
VIDEO, LIVE, PROACTIVE, LEARN, SCHEDULED = range(5)


def system_times():
    if os.name != 'nt':
        return None
    idle, kernel, user = (ctypes.c_ulonglong() for _ in range(3))
    if ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)):
        return idle.value, kernel.value + user.value
    return None


async def sample_cpu(pool):
    previous = system_times()
    while previous:
        await asyncio.sleep(2)
        current = system_times()
        if not current:
            pool.hot = False
            pool.wake()
            return
        delta = current[1] - previous[1]
        if delta > 0:
            pool.observe(100 * (1 - (current[0] - previous[0]) / delta))
        previous = current


class BrowserPool:
    def __init__(self, capacity, *, shared=False):
        self.capacity = capacity
        self.shared = shared
        self.active = 0
        self.hot = False
        self.high_samples = 0
        self.cool_samples = 0
        self.queue = {}
        self.sequence = itertools.count()

    def observe(self, percent):
        # A single dip below the high watermark is common between page loads.
        # Only background admission waits for a sustained recovery.
        self.high_samples = self.high_samples + 1 if percent >= 85 else 0
        self.cool_samples = self.cool_samples + 1 if percent < 65 else 0
        if self.high_samples >= 3:
            self.hot = True
        elif self.hot and self.cool_samples >= 3:
            self.hot = False
            self.wake()

    def wake(self):
        for event in self.queue.values():
            event.set()

    def try_lock(self):
        # The anonymous card fallback runs in a separate process on Windows.
        if not self.shared:
            return True
        import msvcrt
        file = (Path(tempfile.gettempdir()) / 'longtu-provider-render.lock').open('a+b')
        file.seek(0)
        try:
            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            file.close()
            return None
        return file

    @asynccontextmanager
    async def load(self, kind, priority=LIVE, wait=30):
        if len(self.queue) >= 24:
            raise TimeoutError('browser queue full')
        key = (priority, next(self.sequence))
        event = self.queue[key] = asyncio.Event()
        start = time.monotonic()
        lock = None
        try:
            async with asyncio.timeout(wait):
                while True:
                    event.clear()
                    if key == min(self.queue) and self.active < self.capacity and not (priority >= PROACTIVE and self.hot):
                        lock = self.try_lock()
                        if lock:
                            break
                        # Only the head waiter contending with a different
                        # process must poll. Local releases/recovery wake us.
                        try:
                            await asyncio.wait_for(event.wait(), .2)
                        except TimeoutError:
                            pass
                    else:
                        await event.wait()
            self.queue.pop(key)
            self.active += 1
            self.wake()
            admitted = time.monotonic()
            outcome = 'ok'
            try:
                yield
            except BaseException as error:
                outcome = type(error).__name__
                raise
            finally:
                self.active -= 1
                log.info('Browser kind=%s queue_ms=%d work_ms=%d outcome=%s', kind,
                         (admitted-start)*1000, (time.monotonic()-admitted)*1000, outcome)
        finally:
            if lock and self.shared:
                lock.close()
            if self.queue.pop(key, None) is not None:
                log.info('Browser queue stopped kind=%s queue_ms=%d', kind, (time.monotonic()-start)*1000)
            self.wake()


small = (os.cpu_count() or 1) <= 2
browser_pool = BrowserPool(1 if small else 2, shared=small and os.name == 'nt')


async def while_connected(request, operation):
    """A disconnected HTTP client owns no remaining search or queue entry."""
    job = asyncio.create_task(operation)
    try:
        while not job.done():
            if await request.is_disconnected():
                return {'status': 'failed', 'code': 'cancelled'}
            await asyncio.wait([job], timeout=.25)
        return await job
    finally:
        if not job.done():
            job.cancel()
        await asyncio.gather(job, return_exceptions=True)


async def search_page(ctx):
    # The protocol may have created a tab even if its caller was cancelled
    # before new_page() returned. Reap that tab as soon as its handle arrives.
    opening = asyncio.create_task(ctx.new_page())
    try:
        return await asyncio.shield(opening)
    except asyncio.CancelledError:
        try:
            async with asyncio.timeout(4):
                page = await opening
                await page.close()
        except Exception:
            pass
        raise


async def metadata_assets(route):
    if route.request.resource_type in {'image', 'font', 'media'}:
        await route.abort()
    else:
        await route.continue_()
