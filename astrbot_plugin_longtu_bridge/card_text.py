"""Shared browser typesetting for cards; no application font files.

Pillow still composes photos and charts. A single worker/page measures and
paints whole text runs with system font fallback and standard SVG emoji.
"""
import atexit
import base64
import contextlib
import io
import os
import queue
import shutil
import sys
import threading
import time
import zipfile
from concurrent.futures import Future
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw

ASSETS_VERSION = 'twemoji-15'
# Includes bounded cover downloads and the first system-browser launch.
CARD_RENDER_TIMEOUT_SECONDS = 60
# One budget for driver startup, queueing and browser work; leave room for
# cover/avatar downloads inside the enclosing card-render deadline.
RENDER_REQUEST_TIMEOUT_SECONDS = 45


def emoji_directory():
    return Path(os.environ.get('LONGTU_CARD_EMOJI_DIRECTORY') or
                Path.home() / '.cache' / 'longtu-cards' / ASSETS_VERSION)


# Google's pre-Unicode emoji codes, from google/emoji4unicode's data table.
# This only translates legacy encodings; styled letters are never normalized.
_LEGACY = {0xFE4E5 + i: ''.join(chr(0x1F1E6 + ord(c) - 65) for c in country)
           for i, country in enumerate(('JP', 'US', 'FR', 'DE', 'IT', 'GB', 'ES', 'RU', 'CN', 'KR'))}
_LEGACY.update({0xFE82C: '#\ufe0f\u20e3', **{0xFE82E + i: digit + '\ufe0f\u20e3'
                                          for i, digit in enumerate('1234567890')}})


def renderable_text(value):
    return str(value).translate(_LEGACY)


def browser_executable():
    configured = os.environ.get('LONGTU_CARD_BROWSER_EXECUTABLE')
    if configured:
        return configured
    candidates = [shutil.which(name) for name in ('chromium', 'chromium-browser', 'google-chrome')]
    if sys.platform == 'win32':
        candidates = [str(Path(os.environ.get(root, 'C:/Program Files')) / app)
                      for root in ('PROGRAMFILES(X86)', 'PROGRAMFILES', 'LOCALAPPDATA')
                      for app in ('Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe')]
    elif sys.platform == 'darwin':
        candidates = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
    return next((p for p in candidates if p and Path(p).is_file()), None)


_ENGINE = r'''() => {
  const style = document.createElement('style');
  style.textContent = '*{box-sizing:border-box}body{margin:0;background:transparent} .text{font-family:system-ui,sans-serif;line-height:1.4;white-space:pre;position:absolute} .emoji{height:1em;width:1em;margin:0 .05em 0 .1em;vertical-align:-.1em} #measure{left:-100000px;top:0;width:max-content} #surface{position:relative;overflow:hidden}';
  document.head.append(style);
  document.body.innerHTML = '<div id="surface"></div><span id="measure" class="text"></span>';
  const segmenter = new Intl.Segmenter('und', {granularity:'grapheme'});
  const clusters = text => [...segmenter.segment(text)].map(s => s.segment);
  const icons = new Map();
  function textNode(node, text, font) {
    node.textContent = text;node.style.fontSize = font[0]+'px';node.style.fontWeight = font[1];
    twemoji.parse(node, {callback: id => icons.get(id) || false});
  }
  function measure(text, font) {
    const node = document.getElementById('measure');textNode(node,text,font);
    const rect=node.getBoundingClientRect();return [rect.width,rect.height];
  }
  window.cardText = async ({op, args}) => {
    if(op==='icons') {
      const ids=new Set();const node=document.createElement('span');
      node.textContent=args.join('');twemoji.parse(node,{callback:id=>{if(!icons.has(id))ids.add(id);return false;}});
      return [...ids];
    }
    if(op==='loadIcons'){for(const [id,data] of Object.entries(args)) icons.set(id,data);return null;}
    if(op==='clusters')return clusters(args);
    if(op==='measure')return measure(args.text,args.font);
    if(op==='clip') {
      if(measure(args.text,args.font)[0]<=args.width)return args.text;
      const parts=clusters(args.text);let lo=0,hi=parts.length;
      while(lo<hi){const mid=Math.ceil((lo+hi)/2);if(measure(parts.slice(0,mid).join('')+'…',args.font)[0]<=args.width)lo=mid;else hi=mid-1;}
      return parts.slice(0,lo).join('')+'…';
    }
    if(op==='wrap') {
      const lines=[];
      for(const paragraph of args.text.split('\n')){
        let line='';for(const chunk of clusters(paragraph)){
          if(line&&measure(line+chunk,args.font)[0]>args.width){lines.push(line.trimEnd());line='';}line+=chunk;
        }lines.push(line.trimEnd());
      }return lines;
    }
    if(op==='render') {
      const surface=document.getElementById('surface');surface.replaceChildren();
      surface.style.width=args.width+'px';surface.style.height=args.height+'px';
      const bg=new Image();bg.src=args.background;surface.append(bg);await bg.decode();
      for(const run of args.runs){
        const node=document.createElement('span');node.className='text';textNode(node,run.text,run.font);
        const [h,v]=run.anchor;node.style.left=run.x+'px';node.style.top=run.y+'px';node.style.color=run.color;
        node.style.transform=`translate(${h==='m'?'-50%':h==='r'?'-100%':'0'},${v==='m'?'-50%':v==='b'?'-100%':'0'})`;
        if(run.width!=null){node.style.maxWidth=run.width+'px';node.style.overflow='hidden';}
        surface.append(node);
      }
      await document.fonts.ready;await Promise.all([...surface.querySelectorAll('img')].map(i=>i.decode()));
      return null;
    }
    throw Error('Unknown card text operation');
  };
}'''


