"""Low frequency CPU/OneBot evidence; never restarts services or sends messages.

Run with AstrBot's existing Python (psutil/aiohttp). Output contains process
metadata and health flags only, no command lines, tokens or message content.
"""
import argparse
import asyncio
import datetime as dt
import json
import logging
import os
import time
from pathlib import Path

import aiohttp
import psutil


def environment(root):
    values = {}
    for name in ('.env.qq', '.env.windows'):
        for line in (root / name).read_text(encoding='utf-8-sig').splitlines():
            if '=' in line and not line.lstrip().startswith('#'):
                key, value = line.split('=', 1)
                values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def append_sample(directory, row, now=None, max_bytes=8 * 1024 * 1024):
    now = now or dt.datetime.now(dt.timezone.utc)
    directory.mkdir(parents=True, exist_ok=True)
    # Three daily files plus one bounded overflow per day, never runtime DBs.
    for old in directory.glob('runtime-*.jsonl*'):
        if now.timestamp() - old.stat().st_mtime > 3 * 86400:
            old.unlink()
    dest = directory / f'runtime-{now:%Y-%m-%d}.jsonl'
    if dest.exists() and dest.stat().st_size >= max_bytes:
        # Windows can temporarily deny rename while another process has the
        # file open. Keep the cap and the recorder alive even on a long lock.
        for delay in (0, .05, .15, .3):
            if delay:
                time.sleep(delay)
            try:
                dest.replace(dest.with_suffix('.jsonl.1'))
                break
            except PermissionError:
                continue
        else:
            logging.warning('Metrics rotation blocked, skipping one sample')
            return
    with dest.open('a', encoding='utf-8') as stream:
        stream.write(json.dumps(row, ensure_ascii=False, separators=(',', ':')) + '\n')


PORT_ROLES = {8787: 'backend', 9001: 'provider', 8790: 'astrbot', 6199: 'astrbot',
              6201: 'napcat', 8796: 'adapter'}
IMAGE_ROLES = {'qq.exe': 'qq', 'napcatwinbootmain.exe': 'napcat',
               'msmpeng.exe': 'defender', 'ydservice.exe': 'hostSecurity',
               'system': 'system', 'tiworker.exe': 'maintenance',
               'compattelrunner.exe': 'maintenance', 'cleanmgr.exe': 'maintenance',
               'tesseract.exe': 'ocr', 'ffmpeg.exe': 'ffmpeg'}


def process_role(row, tree, roots):
    """Attribute children to a live local listener, without command lines."""
    pid = row['pid']
    name = (row['name'] or '').lower()
    if pid == os.getpid():
        return 'monitor'
    if name in IMAGE_ROLES:
        return IMAGE_ROLES[name]
    if name not in {'msedge.exe', 'python.exe', 'node.exe'}:
        return 'other'
    owner = None
    for _ in range(12):
        if pid in roots:
            owner = roots[pid]
            break
        if pid not in tree:
            break
        created, parent = tree[pid]
        if parent not in tree or not created or not tree[parent][0] or tree[parent][0] > created:
            break
        pid = parent
    if name == 'msedge.exe':
        return {'provider': 'providerEdge', 'astrbot': 'cardEdge'}.get(owner, 'otherEdge')
    return owner or ('otherNode' if name == 'node.exe' else 'otherPython')


