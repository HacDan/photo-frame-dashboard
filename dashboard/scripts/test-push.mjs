#!/usr/bin/env node
// End-to-end tests for the live data path with a mock Home Assistant server.
// The mock answers REST and the WebSocket API, so the real dashboard server and
// the real frame script run together without a network or Home Assistant.
//   npm test
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = join(SCRIPTS_DIR, '..');
const SERVER_DIR = join(DASHBOARD_DIR, 'server');
const LIVE_JS = join(DASHBOARD_DIR, 'js', 'live.js');
const TOKEN = 'test-token';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const FAMILY = {
  people: [
    { entity_id: 'person.david', id: 'david', name: 'David', color: '#2D5BFF', rgb: '45 91 255', ink: '#FFFFFF' },
  ],
  calendars: [
    { entity_id: 'calendar.family', name: 'Family', color: '#22c55e', people: ['family'] },
    { entity_id: 'calendar.meal_planner', name: 'Meals', color: '#ef4444', people: ['family'] },
  ],
  weather_entity: 'weather.home',
  meal_calendar: 'calendar.meal_planner',
  shopping_areas: ['Produce'],
};

const STATES = [
  { entity_id: 'person.david', state: 'home', attributes: { friendly_name: 'David' } },
  {
    entity_id: 'weather.home',
    state: 'sunny',
    attributes: { friendly_name: 'Home', temperature: 20, temperature_unit: '°C', humidity: 50 },
  },
];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error('Timed out after ' + timeoutMs + ' ms waiting for ' + label +
        (lastError ? ': ' + lastError.message : ''));
    }
    await delay(20);
  }
}

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error('GET ' + url + ' answered ' + res.status);
  return res.json();
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function calendarEvent(daysAhead, summary, uid) {
  const start = new Date(Date.now() + daysAhead * 86400000);
  const end = new Date(start.getTime() + 3600000);
  return {
    start: start.toISOString(),
    end: end.toISOString(),
    summary,
    uid,
    location: '',
    description: '',
  };
}

function sendFrame(conn, opcode, payload) {
  if (!conn.open) return;
  const body = Buffer.from(payload);
  let header;
  if (body.length < 126) {
    header = Buffer.from([0x80 | opcode, body.length]);
  } else if (body.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  try {
    conn.socket.write(Buffer.concat([header, body]));
  } catch (error) {
    conn.open = false;
  }
}

function sendJson(conn, message) {
  sendFrame(conn, 0x1, Buffer.from(JSON.stringify(message), 'utf8'));
}

function readFrames(conn, mock) {
  for (;;) {
    const buf = conn.buffer;
    if (buf.length < 2) return;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < 4) return;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return;
      length = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return;
      mask = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + length) return;
    const payload = Buffer.from(buf.subarray(offset, offset + length));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    conn.buffer = buf.subarray(offset + length);
    if (opcode === 0x8) {
      sendFrame(conn, 0x8, Buffer.alloc(0));
      conn.socket.end();
      return;
    }
    if (opcode === 0x9) {
      sendFrame(conn, 0xA, payload);
      continue;
    }
    if (opcode !== 0x1) continue;
    let message;
    try {
      message = JSON.parse(payload.toString('utf8'));
    } catch (error) {
      continue;
    }
    handleWsMessage(conn, mock, message);
  }
}

function handleWsMessage(conn, mock, message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'auth') {
    if (message.access_token !== TOKEN) {
      sendJson(conn, { type: 'auth_invalid', message: 'Bad token' });
      return;
    }
    sendJson(conn, { type: 'auth_ok', ha_version: '2026.1' });
    return;
  }
  if (message.type === 'subscribe_events') {
    if (message.event_type === 'state_changed') mock.stateSubs.set(message.id, conn);
    sendJson(conn, { id: message.id, type: 'result', success: true });
    return;
  }
  if (message.type === 'calendar/event/subscribe') {
    mock.calendarSubs.set(message.id, { entity: message.entity_id, conn });
    sendJson(conn, { id: message.id, type: 'result', success: true });
    sendJson(conn, {
      id: message.id,
      type: 'event',
      event: { events: mock.calendarEvents.get(message.entity_id) || [] },
    });
    return;
  }
  if (message.type === 'unsubscribe_events') {
    mock.calendarSubs.delete(message.subscription);
    mock.stateSubs.delete(message.subscription);
    sendJson(conn, { id: message.id, type: 'result', success: true });
  }
}

