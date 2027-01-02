#!/usr/bin/env node
// Browser-level Calendar tests in headless Chrome over CDP, with no extra dependencies.
// Serves the source dashboard directly, then injects deterministic demo events in the page.
//   npm test
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const DASHBOARD_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function delay(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function waitFor(check, timeoutMs, label) {
  const until = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= until) {
      throw new Error('Timed out after ' + timeoutMs + ' ms waiting for ' + label +
        (lastError ? ': ' + lastError.message : ''));
    }
    await delay(25);
  }
}

async function freePort() {
  const probe = createServer();
  await new Promise((done, fail) => {
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', done);
  });
  const port = probe.address().port;
  await new Promise((done) => probe.close(done));
  return port;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const found = spawnSync('which', [name], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  return null;
}

function startStaticServer() {
  const server = createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (pathname.startsWith('/api/')) {
        res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end('{"error":"not found"}');
        return;
      }
      const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
      const file = resolve(DASHBOARD_DIR, rel);
      if (file !== DASHBOARD_DIR && !file.startsWith(DASHBOARD_DIR + sep)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const body = await readFile(file);
      res.writeHead(200, {
        'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } catch (error) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      done({ server, url: 'http://127.0.0.1:' + port });
    });
  });
}

function connectCdp(url) {
  return new Promise((done, fail) => {
    const ws = new WebSocket(url);
    let seq = 0;
    const pending = new Map();
    const client = {
      send(method, params) {
        return new Promise((ok, no) => {
          const id = ++seq;
          pending.set(id, { ok, no });
          ws.send(JSON.stringify({ id, method, params: params || {} }));
        });
      },
      close() {
        try { ws.close(); } catch (error) {}
      },
    };
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (!msg.id) return;
      const waiting = pending.get(msg.id);
      if (!waiting) return;
      pending.delete(msg.id);
      if (msg.error) waiting.no(new Error(msg.error.message));
      else waiting.ok(msg.result);
    });
    ws.addEventListener('open', () => done(client));
    ws.addEventListener('error', () => fail(new Error('Chrome DevTools socket failed')));
  });
}

let server;
let baseUrl;
let chrome;
let userDataDir;
let cdp;
let chromeStderr = '';

async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails;
    throw new Error((detail.exception && detail.exception.description) || detail.text || 'Page evaluation failed');
  }
  return result.result.value;
}

async function openCalendar() {
  await cdp.send('Page.navigate', { url: baseUrl + '/?t=' + Date.now() + '#calendar' });
  await waitFor(async () => {
    try {
      return await evaluate("!!(window.App && App.current === 'calendar' && document.querySelector('#view-calendar .cal'))");
    } catch (error) {
      return false;
    }
  }, 8000, 'calendar view to build');
}

