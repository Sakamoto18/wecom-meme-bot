"""Track the complete handler, including generator suspension during delivery."""
from contextlib import contextmanager
from functools import wraps
import inspect
import time


class ReplyActivity:
    def __init__(self):
        self.active = 0
        self.last_activity = time.monotonic()

    @contextmanager
    def handling(self):
        self.active += 1
        self.last_activity = time.monotonic()
        try:
            yield
        finally:
            self.active -= 1
            self.last_activity = time.monotonic()

    def status(self):
        return {'activeMessages': self.active,
                'idleSeconds': 0 if self.active else time.monotonic() - self.last_activity}


def activity_for(bridge):
    if not hasattr(bridge, '_reply_activity'):
        bridge._reply_activity = ReplyActivity()
    return bridge._reply_activity


def track_reply(handler):
    if inspect.isasyncgenfunction(handler):
        @wraps(handler)
        async def generator(self, *args, **kwargs):
            with activity_for(self).handling():
                inner = handler(self, *args, **kwargs)
                try:
                    async for result in inner:
                        yield result
                finally:
                    await inner.aclose()
        return generator

    @wraps(handler)
    async def coroutine(self, *args, **kwargs):
        with activity_for(self).handling():
            return await handler(self, *args, **kwargs)
    return coroutine