// The mock WebSocket API accepts the dashboard's login, event subscriptions and
// calendar subscriptions, and sends calendar events the way Home Assistant does.
function attachWebSocket(server, mock) {
  server.on('upgrade', (req, socket, head) => {
    if (mock.refuseWs || req.url !== '/api/websocket') {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + createHash('sha1').update(key + WS_GUID).digest('base64') + '\r\n\r\n'
    );
    socket.setNoDelay(true);
    const conn = { socket, buffer: Buffer.alloc(0), open: true };
    mock.wsConns.add(conn);
    socket.on('data', (chunk) => {
      conn.buffer = Buffer.concat([conn.buffer, chunk]);
      readFrames(conn, mock);
    });
    const gone = () => {
      conn.open = false;
      mock.wsConns.delete(conn);
      for (const [id, sub] of mock.stateSubs) if (sub === conn) mock.stateSubs.delete(id);
    };
    socket.on('close', gone);
    socket.on('error', gone);
    sendJson(conn, { type: 'auth_required', ha_version: '2026.1' });
    if (head && head.length) {
      conn.buffer = Buffer.concat([conn.buffer, head]);
      readFrames(conn, mock);
    }
  });
}

function parseSse(block) {
  let name = 'message';
  const data = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const at = line.indexOf(':');
    const field = at < 0 ? line : line.slice(0, at);
    let value = at < 0 ? '' : line.slice(at + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') name = value;
    else if (field === 'data') data.push(value);
  }
  if (!data.length) return null;
  try {
    return { event: name, data: JSON.parse(data.join('\n')) };
  } catch (error) {
    return null;
  }
}

async function openSse(baseUrl) {
  const controller = new AbortController();
  const res = await fetch(baseUrl + '/api/events', {
    headers: { Accept: 'text/event-stream' },
    signal: controller.signal,
  });
  if (!res.ok) throw new Error('GET /api/events answered ' + res.status);
  const events = [];
  const waiters = new Set();
  let pumpError = null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const event = parseSse(block);
          if (!event) continue;
          events.push(event);
          for (const waiter of Array.from(waiters)) {
            if (!waiter.predicate(event)) continue;
            clearTimeout(waiter.timer);
            waiters.delete(waiter);
            waiter.resolve(event);
          }
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) pumpError = error;
    }
  })();
  return {
    events,
    waitFor(predicate, timeoutMs = 5000, label = 'SSE event') {
      const seen = events.find(predicate);
      if (seen) return Promise.resolve(seen);
      if (pumpError) return Promise.reject(pumpError);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(new Error('Timed out after ' + timeoutMs + ' ms waiting for ' + label +
            '. Seen: ' + events.map((event) => event.event).join(', ')));
        }, timeoutMs);
        waiters.add(waiter);
      });
    },
    close() {
      controller.abort();
    },
  };
}

