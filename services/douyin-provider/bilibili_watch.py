"""Learn from rendered, normally playing web pages; never resolve media URLs."""
import asyncio
import math
from browser_work import browser_pool, LEARN
import re
import time
from contextlib import suppress
from urllib.parse import urlsplit
from browser_audio import START_AUDIO, transcribe_recording
from browser_asr_worker import worker as asr_worker

WATCH_SLOTS = asyncio.Semaphore(1)
QUEUE_SECONDS = 45
SETUP_COMMAND_SECONDS = 20


class WatchBusyError(ValueError):
    pass


class WatchStartupError(ValueError):
    """The viewer was admitted but the player could not start."""


class WatchSetupError(WatchStartupError):
    """A stale browser command can be retried once with a fresh context."""


async def setup_command(operation, stage):
    try:
        return await asyncio.wait_for(operation, SETUP_COMMAND_SECONDS)
    except TimeoutError as error:
        raise WatchSetupError(f'浏览器操作无响应：{stage}') from error


VIDEO = 'video, bwp-video'
STATE = """() => {
 const v = document.querySelector('video, bwp-video');
 return v ? {time: Number(v.currentTime), duration: Number(v.duration),
   paused: v.paused, ended: v.ended, ready: v.readyState,
   completion: window.__learningCompletion || null,
   bvid: window.__INITIAL_STATE__?.videoData?.bvid || location.pathname.match(/BV[0-9A-Za-z]{10}/)?.[0]} : null;
}"""

# Capture the frame the browser is currently playing, without forcing a whole
# desktop compositor screenshot each second. No seeking or media URL access.
VIDEO_FRAME = """() => {
 if (window.__learningCanvasUnavailable) return null;
 const v = document.querySelector('video, bwp-video');
 if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return null;
 try {
   const canvas = window.__learningFrameCanvas ||= document.createElement('canvas');
   const scale = Math.min(1, 640 / Math.max(v.videoWidth, v.videoHeight));
   const width = Math.round(v.videoWidth * scale), height = Math.round(v.videoHeight * scale);
   if (canvas.width !== width || canvas.height !== height) {canvas.width = width; canvas.height = height;}
   canvas.getContext('2d', {alpha: false}).drawImage(v, 0, 0, width, height);
   return canvas.toDataURL('image/jpeg', 0.75);
 } catch (e) {
   window.__learningCanvasUnavailable = true;
   return null;
 }
}"""


def watch_url(url):
    parts = urlsplit(url)
    if parts.scheme != 'https' or parts.username or parts.password or parts.port:
        raise ValueError('只允许 HTTPS B站视频网页')
    if parts.hostname == 'b23.tv' and re.fullmatch(r'/[A-Za-z0-9]+/?', parts.path):
        return url
    if parts.hostname in ('www.bilibili.com', 'bilibili.com') and re.fullmatch(r'/video/BV[0-9A-Za-z]{10}/?', parts.path):
        return url
    raise ValueError('只允许 B站视频或 b23 分享网页')


def playback_complete(state, target):
    duration = float(state.get('duration') or target)
    return bool(state.get('ended')) or float(state['time']) >= min(target, duration) - 0.25


# Record the original element's ended event before the site's auto-replay/next
# handlers can reset currentTime. This is evidence of completion, not a guess.
INSTALL_COMPLETION = """() => {
 const v = document.querySelector('video, bwp-video');
 window.__learningCompletion = null;
 v.loop = false;
 v.addEventListener('ended', () => {
   window.__learningCompletion = {time: Number(v.currentTime), duration: Number(v.duration)};
   v.pause();
 }, {once: true, capture: true});
}"""


def completed_time(state, target, highest):
    completion = state.get('completion')
    if completion and playback_complete(completion, target) and highest >= min(target, float(completion['duration'])) - 3:
        return min(target, float(completion['time']))
    if playback_complete(state, target) and highest >= min(target, float(state.get('duration') or target)) - 3:
        return min(target, float(state['time']))
    return None


