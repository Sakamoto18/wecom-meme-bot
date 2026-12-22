import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// Exercise the actual predicates passed to Playwright, without a live site.
const source = readFileSync(new URL('../services/douyin-provider/bilibili_watch.py', import.meta.url), 'utf8');
function player() {
  const page = { now: 0, video: null };
  const context = {
    performance: { now: () => page.now },
    document: { querySelector: () => page.video },
    window: {},
  };
  function predicate(name) {
    const script = source.split(name + ' = """')[1].split('"""')[0];
    return runInNewContext('(' + script + ')', context);
  }
  page.replace = () => page.video = {
    paused: true, currentTime: 0, readyState: 2, plays: 0,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
    play() { this.plays++; return new Promise(() => {}); },
    pause() { this.paused = true; },
  };
  page.start = predicate('START_PLAYBACK');
  page.reset = predicate('RESET_PLAYBACK');
  return page;
}

test('a pending play promise or replaced player cannot substitute for clock progress', () => {
  const page = player();
  assert.equal(page.start(), false);
  const old = page.replace();
  old.currentTime = 65;
  assert.equal(page.start(), false);
  assert.equal(old.currentTime, 0);
  for (let i = 0; i < 5; i++) {
    page.now += 3000;
    assert.equal(page.start(), false);
  }
  assert.equal(old.plays, 3);
  old.paused = false;
  assert.equal(page.start(), false);
  const current = page.replace();
  current.currentTime = 0.2;
  current.paused = false;
  assert.equal(page.start(), false);
  current.currentTime = 0.4;
  assert.equal(page.start(), true);
});

test('opening frame waits for a finished seek and recovers from autoplay and replacement', () => {
  const page = player();
  const old = page.replace();
  Object.assign(old, { currentTime: 4, paused: false, seeking: true });
  assert.equal(page.reset(), false);
  assert.equal(old.currentTime, 4);
  old.seeking = false;
  assert.equal(page.reset(), false);
  assert.equal(old.currentTime, 0);
  const current = page.replace();
  Object.assign(current, { currentTime: 8, paused: false });
  assert.equal(page.reset(), false);
  assert.equal(current.paused, true);
  assert.equal(current.currentTime, 0);
  Object.assign(current, { currentTime: 5, paused: false });
  assert.equal(page.reset(), false);
  assert.equal(current.currentTime, 5);
  page.now = 2000;
  assert.equal(page.reset(), false);
  assert.equal(current.currentTime, 0);
  current.readyState = 1;
  assert.equal(page.reset(), false);
  current.readyState = 2;
  assert.equal(page.reset(), true);
});