// Run the dashboard server from a temp copy so the test never reads or writes
// dashboard/.data, .env or state files in the real project.
async function startHarness({ fallbackMs = null, clock = false } = {}) {
  const initialFamilyEvent = calendarEvent(1, 'Mock Initial', 'initial-1');
  const calendarEvents = new Map([
    ['calendar.family', [initialFamilyEvent]],
    ['calendar.meal_planner', []],
  ]);
  const states = STATES.map((entry) => ({ ...entry, attributes: { ...(entry.attributes || {}) } }));
  const mock = {
    calendarRequests: [],
    calendarEvents,
    wsConns: new Set(),
    calendarSubs: new Map(),
    stateSubs: new Map(),
    refuseWs: false,
    emitState(entityId, state, attributes) {
      const index = states.findIndex((entry) => entry.entity_id === entityId);
      const previous = index >= 0 ? states[index] : null;
      const next = { entity_id: entityId, state, attributes: attributes || (previous ? previous.attributes : {}) };
      if (index >= 0) states[index] = next;
      else states.push(next);
      for (const [id, conn] of mock.stateSubs) {
        if (!conn.open) continue;
        sendJson(conn, {
          id,
          type: 'event',
          event: { event_type: 'state_changed', data: { entity_id: entityId, old_state: previous, new_state: next } },
        });
      }
    },
    updateCalendar(entity, events) {
      calendarEvents.set(entity, events);
      for (const [id, sub] of mock.calendarSubs) {
        if (sub.entity === entity) {
          sendJson(sub.conn, { id, type: 'event', event: { events } });
        }
      }
    },
    closeWebSockets() {
      mock.refuseWs = true;
      for (const conn of Array.from(mock.wsConns)) {
        sendFrame(conn, 0x8, Buffer.alloc(0));
        try {
          conn.socket.end();
        } catch (error) {}
        conn.open = false;
      }
      mock.wsConns.clear();
      mock.stateSubs.clear();
    },
    calendarSubsReady(count) {
      const entities = new Set();
      for (const sub of mock.calendarSubs.values()) if (sub.conn.open) entities.add(sub.entity);
      return entities.size >= count;
    },
  };

  const httpServer = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const method = req.method || 'GET';
    const send = (status, body) => {
      const text = JSON.stringify(body);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
      });
      res.end(text);
    };
    const readBody = async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return Buffer.concat(chunks).toString('utf8');
    };
    if (method === 'GET' && url.pathname === '/api/states') return send(200, states);
    if (method === 'GET' && url.pathname === '/api/config') {
      return send(200, { time_zone: 'America/New_York', version: '2026.1' });
    }
    if (method === 'GET' && url.pathname === '/api/services') return send(200, []);
    if (method === 'POST' && url.pathname === '/api/template') return send(200, []);
    if (method === 'POST' && url.pathname === '/api/services/weather/get_forecasts') {
      return send(200, { service_response: { 'weather.home': { forecast: [] } } });
    }
    if (method === 'POST' && url.pathname === '/api/services/todo/get_items') {
      const raw = await readBody();
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch (error) {}
      const entity = String((body && body.entity_id) || '');
      return send(200, { service_response: { [entity]: { items: [] } } });
    }
    if (method === 'POST' && url.pathname.startsWith('/api/services/todo/')) return send(200, {});
    if (method === 'GET' && url.pathname.startsWith('/api/calendars/')) {
      const entity = decodeURIComponent(url.pathname.slice('/api/calendars/'.length));
      mock.calendarRequests.push({ entity, at: Date.now() });
      return send(200, calendarEvents.get(entity) || []);
    }
    send(404, { error: 'Mock Home Assistant has no route for ' + method + ' ' + url.pathname });
  });
  attachWebSocket(httpServer, mock);
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  const mockPort = httpServer.address().port;
  const closeHttp = () => new Promise((resolve) => {
    httpServer.close(resolve);
    if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
  });

  let tmp = null;
  let child = null;
  let exited = null;
  let url = '';
  let clockFile = null;
  const logs = [];
  try {
    tmp = await mkdtemp(join(tmpdir(), 'homehq-push-test-'));
    await mkdir(join(tmp, 'server'), { recursive: true });
    await mkdir(join(tmp, '.data'), { recursive: true });
    for (const name of await readdir(SERVER_DIR)) {
      if (name.endsWith('.mjs')) await cp(join(SERVER_DIR, name), join(tmp, 'server', name));
    }
    await writeFile(join(tmp, '.data', 'family.json'), JSON.stringify(FAMILY, null, 2));
    if (clock) {
      clockFile = join(tmp, 'clock-offset.txt');
      await writeFile(clockFile, '0');
    }
    // Keep the child offline: only the mock Home Assistant may answer.
    const preload = join(tmp, 'block-external-fetch.mjs');
    const preloadLines = [
      'const allow = process.env.HA_URL;',
      'const realFetch = globalThis.fetch;',
      'globalThis.fetch = function blockedFetch(input, init) {',
      '  const target = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : String(input));',
      '  if (!allow || !target.startsWith(allow + "/")) {',
      '    return Promise.reject(new Error("Blocked non-Home-Assistant fetch in test: " + target));',
      '  }',
      '  return realFetch.call(this, input, init);',
      '};',
    ];
    if (clock) {
      preloadLines.unshift('import { readFileSync } from "node:fs";', '');
      preloadLines.push(
        'const clockFile = process.env.HOMEHQ_TEST_CLOCK_FILE;',
        'if (clockFile) {',
        '  const baseNow = Date.now();',
        '  const realNow = Date.now.bind(Date);',
        '  let offset = 0;',
        '  let checkedAt = 0;',
        '  Date.now = () => {',
        '    const now = realNow();',
        '    if (now - checkedAt >= 5) {',
        '      checkedAt = now;',
        '      try {',
        '        const text = readFileSync(clockFile, "utf8").trim();',
        '        if (text) offset = Number(text) || 0;',
        '      } catch {}',
        '    }',
        '    return baseNow + offset;',
        '  };',
        '}',
        '',
      );
    }
    await writeFile(preload, preloadLines.join('\n'));

    const port = await freePort();
    const env = {
      ...process.env,
      HA_URL: 'http://127.0.0.1:' + mockPort,
      HA_TOKEN: TOKEN,
      HA_TOKEN_FILE: '',
      HOMEHQ_KEY: '',
      HOMEHQ_KEY_FILE: '',
      HOMEHQ_HOST: '127.0.0.1',
      HOMEHQ_PORT: String(port),
      HOMEHQ_STATE_DIR: join(tmp, 'state'),
      HOMEHQ_PUSH: '1',
      HOMEHQ_CALENDAR_TTL_MS: '100',
      IMMICH_URL: '',
      IMMICH_API_KEY: '',
      PIHOLE_URLS: '',
      PIHOLE_URL: '',
      PIHOLE_PASSWORD: '',
    };
    delete env.HOMEHQ_CALENDAR_FALLBACK_MS;
    delete env.HOMEHQ_TEST_CLOCK_FILE;
    if (fallbackMs != null) env.HOMEHQ_CALENDAR_FALLBACK_MS = String(fallbackMs);
    if (clockFile) env.HOMEHQ_TEST_CLOCK_FILE = clockFile;
    child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, join(tmp, 'server', 'index.mjs')], {
      cwd: tmp,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => logs.push(String(chunk)));
    child.stderr.on('data', (chunk) => logs.push(String(chunk)));
    child.on('exit', (code, signal) => {
      exited = { code, signal };
    });
    url = 'http://127.0.0.1:' + port;

    await waitUntil(async () => {
      if (exited) {
        throw new Error('Dashboard server exited early: ' + logs.join('').slice(-2000));
      }
      const res = await fetch(url + '/api/health', { cache: 'no-store' });
      return res.ok;
    }, 8000, 'dashboard server start');
  } catch (error) {
    mock.closeWebSockets();
    if (child && !exited) child.kill('SIGKILL');
    await closeHttp();
    if (tmp) await rm(tmp, { recursive: true, force: true });
    throw error;
  }

  let stopping = null;
  function stop() {
    if (stopping) return stopping;
    stopping = (async () => {
      mock.closeWebSockets();
      if (child && !exited) {
        child.kill('SIGTERM');
        await waitUntil(() => exited, 2000, 'dashboard server exit').catch(() => {});
        if (!exited) child.kill('SIGKILL');
      }
      await closeHttp();
      await rm(tmp, { recursive: true, force: true });
    })();
    return stopping;
  }

  return {
    url, mock, stop, initialFamilyEvent,
    async setClockOffset(ms) {
      if (!clockFile) throw new Error('Clock control is not enabled for this harness');
      const next = clockFile + '.next';
      await writeFile(next, String(ms));
      await rename(next, clockFile);
    },
  };
}