async def screenshot_frame(page, session, box=None):
    if box:
        with suppress(Exception):
            data = await asyncio.wait_for(page.evaluate(VIDEO_FRAME), 2)
            if isinstance(data, str) and data.startswith('data:image/jpeg;base64,'):
                page._learning_capture_method = 'browser-video-canvas'
                return data.split(',', 1)[1]
    # CDP captures rendered pixels without Playwright's page-wide font wait.
    params = {'format': 'jpeg', 'quality': 75, 'captureBeyondViewport': False}
    if box:
        if not all(math.isfinite(box[key]) and box[key] > 0 for key in ('width', 'height')):
            raise ValueError('截图阶段失败：播放器区域无效')
        # The learning model receives 480px-wide tiles. Capture at 640px
        # instead of repeatedly encoding a full 1440px player on a small VPS.
        params['clip'] = {**box, 'scale': min(1, 640 / box['width'])}
    for attempt in range(2):
        try:
            result = await asyncio.wait_for(session.send('Page.captureScreenshot', params), 8)
            page._learning_capture_method = 'page-screenshot'
            return result['data']
        except Exception as error:
            if attempt or page.is_closed():
                raise ValueError('截图阶段失败（已重试一次）：' + (str(error) or type(error).__name__)[:180]) from error
            await setup_command(page.bring_to_front(), '激活播放页面')


async def watch_page(context, url, seconds, disconnected):
    # Monitor the whole request, including slot wait and ASR. A backend restart
    # must cancel its old page/process before a recovered task occupies the slot.
    async def monitor():
        while True:
            if await disconnected():
                return
            await asyncio.sleep(0.5)
    operation = asyncio.create_task(_watch_page(context, url, seconds, disconnected))
    monitor_task = asyncio.create_task(monitor())
    try:
        done, _ = await asyncio.wait([operation, monitor_task], return_when=asyncio.FIRST_COMPLETED)
        if operation in done:
            return await operation
        raise ValueError('学习请求已断开，已释放观看任务')
    finally:
        for task in (operation, monitor_task):
            if not task.done():
                task.cancel()
        await asyncio.gather(operation, monitor_task, return_exceptions=True)