before(async () => {
  const started = await startStaticServer();
  server = started.server;
  baseUrl = started.url;
  const chromeBin = findChrome();
  if (!chromeBin) throw new Error('Chrome was not found. Set CHROME_BIN to run the Calendar browser tests.');
  userDataDir = await mkdtemp(join(tmpdir(), 'homehq-calendar-browser-'));
  const port = await freePort();
  chrome = spawn(chromeBin, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + userDataDir,
    '--window-size=1280,800',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  chrome.stderr.on('data', (chunk) => {
    if (chromeStderr.length < 4000) chromeStderr += String(chunk);
  });
  await waitFor(async () => {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/version');
      return res.ok;
    } catch (error) {
      return false;
    }
  }, 10000, 'Chrome DevTools endpoint' + (chromeStderr ? ' (' + chromeStderr.trim() + ')' : ''));
  const res = await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' });
  if (!res.ok) throw new Error('Could not open Chrome page: HTTP ' + res.status);
  const target = await res.json();
  cdp = await connectCdp(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
});

after(async () => {
  if (cdp) cdp.close();
  if (chrome && !chrome.killed) {
    await new Promise((done) => {
      const timer = setTimeout(() => {
        try { chrome.kill('SIGKILL'); } catch (error) {}
        done();
      }, 2000);
      chrome.once('exit', () => { clearTimeout(timer); done(); });
      try { chrome.kill('SIGTERM'); } catch (error) { clearTimeout(timer); done(); }
    });
  }
  if (userDataDir) await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  if (server) await new Promise((done) => server.close(done));
});

test('Day view shows one labelled lane header per person', async () => {
  await openCalendar();
  const info = await evaluate(`(function () {
    var heads = App.$$('.lane-head');
    var grid = document.querySelector('.lanes-head');
    return {
      expected: App.state.people.map(function (p) { return p.name; }),
      names: heads.map(function (h) { var b = h.querySelector('b'); return b ? b.textContent : ''; }),
      avatars: heads.map(function (h) { return !!h.querySelector('.avatar'); }),
      lanes: document.querySelectorAll('.lanes .lane').length,
      columns: grid ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).length - 1 : 0
    };
  })()`);
  assert.ok(info.expected.length > 0, 'demo has people');
  assert.deepEqual(info.names, info.expected, 'lane headers match people order and names');
  assert.ok(info.avatars.every(Boolean), 'each lane header has an avatar');
  assert.equal(info.lanes, info.expected.length, 'one lane per person');
  assert.equal(info.columns, info.expected.length, 'lane header grid has one track per person');
});

test('time grid expands for early and late events', async () => {
  await openCalendar();
  const info = await evaluate(`(function () {
    var s = App.dayStart(App.now());
    function at(h, m) { var d = new Date(+s); d.setHours(h, m || 0, 0, 0); return d; }
    var next = App.addDays(s, 1); next.setHours(0, 30, 0, 0);
    App.state.events = [
      { id: 'early', title: 'Early call', people: ['alex'], start: at(5, 30), end: at(6, 15) },
      { id: 'late', title: 'Late flight', people: ['jordan'], start: at(23, 15), end: next }
    ];
    App.rerender();
    var early = document.querySelector('[data-ev="early"]');
    var late = document.querySelector('[data-ev="late"]');
    return {
      labels: App.$$('.hr span').map(function (x) { return x.textContent; }),
      height: document.querySelector('.grid').style.height,
      early: early ? { top: early.style.top, height: early.style.height, text: early.textContent } : null,
      late: late ? { top: late.style.top, height: late.style.height, text: late.textContent } : null
    };
  })()`);
  assert.equal(info.labels[0], '5 AM', 'grid starts at the early event hour');
  assert.equal(info.labels[info.labels.length - 1], '12 AM', 'grid ends at midnight for the late event');
  assert.equal(info.labels.length, 20, 'hours run from 5 AM through 12 AM');
  assert.equal(info.height, '1368px', 'grid height covers 5 AM to midnight at 72px per hour');
  assert.ok(info.early, 'early event block is rendered');
  assert.equal(info.early.top, '36px', 'early event starts 30 minutes below 5 AM');
  assert.match(info.early.text, /Early call/);
  assert.ok(info.late, 'late event block is rendered');
  assert.equal(info.late.top, '1314px', 'late event starts at 23:15 in the expanded grid');
  assert.match(info.late.text, /Late flight/);
});

test('overflow block shows extra overlaps and opens the more sheet', async () => {
  await openCalendar();
  const info = await evaluate(`(function () {
    var s = App.dayStart(App.now());
    function at(h, m) { var d = new Date(+s); d.setHours(h, m || 0, 0, 0); return d; }
    App.state.events = [
      { id: 'ov1', title: 'Alpha', people: ['jordan'], start: at(9), end: at(10) },
      { id: 'ov2', title: 'Beta', people: ['jordan'], start: at(9), end: at(10) },
      { id: 'ov3', title: 'Gamma', people: ['jordan'], start: at(9), end: at(10) }
    ];
    App.rerender();
    var more = document.querySelector('.ev--more');
    if (!more) return { missing: true };
    var block = {
      count: App.$$('.ev--more').length,
      text: more.textContent.trim(),
      ids: more.dataset.more,
      top: more.style.top,
      height: more.style.height,
      laneEvents: document.querySelectorAll('.lanes .lane .ev[data-ev]').length
    };
    more.click();
    var sheet = document.querySelector('.sheet');
    return {
      block: block,
      title: sheet && sheet.querySelector('.sheet-h') ? sheet.querySelector('.sheet-h').textContent : '',
      rows: App.$$('.more-row', sheet || document).map(function (r) { return r.textContent.trim(); })
    };
  })()`);
  assert.ok(!info.missing, 'overflow block is rendered');
  assert.equal(info.block.count, 1, 'one overflow block per overlap cluster');
  assert.match(info.block.text, /^\+2\s*more$/i, 'overflow block labels the hidden count');
  assert.equal(info.block.ids, 'ov2,ov3', 'overflow block carries the hidden event ids');
  assert.equal(info.block.top, '216px', 'overflow block aligns to 9 AM in the default grid');
  assert.equal(info.block.height, '69px', 'overflow block matches the overlapping event height');
  assert.equal(info.block.laneEvents, 1, 'one overlapping event stays in the lane');
  assert.equal(info.title, '2 more events');
  assert.equal(info.rows.length, 2);
  assert.match(info.rows[0], /Beta/);
  assert.match(info.rows[1], /Gamma/);
});

test('midnight rollover moves the Today view and leaves a browsed day alone', async () => {
  await openCalendar();
  const rolled = await evaluate(`(function () {
    var before = {
      date: +App.dayStart(App.now()),
      title: document.querySelector('.cal-title .serif').textContent
    };
    var expected = +App.addDays(new Date(before.date), 1);
    var realNow = Date.now;
    Date.now = function () { return realNow() + 86400000; };
    App.emit('minute', App.now());
    var after = {
      date: +App.dayStart(App.now()),
      title: document.querySelector('.cal-title .serif').textContent,
      label: document.querySelector('.cal-title .label').textContent
    };
    Date.now = realNow;
    return { before: before, after: after, expected: expected };
  })()`);
  assert.equal(rolled.after.date, rolled.expected, 'calendar advances to the new today');
  assert.notEqual(rolled.after.title, rolled.before.title, 'Day header shows the new date');
  assert.match(rolled.after.label, /Today/, 'day label stays anchored to today');

  await openCalendar();
  const browsed = await evaluate(`(function () {
    document.querySelector('[data-nav="1"]').click();
    document.querySelector('[data-nav="1"]').click();
    var before = document.querySelector('.cal-title').textContent;
    var realNow = Date.now;
    Date.now = function () { return realNow() + 86400000; };
    App.emit('minute', App.now());
    var after = document.querySelector('.cal-title').textContent;
    Date.now = realNow;
    return { before: before, after: after };
  })()`);
  assert.equal(browsed.after, browsed.before, 'a browsed date does not jump to the new today');
});