// Run dashboard/js/live.js in a small browser-like context. Real network calls go to
// the test server. Long timers (the snapshot poll and request timeout) are recorded
// instead of firing, so the poll delay can be checked without waiting minutes.
async function startFrame(baseUrl) {
  const source = await readFile(LIVE_JS, 'utf8');
  const stripped = source.replace(/^import\s+\{[^}]*\}\s+from\s+'[^']+';\s*$/gm, '');
  assert.ok(stripped !== source && !/^\s*import\s/m.test(stripped),
    'live.js imports must be stripped for this harness');
  const { mergeShopping } = await import(pathToFileURL(join(DASHBOARD_DIR, 'js', 'shopping-shared.js')).href);
  const { applyChores } = await import(pathToFileURL(join(DASHBOARD_DIR, 'js', 'chores-shared.js')).href);

  const data = { ALL: [], people: [], events: [], busyExtras: [] };
  const snapshotRequests = [];
  const timers = new Map();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const windowListeners = new Map();

  function fakeSetTimeout(fn, ms, ...args) {
    const when = Number(ms);
    if (when >= 10000) {
      const handle = { fake: true, ms: when };
      const stack = String(new Error().stack || '');
      timers.set(handle, { ms: when, cleared: false, isPoll: /\bat armPoll\b/.test(stack) });
      return handle;
    }
    return realSetTimeout(fn, when, ...args);
  }
  function fakeClearTimeout(handle) {
    if (handle && handle.fake) {
      const timer = timers.get(handle);
      if (timer) timer.cleared = true;
      return;
    }
    realClearTimeout(handle);
  }
  function makeElement() {
    return {
      className: '', hidden: false, disabled: false, textContent: '', innerHTML: '',
      parentNode: null, style: {}, dataset: {},
      classList: { add() {}, remove() {}, contains() { return false; } },
      appendChild() {}, removeChild() {}, addEventListener() {},
      querySelector() { return makeElement(); },
    };
  }
  const stage = makeElement();
  const documentElement = {
    dataset: {},
    getAttribute(name) { return name === 'data-homehq-service' ? '1' : null; },
  };
  const document = {
    readyState: 'complete', hidden: false, documentElement,
    getElementById(id) { return id === 'stage' ? stage : null; },
    createElement() { return makeElement(); },
    querySelector() { return null; },
    addEventListener() {},
  };
  const app = {
    mode: 'day', current: 'today',
    apiHeaders() { return {}; },
    dataChanged() {}, emit() {}, boot: null,
    fmt: { time(value) { return value instanceof Date ? value.toISOString() : String(value); } },
    now() { return Date.now(); },
    on() {},
    doorbellLive: null, doorbellWindow: 30000,
  };
  const window = {
    DATA: data,
    addEventListener(name, fn) {
      if (!windowListeners.has(name)) windowListeners.set(name, []);
      windowListeners.get(name).push(fn);
    },
  };
  async function frameFetch(input, options) {
    const target = new URL(String(input), baseUrl).href;
    if (target.includes('/api/snapshot')) snapshotRequests.push(Date.now());
    return fetch(target, options);
  }

  const context = vm.createContext({
    window, document, App: app,
    fetch: frameFetch,
    mergeShopping, applyChores,
    AbortController, TextDecoder, console,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
    setInterval() { return { fakeInterval: true }; }, clearInterval() {},
  });
  vm.runInContext(stripped, context, { filename: 'live.js' });

  function pollDurations() {
    return Array.from(timers.values()).filter((timer) => timer.isPoll).map((timer) => timer.ms);
  }
  function activePollDurations() {
    const out = [];
    for (const timer of timers.values()) {
      if (timer.isPoll && !timer.cleared) out.push(timer.ms);
    }
    return out;
  }
  return {
    data,
    snapshotRequests,
    pollDurations,
    activePollDurations,
    waitForPoll(ms, timeoutMs = 5000) {
      return waitUntil(() => activePollDurations().includes(ms), timeoutMs, 'frame poll timer ' + ms + ' ms');
    },
    stop() {
      for (const fn of windowListeners.get('pagehide') || []) {
        try {
          fn();
        } catch (error) {}
      }
    },
  };
}

