import datetime as dt
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

path = Path(__file__).resolve().parents[1] / 'scripts/windows/monitor-runtime.py'
spec = importlib.util.spec_from_file_location('runtime_monitor', path)
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)


class MonitorTests(unittest.IsolatedAsyncioTestCase):
    def test_cpu_excludes_idle_and_normalizes_qq_to_machine_capacity(self):
        idle = Mock(pid=0)
        qq = Mock(pid=5, info={'create_time': 12, 'name': 'QQ.exe'},
                  cpu_percent=Mock(return_value=80), memory_info=Mock(return_value=SimpleNamespace(rss=1024**2)))
        with patch.object(monitor.psutil, 'cpu_percent', return_value=[10, 20]), \
             patch.object(monitor.psutil, 'process_iter', return_value=[idle, qq]), \
             patch.object(monitor.psutil, 'virtual_memory', return_value=SimpleNamespace(percent=30)):
            sampler = monitor.CpuSampler()
            self.assertIsNone(sampler.sample()['qqProcesses'][0]['cpuPercent'])
            result = sampler.sample()
            self.assertEqual(result['cpuPercent'], 15)
            self.assertEqual(result['qqProcesses'][0]['cpuPercent'], 40)
            self.assertEqual([p['pid'] for p in result['topProcesses']], [5])
            idle.cpu_percent.assert_not_called()

    def test_retention_and_rotation_only_touch_owned_metrics(self):
        with tempfile.TemporaryDirectory() as temporary:
            folder = Path(temporary)
            now = dt.datetime.now(dt.timezone.utc)
            old = folder / 'runtime-2000-01-01.jsonl'
            old.write_text('old')
            os.utime(old, (0, 0))
            unrelated = folder / 'other.jsonl'
            unrelated.write_text('keep')
            for n in range(3):
                monitor.append_sample(folder, {'n': n}, now=now, max_bytes=1)
            current = folder / f'runtime-{now:%Y-%m-%d}.jsonl'
            self.assertEqual(json.loads(current.read_text()), {'n': 2})
            self.assertEqual(json.loads(current.with_suffix('.jsonl.1').read_text()), {'n': 1})
            self.assertFalse(old.exists())
            self.assertEqual(unrelated.read_text(), 'keep')

    async def test_status_reads_only_health_and_preserves_offline(self):
        socket = AsyncMock()
        socket.__aiter__.return_value = [
            SimpleNamespace(type=monitor.aiohttp.WSMsgType.TEXT, data=json.dumps({'post_type': 'message', 'secret': 'ignored'})),
            SimpleNamespace(type=monitor.aiohttp.WSMsgType.TEXT, data=json.dumps({
                'echo': 'runtime-health', 'status': 'ok', 'data': {'online': False, 'good': False}})),
        ]
        connection = AsyncMock()
        connection.__aenter__.return_value = socket
        session = Mock(ws_connect=Mock(return_value=connection))
        result = await monitor.onebot_status(session, {'ONEBOT_TOKEN': 'test-secret'})
        self.assertTrue(result['ok'])
        self.assertFalse(result['online'])
        self.assertNotIn('secret', json.dumps(result))
        socket.send_json.assert_awaited_once_with({'action': 'get_status', 'params': {}, 'echo': 'runtime-health'})

    async def test_failed_health_probe_is_not_reported_as_online(self):
        session = Mock(ws_connect=Mock(side_effect=TimeoutError('test-secret')))
        result = await monitor.onebot_status(session, {'ONEBOT_TOKEN': 'test-secret'})
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'TimeoutError')
        self.assertNotIn('test-secret', json.dumps(result))


if __name__ == '__main__':
    unittest.main()