async def _watch_page(context, url, seconds, disconnected):
    """One page per request; restart at zero, then play continuously at normal speed."""
    watch_url(url)
    try:
        async with asyncio.timeout(QUEUE_SECONDS):
            await WATCH_SLOTS.acquire()
    except TimeoutError as error:
        raise WatchBusyError('观看服务忙：等待空位45秒超时，尚未开始观看') from error
    page = None
    succeeded = False
    deadline = time.monotonic() + seconds + 180
    stage = '等待浏览器空位'
    admitted = False
    starting = True
    warmed = False
    limit = asyncio.timeout(seconds + 180)
    try:
        async with limit:
            async with browser_pool.load('learning-watch', LEARN):
                admitted = True
                stage = '准备页面'
                page = await setup_command(context.new_page(), '新建页面')
                page._learning_capture_method = 'page-screenshot'
                await setup_command(page.set_viewport_size({'width': 960, 'height': 720}), '设置页面尺寸')
                async def resources(route):
                    # Video pixels arrive as media, not page images. Decorative
                    # avatars, recommendations and webfonts waste renderer CPU.
                    if route.request.resource_type in {'image', 'font'}:
                        await route.abort()
                    else:
                        await route.continue_()
                await setup_command(page.route('**/*', resources), '设置页面资源')
                stage = '打开网页'
                await page.goto(url, wait_until='domcontentloaded', timeout=30000)
                watch_url(page.url)
                stage = '等待播放器加载'
                await page.locator(VIDEO).first.wait_for(state='attached', timeout=25000)
            await setup_command(page.bring_to_front(), '激活播放页面')
            # The website owns playback and streaming. Muting permits autoplay;
            # rendered pixels and optional tab audio are used for learning.
            # Hidden/animating controls failed actionability checks despite a
            # ready player. Use its normal play() API; verify actual progress.
            # Reset saved account progress before the first play as well: a
            # nearly-finished history entry can auto-advance during setup.
            stage = '启动播放'
            await asyncio.wait_for(page.evaluate("async () => { const v = document.querySelector('video, bwp-video'); v.pause(); v.currentTime = 0; v.muted = true; v.playbackRate = 1; await v.play(); }"), 15)
            stage = '等待播放就绪'
            await page.wait_for_function("""() => {
              const v = document.querySelector('video, bwp-video');
              const r = v?.getBoundingClientRect();
              return v && !v.paused && v.readyState >= 2 && r.width > 0 && r.height > 0;
            }""", timeout=15000, polling=250)
            # Use the player's own controls: GUI/menu clicks proved unreliable
            # on the Windows desktop. Both arguments are required: video=32
            # (480p), audio=0 (normal). Omitting audio makes the player time out.
            try:
                preferences = await asyncio.wait_for(page.evaluate("""async () => {
                  const p = window.player, result = {};
                  if (typeof p?.danmaku?.close === 'function') {
                    p.danmaku.close();
                    result.danmakuDisabled = !p.danmaku.isOpen();
                  }
                  if (typeof p?.requestQuality === 'function'
                      && p.getSupportedQualityList?.()?.includes(32)
                      && p.getQuality?.()?.nowQ !== 32) {
                    try { await p.requestQuality(32, 0); }
                    catch (e) { result.qualityError = e.name; }
                  }
                  const quality = p?.getQuality?.()?.nowQ;
                  result.quality = Number.isFinite(quality) ? quality : null;
                  return result;
                }"""), 25)
                print(f'Bilibili player preferences {preferences}', flush=True)
            except Exception as error:
                # These CPU optimizations must not turn a playable source into
                # a failed lesson when the website changes its controls.
                print(f'Bilibili player preferences unavailable: {type(error).__name__}', flush=True)
            stage = '等待视频时长'
            await page.wait_for_function("""() => {
              const v = document.querySelector('video, bwp-video');
              return v?.readyState >= 2 && Number.isFinite(v.duration);
            }""", timeout=15000, polling=250)
            metadata = await setup_command(page.evaluate("""() => {
              const d = window.__INITIAL_STATE__?.videoData || {};
              return {bvid: d.bvid || location.pathname.match(/BV[0-9A-Za-z]{10}/)?.[0],
                aid: d.aid || 0, cid: d.cid || 0, title: document.querySelector('h1')?.innerText || document.title,
                description: document.querySelector('.basic-desc-info')?.innerText || d.desc || ''};
            }"""), '读取视频信息')
            source_url = page.url
            state = await setup_command(page.evaluate(STATE), '读取播放状态')
            asr_worker.warmup()
            warmed = True
            session = await setup_command(context.new_cdp_session(page), '建立截图会话')
            stage = '截图预热'
            await screenshot_frame(page, session)
            stage = '重置播放位置'
            # Ignore account watch history: only reset once at the beginning.
            await page.evaluate("() => { const v = document.querySelector('video, bwp-video'); v.pause(); v.currentTime = 0; }")
            await page.wait_for_function("() => { const v = document.querySelector('video, bwp-video'); return v.currentTime < 0.5 && !v.seeking; }", timeout=10000)
            await page.evaluate(INSTALL_COMPLETION)
            try:
                audio_start = await asyncio.wait_for(page.evaluate(START_AUDIO), 5)
            except Exception:
                audio_start = {'ok': False}
            await page.evaluate("() => { document.querySelector('video, bwp-video').play().catch(() => {}); }")
            start = 0.0
            frames = []
            stage = '连续播放与截图'
            starting = False
            highest = 0.0
            last_time = start - 1
            last_progress = time.monotonic()
            initial = start
            duration = float(state['duration'] or seconds)
            if not math.isfinite(duration) or duration <= 0:
                raise ValueError('播放阶段失败：视频时长无效')
            target = min(duration, start + seconds)
            last_log = -30
            resumed_at = None
            while True:
                state = await page.evaluate(STATE)
                if not state:
                    raise ValueError('播放阶段失败：原视频元素已消失')
                current = float(state['time'])
                if not math.isfinite(current):
                    raise ValueError('播放阶段失败：时间轴无效')
                if state.get('bvid') and state['bvid'] != metadata['bvid'] and not state.get('completion'):
                    raise ValueError('播放阶段失败：原视频未结束就自动切换到其他视频')
                finished = completed_time(state, target, highest)
                if finished is not None:
                    current = finished
                    break
                if state.get('bvid') and state['bvid'] != metadata['bvid']:
                    raise ValueError('播放阶段失败：原视频未结束就自动切换到其他视频')
                if current < highest - 2:
                    raise ValueError(f'播放时间轴回退：{highest:.2f} -> {current:.2f} 秒，未收到原视频结束事件；未完成观看')
                if current > highest + 0.05:
                    highest = current
                    last_progress = time.monotonic()
                if current - last_log >= 30:
                    print(f'Bilibili watch {metadata.get("bvid")} time={current:.2f} duration={state["duration"]} frames={len(frames)} paused={state["paused"]}', flush=True)
                    last_log = current
                if current >= last_time + 0.95 and current < target:
                    box = await page.evaluate("""() => {
                      const v = document.querySelector('.bpx-player-video-area') || document.querySelector('video, bwp-video');
                      const r = v.getBoundingClientRect();
                      return {x: Math.max(0,r.x), y: Math.max(0,r.y), width: Math.min(r.width,innerWidth-Math.max(0,r.x)), height: Math.min(r.height,innerHeight-Math.max(0,r.y))};
                    }""")
                    frame = await screenshot_frame(page, session, box)
                    captions = await page.locator('.bpx-player-subtitle-panel-text').all_inner_texts()
                    frames.append({'time': round(current, 2), 'image': frame,
                                   'caption': ' '.join(captions)[:500],
                                   'captureMethod': page._learning_capture_method})
                    last_time = current
                    last_progress = time.monotonic()
                if time.monotonic() - last_progress > 5 and state['paused'] and resumed_at != last_time:
                    # A site overlay may pause playback; resume once per stall.
                    await page.evaluate("() => { document.querySelector('video, bwp-video').play().catch(() => {}); }")
                    resumed_at = last_time
                if time.monotonic() - last_progress > 30:
                    raise ValueError(f'网页播放器停滞30秒：time={current:.2f}/{state["duration"]} paused={state["paused"]} ended={state["ended"]} ready={state["ready"]} frames={len(frames)}；未完成观看')
                await asyncio.sleep(0.2)
            if len(frames) < 2 or current - initial < min(1, seconds):
                raise ValueError('网页没有实际连续播放，不能记为已观看')
            await page.evaluate("() => document.querySelector('video, bwp-video').pause()")
            stage = '音频转写'
            # ASR is optional evidence. Give it the remaining bounded budget,
            # reserving recording/cleanup time so a slow transcript cannot
            # discard a genuinely completed viewing session.
            audio_timeout = max(0, min(120, deadline - time.monotonic() - 20))
            if audio_timeout >= 1:
                audio = await transcribe_recording(page, audio_start, timeout=audio_timeout, close_page=True)
            else:
                await asr_worker.close()
                audio = {'status': 'unavailable', 'transcript': [], 'error': '本次未学习音频：观看后剩余转写预算不足'}
            succeeded = True
            return {**metadata, 'sourceUrl': source_url, 'duration': duration,
                    'seconds': round(current - initial, 2), 'startTime': initial,
                    'endTime': current, 'frames': frames, 'mode': 'browser-screenshots',
                    'captureMethods': sorted({frame['captureMethod'] for frame in frames}),
                    'audioObserved': False, 'audio': audio}
    except WatchSetupError as error:
        if starting:
            raise
        # An activation timeout while capturing a later frame does not
        # justify replaying an entire video or resetting the browser.
        raise ValueError(f'{stage}失败：{error}') from error
    except Exception as error:
        # Playwright errors and individual asyncio.wait_for timeouts are
        # distinct from expiration of the whole playback deadline.
        if limit.expired() and isinstance(error, TimeoutError):
            raise ValueError(f'网页观看总时限超出：阶段={stage}，上限={seconds + 180}秒') from error
        if not admitted and isinstance(error, TimeoutError):
            raise WatchBusyError('浏览器渲染资源忙，尚未开始观看') from error
        if admitted and starting:
            reason = '超时' if isinstance(error, TimeoutError) else str(error)[:180] or type(error).__name__
            raise WatchStartupError(f'网页观看启动失败：{stage}，{reason}') from error
        raise
    finally:
        if warmed and not succeeded:
            await asr_worker.close()
        if page is not None:
            with suppress(Exception):
                await asyncio.wait_for(page.close(), 3)
        WATCH_SLOTS.release()