async function waitForPushReady(h) {
  await waitUntil(() => h.mock.calendarSubsReady(2), 5000, 'calendar WebSocket subscriptions');
  await waitUntil(async () => {
    const health = await getJson(h.url + '/api/health');
    return health.push.connected && health.push.calendarSubscriptions === 2;
  }, 5000, 'push connected with active calendar subscriptions');
  await delay(100);
}

test('calendar REST fallback waits for the configured interval while push keeps calendars live', async (t) => {
  const h = await startHarness({ fallbackMs: 4000 });
  t.after(() => h.stop());

  await waitForPushReady(h);

  const sse = await openSse(h.url);
  t.after(() => sse.close());
  const ready = await sse.waitFor(
    (event) => (event.event === 'ready' || event.event === 'status') &&
      event.data && event.data.pushReady === true,
    5000,
    'pushReady true on the live stream'
  );
  assert.equal(ready.data.push, 'connected');

  // The first TTL tick after a screen connects does the initial REST safety read.
  await waitUntil(() => h.mock.calendarRequests.length >= 2, 3000, 'first calendar REST batch');
  const baseline = h.mock.calendarRequests.length;
  assert.equal(baseline, 2, 'one REST read per calendar');
  assert.deepEqual(
    new Set(h.mock.calendarRequests.map((request) => request.entity)),
    new Set(['calendar.family', 'calendar.meal_planner'])
  );
  const firstBatchAt = Date.now();

  // The snapshot carries the subscription events and adds no calendar REST calls.
  const initial = await getJson(h.url + '/api/snapshot');
  assert.ok(initial.events.some((event) => event.title === 'Mock Initial'), 'snapshot has the subscription event');
  assert.equal(h.mock.calendarRequests.length, baseline,
    'snapshot request added no calendar REST call');

  // A WebSocket calendar event updates the snapshot without a REST calendar read.
  const pushedEvent = calendarEvent(2, 'Mock Push Event', 'push-1');
  h.mock.updateCalendar('calendar.family', [h.initialFamilyEvent, pushedEvent]);
  const pushedAt = Date.now();
  const pushed = await waitUntil(async () => {
    const snapshot = await getJson(h.url + '/api/snapshot');
    return snapshot.events.some((event) => event.title === 'Mock Push Event') ? snapshot : null;
  }, 2000, 'snapshot with the WebSocket calendar event');
  assert.ok(pushed.events.some((event) => event.title === 'Mock Initial'));
  assert.equal(h.mock.calendarRequests.length, baseline,
    'WebSocket calendar update does not read calendar REST');
  assert.ok(Date.now() - pushedAt < 3000, 'WebSocket calendar update arrives before the fallback timer');

  // The 100 ms calendar timer keeps ticking, but REST runs only after the fallback wait.
  await waitUntil(() => h.mock.calendarRequests.length >= baseline + 2, 7000, 'calendar REST fallback');
  const secondBatchStart = h.mock.calendarRequests[baseline].at;
  assert.ok(secondBatchStart - firstBatchAt >= 3000,
    'REST fallback fired after the configured wait, not on the next TTL tick');
  assert.equal(h.mock.calendarRequests.length, baseline + 2, 'one REST read per calendar on the fallback');

  const after = await getJson(h.url + '/api/snapshot');
  assert.deepEqual(after.events.map((event) => event.title).sort(), ['Mock Initial', 'Mock Push Event']);
});

