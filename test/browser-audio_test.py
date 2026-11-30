import asyncio
import base64
import io
import os
import sys
import unittest
import wave
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/douyin-provider'))
import browser_audio
from browser_asr_worker import AsrWorker

class AudioTests(unittest.IsolatedAsyncioTestCase):
    async def run_asr(self, code):
        data = io.BytesIO()
        with wave.open(data, 'wb') as wav:
            wav.setparams((1, 2, 16000, 0, 'NONE', 'NONE'))
            wav.writeframes(b'\x01\x00' * 16000)
        page = AsyncMock()
        page.evaluate.return_value = base64.b64encode(data.getvalue()).decode()
        spawn = asyncio.create_subprocess_exec
        wait = asyncio.wait_for
        worker = AsrWorker()
        protocol = 'import json,sys,os; print(\'{"ready":true}\',flush=True); request=json.loads(sys.stdin.readline()); os.environ["ASR_PROGRESS_PATH"]=request["progress"]; '
        async def fake_spawn(*args, **kwargs):
            if args[0] == 'taskkill':
                return await spawn(*args, **kwargs)
            return await spawn(sys.executable, '-c', protocol + code, **kwargs)
        async def short_wait(awaitable, timeout):
            # Windows child scheduling under browser load can exceed 300ms;
            # the simulated hung worker still sleeps for ten seconds.
            return await wait(awaitable, (3 if os.name == 'nt' else .3) if timeout == 120 else timeout)
        with patch.dict(os.environ, QQ_VIDEO_LEARNING_ASR_PYTHON=sys.executable), \
             patch.object(browser_audio, 'worker', worker), \
             patch.object(browser_audio.asyncio, 'create_subprocess_exec', fake_spawn), \
             patch.object(browser_audio.asyncio, 'wait_for', short_wait):
            try:
                await worker.warmup()
                return await browser_audio.transcribe_recording(page, {'ok': True})
            finally:
                await worker.close()

    async def test_cancelling_asr_stops_child_and_propagates_cancellation(self):
        data = io.BytesIO()
        with wave.open(data, 'wb') as wav:
            wav.setparams((1, 2, 16000, 0, 'NONE', 'NONE'))
            wav.writeframes(b'\x01\x00' * 16000)
        page = AsyncMock()
        page.evaluate.return_value = base64.b64encode(data.getvalue()).decode()
        spawn = asyncio.create_subprocess_exec
        created = asyncio.Event()
        children = []
        worker = AsrWorker()
        async def fake_spawn(*args, **kwargs):
            # Pass through Windows taskkill used by cancellation cleanup.
            if args[0] == 'taskkill':
                return await spawn(*args, **kwargs)
            child = await spawn(sys.executable, '-c', 'import time; print(\'{"ready":true}\',flush=True); time.sleep(30)', **kwargs)
            children.append(child)
            created.set()
            return child
        with patch.dict(os.environ, QQ_VIDEO_LEARNING_ASR_PYTHON=sys.executable), \
             patch.object(browser_audio, 'worker', worker), \
             patch.object(browser_audio.asyncio, 'create_subprocess_exec', fake_spawn):
            task = asyncio.create_task(browser_audio.transcribe_recording(page, {'ok': True}))
            await created.wait()
            await asyncio.sleep(0)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertIsNotNone(children[0].returncode)

    async def test_completed_audio(self):
        result = await self.run_asr('print(\'{"rows":[ {"start":0,"end":1,"text":"hello"} ]}\')')
        self.assertEqual(result['status'], 'transcribed')
        self.assertEqual(result['diagnostics']['audioSeconds'], 1)

    async def test_timeout_keeps_finished_segments_and_stops_child(self):
        result = await self.run_asr('import os,time; open(os.environ["ASR_PROGRESS_PATH"],"w").write(\'{"start":0,"end":0.5,"text":"hello"}\\n\'); time.sleep(10)')
        self.assertEqual(result['status'], 'partial', result)
        self.assertEqual(len(result['transcript']), 1)
        self.assertIn('仅学习部分音频', result['error'])

    async def test_timeout_without_segments_is_not_success(self):
        result = await self.run_asr('import time; time.sleep(10)')
        self.assertEqual(result['status'], 'unavailable')
        self.assertIn('本次未学习音频', result['error'])
        self.assertIn('尚无转写结果', result['error'])
        self.assertEqual(result['transcript'], [])

    async def test_model_worker_is_reused_and_returns_each_recordings_result(self):
        spawn = asyncio.create_subprocess_exec
        children = []
        code = '''import sys,json
print('{"ready":true}', flush=True)
for line in sys.stdin:
 request=json.loads(line)
 print(json.dumps({'rows':[{'text':request['audio']}]}),flush=True)
'''
        async def fake_spawn(*args, **kwargs):
            if args[0] == 'taskkill':
                return await spawn(*args, **kwargs)
            child = await spawn(sys.executable, '-c', code, **kwargs)
            children.append(child)
            return child
        worker = AsrWorker()
        with patch.dict(os.environ, QQ_VIDEO_LEARNING_ASR_PYTHON=sys.executable), \
             patch.object(browser_audio.asyncio, 'create_subprocess_exec', fake_spawn):
            try:
                worker.warmup()
                self.assertEqual(await worker.transcribe('first.wav', 'progress1', 2), [{'text': 'first.wav'}])
                self.assertEqual(await worker.transcribe('second.wav', 'progress2', 2), [{'text': 'second.wav'}])
                self.assertEqual(len(children), 1)
                await worker.close()
                self.assertEqual(await worker.transcribe('third.wav', 'progress3', 2), [{'text': 'third.wav'}])
                self.assertEqual(len(children), 2)
            finally:
                await worker.close()
        self.assertIsNotNone(children[0].returncode)

if __name__ == '__main__':
    unittest.main()