class CpuSampler:
    def __init__(self):
        self.processes = {}
        self.parents = {}
        self.listeners = {}
        self.refresh_at = 0
        psutil.cpu_percent(percpu=True)

    def listener_roles(self, tree):
        now = time.monotonic()
        if now >= self.refresh_at or any(tree.get(pid, (None,))[0] != created
                                         for pid, (created, _) in self.listeners.items()):
            self.refresh_at = now + 120
            try:
                sockets = psutil.net_connections(kind='tcp4')
                self.listeners = {s.pid: (tree[s.pid][0], PORT_ROLES[s.laddr.port])
                                  for s in sockets if s.status == psutil.CONN_LISTEN
                                  and s.laddr.ip == '127.0.0.1' and s.laddr.port in PORT_ROLES
                                  and s.pid in tree and tree[s.pid][0]}
            except (psutil.Error, OSError):
                self.listeners = {}
        return {pid: role for pid, (_, role) in self.listeners.items()}

    def sample(self):
        cores = psutil.cpu_percent(percpu=True)
        rows, live, tree = [], set(), {}
        # The installed psutil exposes a native one-shot Windows snapshot.
        # Older versions can still use the public per-process method.
        snapshot = getattr(psutil, '_ppid_map', None) if os.name == 'nt' else None
        parents = None
        for proc in psutil.process_iter(['pid', 'name', 'create_time']):
            if proc.pid == 0:  # Windows idle counter is unused CPU, not a busy process.
                continue
            try:
                key = (proc.pid, proc.info['create_time'])
                live.add(key)
                known = key in self.processes
                cached = self.processes.setdefault(key, proc)
                cpu = cached.cpu_percent() / max(1, len(cores))
                if key not in self.parents:
                    self.parents[key] = None
                    if (proc.info['name'] or '').lower() in ('msedge.exe', 'node.exe', 'python.exe'):
                        if snapshot and parents is None:
                            try:
                                parents = snapshot()
                            except (psutil.Error, OSError):
                                snapshot = None
                        try:
                            self.parents[key] = parents.get(proc.pid) if parents is not None else proc.ppid()
                        except (psutil.Error, OSError):
                            pass
                tree[proc.pid] = (key[1], self.parents[key])
                rows.append({'pid': proc.pid, 'name': proc.info['name'],
                             'cpuPercent': round(cpu, 2) if known else None,
                             'rssMiB': round(cached.memory_info().rss / 1024 ** 2, 1)})
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
        self.processes = {k: v for k, v in self.processes.items() if k in live}
        self.parents = {k: v for k, v in self.parents.items() if k in live}
        roles = self.listener_roles(tree)
        groups = {}
        for row in rows:
            if row['cpuPercent'] is not None:
                role = process_role(row, tree, roles)
                groups[role] = round(groups.get(role, 0) + row['cpuPercent'], 2)
        qq = [r for r in rows if (r['name'] or '').lower() in ('qq.exe', 'napcatwinbootmain.exe')]
        return {'cpuPercent': round(sum(cores) / max(1, len(cores)), 2),
                'coreCpuPercent': cores, 'memoryPercent': psutil.virtual_memory().percent,
                'cpuByRole': groups,
                'newProcessCount': sum(r['cpuPercent'] is None for r in rows),
                'qqProcesses': qq,
                'topProcesses': sorted(rows, key=lambda r: r['cpuPercent'] or 0, reverse=True)[:5]}


async def onebot_status(session, env):
    started = time.monotonic()
    try:
        async with asyncio.timeout(3):
            async with session.ws_connect(env.get('ONEBOT_FORWARD_URL') or 'ws://127.0.0.1:6201/ws',
                    headers={'Authorization': 'Bearer ' + env['ONEBOT_TOKEN']}) as socket:
                await socket.send_json({'action': 'get_status', 'params': {}, 'echo': 'runtime-health'})
                async for frame in socket:
                    if frame.type != aiohttp.WSMsgType.TEXT:
                        continue
                    body = json.loads(frame.data)
                    if body.get('echo') != 'runtime-health':
                        continue
                    data = body.get('data') or {}
                    return {'ok': body.get('status') == 'ok' and body.get('retcode', 0) == 0,
                            'online': data.get('online'), 'good': data.get('good'),
                            'latencyMs': round((time.monotonic() - started) * 1000)}
                return {'ok': False, 'error': 'ConnectionClosed'}
    except Exception as error:
        return {'ok': False, 'error': type(error).__name__,
                'latencyMs': round((time.monotonic() - started) * 1000)}


async def run(root, interval, samples):
    env = environment(root)
    sampler = CpuSampler()
    sampler.sample()  # Prime process counters; first deltas require an interval.
    await asyncio.sleep(1)
    async with aiohttp.ClientSession() as session:
        count = 0
        while not samples or count < samples:
            started = time.monotonic()
            row = {'at': dt.datetime.now(dt.timezone.utc).isoformat(), **sampler.sample()}
            row['onebot'] = await onebot_status(session, env)
            append_sample(root / 'data/windows/metrics', row)
            count += 1
            if not samples or count < samples:
                await asyncio.sleep(max(0, interval - (time.monotonic() - started)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument('--interval', type=float, default=15)
    parser.add_argument('--samples', type=int, default=0, help='0 runs continuously')
    args = parser.parse_args()
    if args.interval < 5 or args.samples < 0:
        parser.error('interval must be >=5 seconds; samples must be >=0')
    asyncio.run(run(args.root, args.interval, args.samples))