test('calendar REST fallback defaults to one hour when HOMEHQ_CALENDAR_FALLBACK_MS is not set', async (t) => {
  const h = await startHarness({ clock: true });
  t.after(() => h.stop());

  await waitForPushReady(h);

  const sse = await openSse(h.url);
  t.after(() => sse.close());
  const ready = await sse.waitFor(
    (event) => (event.event === 'ready' || event.event === 'status') &&
      event.data && event.data.pushReady === true,
    5000,
    'pushReady true on the live stream'
  );
  assert.equal(ready.data.push, 'connected');

  await waitUntil(() => h.mock.calendarRequests.length >= 2, 3000, 'first calendar REST batch');
  assert.equal(h.mock.calendarRequests.length, 2, 'one REST read per calendar');
  await delay(250);
  assert.equal(h.mock.calendarRequests.length, 2,
    'no calendar REST fallback while the default one-hour wait has not elapsed');

  // Move the fixed server clock to just before the boundary without waiting an hour.
  await h.setClockOffset(60 * 60 * 1000 - 1);
  await delay(400);
  assert.equal(h.mock.calendarRequests.length, 2,
    'calendar REST fallback does not run before one hour');

  await h.setClockOffset(60 * 60 * 1000);
  await waitUntil(() => h.mock.calendarRequests.length >= 4, 2000,
    'default one-hour calendar REST fallback');
  await delay(250);
  assert.equal(h.mock.calendarRequests.length, 4,
    'one REST read per calendar on the default fallback');
  assert.deepEqual(
    new Set(h.mock.calendarRequests.slice(2).map((request) => request.entity)),
    new Set(['calendar.family', 'calendar.meal_planner'])
  );
});

