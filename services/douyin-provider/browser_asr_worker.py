"""One cancellable ASR process; keep model weights warm between watched videos."""
import asyncio
import json
import os
from pathlib import Path
from contextlib import suppress


class AsrWorker:
    def __init__(self):
        self.process = None
        self.loading = None
        self.reader = None
        self.stages = []

    def warmup(self):
        if not os.getenv('QQ_VIDEO_LEARNING_ASR_PYTHON', '').strip():
            return None
        if self.loading is None:
            self.loading = asyncio.create_task(self._start())
            # Warmup can finish before the recording does. Retrieve failures so
            # they do not become unhandled tasks; transcribe still sees them.
            self.loading.add_done_callback(lambda t: None if t.cancelled() else t.exception())
        return self.loading

    async def _start(self):
        self.stages = []
        python = os.environ['QQ_VIDEO_LEARNING_ASR_PYTHON']
        script = Path(__file__).resolve().parents[2] / 'scripts/asr_transcribe.py'
        env = dict(os.environ, ASR_MODEL=os.getenv('QQ_VIDEO_LEARNING_ASR_MODEL', 'small'),
                   OMP_NUM_THREADS='1', OPENBLAS_NUM_THREADS='1', MKL_NUM_THREADS='1',
                   OMP_WAIT_POLICY='PASSIVE')
        options = {}
        if os.name == 'nt':
            import subprocess
            options['creationflags'] = subprocess.BELOW_NORMAL_PRIORITY_CLASS
        self.process = await asyncio.create_subprocess_exec(
            python, str(script), '--worker', stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env=env, limit=1024 * 1024, **options)
        async def diagnostics():
            while line := await self.process.stderr.readline():
                with suppress(ValueError):
                    row = json.loads(line)
                    if isinstance(row, dict) and row.get('stage'):
                        self.stages = (self.stages + [row])[-10:]
        self.reader = asyncio.create_task(diagnostics())
        ready = await asyncio.wait_for(self.process.stdout.readline(), 150)
        if not ready or not json.loads(ready).get('ready'):
            raise ValueError('音频模型启动失败')

    async def transcribe(self, audio, progress, timeout):
        try:
            task = self.warmup()
            if task is None:
                raise ValueError('未配置音频转写')
            await asyncio.shield(task)
            if self.process.returncode is not None:
                raise ValueError('音频转写进程已退出')
            request = json.dumps({'audio': str(audio), 'progress': str(progress)}) + '\n'
            self.process.stdin.write(request.encode('utf8'))
            await self.process.stdin.drain()
            line = await asyncio.wait_for(self.process.stdout.readline(), timeout)
            if not line:
                raise ValueError('音频转写进程未返回结果')
            result = json.loads(line)
            if result.get('error'):
                raise ValueError(result['error'])
            return result['rows']
        except BaseException:
            await self.close()
            raise

    async def close(self):
        if self.loading is not None and not self.loading.done():
            self.loading.cancel()
            await asyncio.gather(self.loading, return_exceptions=True)
        if self.process is not None and self.process.returncode is None:
            with suppress(ProcessLookupError):
                if os.name == 'nt':
                    killer = await asyncio.create_subprocess_exec(
                        'taskkill', '/PID', str(self.process.pid), '/T', '/F',
                        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
                    await killer.wait()
                else:
                    self.process.kill()
            await self.process.wait()
        if self.reader is not None:
            await asyncio.gather(self.reader, return_exceptions=True)
        self.loading = self.reader = self.process = None


worker = AsrWorker()