class _BrowserWorker:
    def __init__(self):
        from playwright.sync_api import sync_playwright
        self.playwright_factory = sync_playwright
        self.jobs = queue.Queue(maxsize=64)
        self.ready = Future()
        self.thread = threading.Thread(target=self._run, name='card-typesetter', daemon=True)
        self.thread.start()
        # Publish the worker before waiting for startup. A constructor timeout
        # used to orphan its live thread and make the next card start another.

    def _run(self):
        try:
            with self.playwright_factory() as playwright:
                self.ready.set_result(None)
                self._serve(playwright)
        except Exception as error:
            if not self.ready.done():
                self.ready.set_exception(error)
            while not self.jobs.empty():
                job = self.jobs.get_nowait()
                if job and not job[0].done():
                    job[0].set_exception(error)

    def _serve(self, playwright):
        browser = None
        archive = None
        try:
            while True:
                job = self.jobs.get()
                if job is None:
                    return
                future, op, args = job
                if not future.set_running_or_notify_cancel():
                    continue
                try:
                    if not browser or not browser.is_connected():
                        executable = browser_executable()
                        if not executable:
                            raise RuntimeError('卡片排版需要系统 Chromium/Edge/Chrome；请配置 LONGTU_CARD_BROWSER_EXECUTABLE')
                        directory = emoji_directory()
                        if not (directory / 'twemoji.min.js').is_file():
                            raise RuntimeError('请先运行 scripts/prepare-card-renderer.py 安装标准 Emoji 资源')
                        browser = playwright.chromium.launch(executable_path=executable, headless=True)
                        page = browser.new_page(device_scale_factor=1)
                        page.set_default_timeout(15000)
                        page.route('**/*', lambda route: route.abort())
                        page.add_script_tag(content=(directory / 'twemoji.min.js').read_text(encoding='utf-8'))
                        page.evaluate(_ENGINE)
                        archive = zipfile.ZipFile(directory / 'svg.zip')
                    texts = [r['text'] for r in args['runs']] if op == 'render' else [args['text']] if isinstance(args, dict) and 'text' in args else []
                    if texts:
                        ids = page.evaluate('cardText', {'op': 'icons', 'args': texts})
                        images = {i: 'data:image/svg+xml;base64,' + base64.b64encode(archive.read(i + '.svg')).decode()
                                  for i in ids if i + '.svg' in archive.namelist()}
                        if images:
                            page.evaluate('cardText', {'op': 'loadIcons', 'args': images})
                    value = page.evaluate('cardText', {'op': op, 'args': args})
                    if op == 'render':
                        value = page.locator('#surface').screenshot(type='png', timeout=15000)
                        page.evaluate("document.getElementById('surface').replaceChildren()")
                    future.set_result(value)
                except Exception as error:
                    future.set_exception(error)
                    if browser:
                        with contextlib.suppress(Exception):
                            browser.close()
                        browser = None
                    if archive:
                        archive.close()
                        archive = None
        finally:
            if archive:
                archive.close()
            if browser:
                with contextlib.suppress(Exception):
                    browser.close()

    def request(self, op, args):
        future = Future()
        deadline = time.monotonic() + RENDER_REQUEST_TIMEOUT_SECONDS
        stage = 'startup'
        remaining = lambda: max(0, deadline - time.monotonic())
        try:
            self.ready.result(timeout=remaining())
            stage = 'queue'
            self.jobs.put((future, op, args), timeout=min(5, remaining()))
            stage = 'browser'
            return future.result(timeout=remaining())
        except TimeoutError as error:
            future.cancel()
            raise TimeoutError(
                f'卡片排版超时：stage={stage} op={op} '
                f'budget={RENDER_REQUEST_TIMEOUT_SECONDS}s',
            ) from error
        except queue.Full as error:
            raise RuntimeError(f'卡片排版队列已满：op={op}') from error