test('frame snapshot poll runs every 300 s while pushReady is true and returns to 60 s on push loss', async (t) => {
  const h = await startHarness({ fallbackMs: 60000 });
  t.after(() => h.stop());

  await waitForPushReady(h);

  const frame = await startFrame(h.url);
  t.after(() => frame.stop());

  await frame.waitForPoll(300000, 5000);
  assert.deepEqual(frame.activePollDurations(), [300000],
    'day mode uses the 5-minute fallback poll while pushReady is true');
  assert.ok(frame.pollDurations().includes(60000),
    'the frame started with the 60-second poll before push was ready');
  assert.ok(frame.data.live && frame.data.live.revision > 0, 'the frame loaded a live snapshot');
  assert.ok(frame.data.people.some((person) => person.name === 'David'),
    'the frame applied the live family from the mock Home Assistant');

  // Closing the mock Home Assistant WebSocket makes pushReady false.
  const fetchesBeforeLoss = frame.snapshotRequests.length;
  h.mock.closeWebSockets();
  await frame.waitForPoll(60000, 5000);
  assert.deepEqual(frame.activePollDurations(), [60000],
    'push loss returns the frame to the 60-second poll');
  await waitUntil(() => frame.snapshotRequests.length > fetchesBeforeLoss, 3000,
    'immediate snapshot refresh after push loss');

  const sse = await openSse(h.url);
  t.after(() => sse.close());
  const ready = await sse.waitFor((event) => event.event === 'ready', 2000, 'ready event after push loss');
  assert.equal(ready.data.pushReady, false);
  assert.notEqual(ready.data.push, 'connected');

  frame.stop();
});

test('frame reuses event objects when a snapshot changes without calendar changes', async (t) => {
  const h = await startHarness({ fallbackMs: 60000 });
  t.after(() => h.stop());
  await waitForPushReady(h);
  const frame = await startFrame(h.url);
  t.after(() => frame.stop());
  await waitUntil(() => frame.data.live && frame.data.people.length > 0, 5000, 'frame live data');
  await waitUntil(async () => (await getJson(h.url + '/api/health')).push.clients >= 1, 5000, 'frame stream');
  const events = frame.data.events;
  assert.ok(events.length > 0, 'frame has the initial event');
  const before = frame.data.live.revision;
  h.mock.emitState('person.david', 'not_home', { friendly_name: 'David' });
  await waitUntil(() => frame.data.live.revision > before && frame.data.people[0].home === false, 5000, 'frame snapshot after state change');
  assert.strictEqual(frame.data.events, events, 'unchanged events are reused');
});

test('identical calendar push update adds no snapshot revision or broadcast', async (t) => {
  const h = await startHarness({});
  t.after(() => h.stop());
  await waitForPushReady(h);
  const sse = await openSse(h.url);
  t.after(() => sse.close());
  await sse.waitFor((event) => event.event === 'ready', 2000, 'stream ready');
  const before = await getJson(h.url + '/api/snapshot');
  const seen = sse.events.filter((event) => event.event === 'snapshot').length;
  h.mock.updateCalendar('calendar.family', [h.initialFamilyEvent]);
  await delay(500);
  const after = await getJson(h.url + '/api/snapshot');
  assert.equal(after.revision, before.revision, 'snapshot revision is unchanged');
  assert.equal(sse.events.filter((event) => event.event === 'snapshot').length, seen, 'no snapshot event is sent');
});