_worker = None
_lock = threading.Lock()


def _request(op, args):
    global _worker
    with _lock:
        if _worker is None or not _worker.thread.is_alive():
            _worker = _BrowserWorker()
        worker = _worker
    return worker.request(op, args)


def close_renderer():
    global _worker
    with _lock:
        worker, _worker = _worker, None
    if worker:
        worker.jobs.put(None, timeout=5)
        worker.thread.join(timeout=10)
    _measure.cache_clear()
    _layout.cache_clear()


atexit.register(close_renderer)


@dataclass(frozen=True)
class SystemFont:
    size: int
    weight: int = 400

    def getlength(self, text):
        return _measure(renderable_text(text), self.size, self.weight)[0]

    def getbbox(self, text):
        width, height = _measure(renderable_text(text), self.size, self.weight)
        return 0, 0, width, height


@lru_cache(maxsize=4096)
def _measure(text, size, weight):
    return _request('measure', {'text': text, 'font': [size, weight]})


def text_clusters(text):
    return _request('clusters', renderable_text(text))


@lru_cache(maxsize=256)
def _layout(op, text, size, weight, width):
    value = _request(op, {'text': text, 'font': [size, weight], 'width': width})
    return tuple(value) if op == 'wrap' else value


def _layout_text(op, text, font, width):
    text = renderable_text(text)
    # Avoid retaining large descriptions in the process-wide cache.
    layout = _layout if len(text) <= 1024 else _layout.__wrapped__
    return layout(op, text, font.size, font.weight, width)


def fit_text(text, font, width):
    return _layout_text('clip', text, font, width)


def wrap_text(text, font, width):
    return list(_layout_text('wrap', text, font, width))


class TextDraw:
    def __init__(self, image):
        self.image, self.draw = image, ImageDraw.Draw(image)

    def __getattr__(self, name):
        return getattr(self.draw, name)

    def textlength(self, text, font):
        return font.getlength(text)

    def text(self, xy, text, font, fill, anchor='la', max_width=None):
        self.image.info.setdefault('_card_text', []).append(dict(
            x=xy[0], y=xy[1], text=renderable_text(text), font=[font.size, font.weight],
            color=fill, anchor=anchor, width=max_width))


def encode_card(image):
    runs = image.info.get('_card_text')
    if runs and image.width * image.height > 30_000_000:
        raise ValueError('Card exceeds render pixel budget')
    background = io.BytesIO()
    # Chromium encodes the final card. Spend less CPU on its lossless,
    # local-only background without changing the output dimensions.
    image.save(background, format='PNG', **({'compress_level': 1} if runs else {'optimize': True}))
    if not runs:
        return background.getvalue()
    return _request('render', dict(width=image.width, height=image.height, runs=runs,
                                  background='data:image/png;base64,' + base64.b64encode(background.getvalue()).decode()))
