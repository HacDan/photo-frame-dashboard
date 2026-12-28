// Home HQ data service.
// Reads Home Assistant over its REST API and gives the dashboard one small JSON snapshot.
// The browser never sees HA_URL or HA_TOKEN. Run: npm run api
import { createHash, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { markServiceHtml } from './html-marker.mjs';
import { createShopping } from './shopping.mjs';
import { createChores } from './chores.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA_DIR = join(ROOT, '.data');
const DIST_DIR = join(ROOT, 'dist');
const ENV_FILE = join(ROOT, '.env');
const PHOTO_CACHE_DIR = join(tmpdir(), 'homehq-photo-cache');
const PHOTO_BIG = { w: 1280, h: 800 };
const PHOTO_SMALL = { w: 640, h: 400 };
// Keep the converted photo cache bounded. Docker mounts /tmp as tmpfs (RAM), and the
// Proxmox LXC has a small disk. The newest files win; older ones are fetched again on demand.
const PHOTO_CACHE_MAX_BYTES = Math.max(1024 * 1024,
  Math.round((Number(process.env.HOMEHQ_PHOTO_CACHE_MB) || 64) * 1024 * 1024));
const PHOTO_TMP_MAX_AGE_MS = 10 * 60 * 1000;
let photoPruneTimer = null;
let photoPruneRunning = false;
let photoPruneAgain = false;
await mkdir(PHOTO_CACHE_DIR, { recursive: true }).catch((error) => {
  console.warn('[home] Photo cache dir: ' + error.message);
});

async function prunePhotoCache() {
  if (photoPruneRunning) {
    photoPruneAgain = true;
    return;
  }
  photoPruneRunning = true;
  try {
    const entries = await readdir(PHOTO_CACHE_DIR, { withFileTypes: true }).catch(() => []);
    const now = Date.now();
    const files = [];
    let total = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = join(PHOTO_CACHE_DIR, entry.name);
      let info;
      try { info = await stat(full); } catch { continue; }
      if (!info.isFile()) continue;
      if (entry.name.endsWith('.tmp')) {
        // A crash or kill during a write can leave a temp file behind.
        if (now - info.mtimeMs > PHOTO_TMP_MAX_AGE_MS) await rm(full, { force: true }).catch(() => {});
        continue;
      }
      files.push({ full, size: info.size, mtimeMs: info.mtimeMs });
      total += info.size;
    }
    if (total <= PHOTO_CACHE_MAX_BYTES) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
      if (total <= PHOTO_CACHE_MAX_BYTES) break;
      await rm(file.full, { force: true }).catch(() => {});
      total -= file.size;
    }
  } finally {
    photoPruneRunning = false;
    if (photoPruneAgain) {
      photoPruneAgain = false;
      schedulePhotoPrune();
    }
  }
}

function schedulePhotoPrune() {
  if (photoPruneTimer) return;
  photoPruneTimer = setTimeout(() => {
    photoPruneTimer = null;
    prunePhotoCache().catch((error) => console.warn('[home] Photo cache prune: ' + error.message));
  }, 30 * 1000);
  if (photoPruneTimer.unref) photoPruneTimer.unref();
}

prunePhotoCache().catch((error) => console.warn('[home] Photo cache prune: ' + error.message));

// The frame screen is 1280x800. Shrink every live picture that is larger, and keep the
// result in the temp cache so each picture is converted only once. ImageMagick's `convert` reads
// the source on stdin and writes JPEG on stdout; `1280x800>` shrinks but never enlarges.
function photoCacheFile(name, size) {
  return join(PHOTO_CACHE_DIR, name + '-' + size.w + 'x' + size.h + '.jpg');
}

// Serve a converted picture without asking its source again. A slow or offline photo
// source must not delay or hide a picture that is already in the cache.
async function readCachedPhoto(name, size) {
  try {
    const body = await readFile(photoCacheFile(name, size));
    if (body.length) return { type: 'image/jpeg', body };
  } catch {}
  return null;
}

let cacheWriteSeq = 0;

// Read the width and height from a JPEG header. Returns null for any other format.
function jpegSize(body) {
  if (!body || body.length < 4 || body[0] !== 0xff || body[1] !== 0xd8) return null;
  let i = 2;
  while (i + 1 < body.length) {
    if (body[i] !== 0xff) { i++; continue; }
    let marker = body[i + 1];
    while (marker === 0xff && i + 2 < body.length) { i++; marker = body[i + 1]; }
    i += 2;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0xda || i + 1 >= body.length) break;
    const len = body.readUInt16BE(i);
    if (len < 2) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (i + 6 >= body.length) break;
      const height = body.readUInt16BE(i + 3);
      const width = body.readUInt16BE(i + 5);
      return width && height ? { w: width, h: height } : null;
    }
    i += len;
  }
  return null;
}

// A JPEG size hint lets the decoder scale down first, so a large camera or phone
// picture needs less work. Only set it when a half-size decode still covers the target:
// a smaller hint cannot help, and some ImageMagick builds enlarge a small picture to
// meet it. Pass maxH = 0 when the resize only limits the width.
function jpegHint(body, maxW, maxH) {
  const dim = jpegSize(body);
  if (!dim || (maxH ? (dim.w <= maxW * 2 && dim.h <= maxH * 2) : dim.w <= maxW * 2)) return [];
  return ['-define', 'jpeg:size=' + maxW + 'x'];
}

// Write through a temp file, so a crash or two requests for the same picture cannot
// leave a half-written file in the cache.
async function writeCachedPhoto(file, body) {
  const tmp = file + '.' + process.pid + '.' + (++cacheWriteSeq) + '.tmp';
  try {
    await writeFile(tmp, body);
    await rename(tmp, file);
    schedulePhotoPrune();
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    console.warn('[home] Photo cache write: ' + error.message);
  }
}

async function shrinkPhoto(body, name, size) {
  const cached = await readCachedPhoto(name, size);
  if (cached) return cached;
  const file = photoCacheFile(name, size);
  const out = await new Promise((resolve, reject) => {
    const child = spawn('convert', [...jpegHint(body, size.w, size.h), '-', '-resize',
      size.w + 'x' + size.h + '>', '-strip', '-quality', '84', 'jpg:-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    const errors = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(Buffer.concat(chunks)) :
      reject(new Error('convert ' + code + ': ' + Buffer.concat(errors).toString().slice(0, 160))));
    child.stdin.end(body);
  });
  if (!out.length) throw new Error('convert returned no image');
  await mkdir(PHOTO_CACHE_DIR, { recursive: true }).catch((error) => {
    console.warn('[home] Photo cache dir: ' + error.message);
  });
  await writeCachedPhoto(file, out);
  return { type: 'image/jpeg', body: out };
}

// If ImageMagick is missing or fails, keep the dashboard usable with the original image.
async function shrinkOrOriginal(body, type, name, size) {
  try {
    return await shrinkPhoto(body, name, size);
  } catch (error) {
    console.warn('[home] Photo resize: ' + error.message + '; serving the original.');
    return { type, body };
  }
}

// Camera snapshots change every few seconds, so resize them without the photo cache.
async function resizeCamera(body, width) {
  const out = await new Promise((resolve, reject) => {
    const child = spawn('convert', [...jpegHint(body, width, 0), '-', '-resize', width + 'x>', '-strip', '-quality', '82', 'jpg:-'],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    const errors = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(Buffer.concat(chunks)) :
      reject(new Error('convert ' + code + ': ' + Buffer.concat(errors).toString().slice(0, 160))));
    child.stdin.end(body);
  });
  if (!out.length) throw new Error('convert returned no image');
  return { type: 'image/jpeg', body: out };
}

const PALETTE = [
  { color: '#2D5BFF', rgb: '45 91 255', ink: '#FFFFFF' },
  { color: '#E4007C', rgb: '228 0 124', ink: '#FFFFFF' },
  { color: '#00A36C', rgb: '0 163 108', ink: '#FFFFFF' },
  { color: '#FFB000', rgb: '255 176 0', ink: '#111111' },
  { color: '#8957E5', rgb: '137 87 229', ink: '#FFFFFF' },
];

const WEATHER = {
  sunny: 'sun', clear: 'sun', 'clear-night': 'moon',
  partlycloudy: 'partly', windy: 'partly', 'windy-variant': 'partly',
  cloudy: 'cloud', fog: 'cloud', haze: 'cloud', mist: 'cloud',
  rainy: 'rain', pouring: 'rain', lightning: 'rain', 'lightning-rainy': 'rain',
  snowy: 'snow', 'snowy-rainy': 'snow', hail: 'rain',
  exceptional: 'cloud',
};

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

// Text bodies above this size go out gzip-compressed when the browser asks for it.
// Images and fonts are already compressed, so they are always sent as they are.
const COMPRESS_MIN = 1024;
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.webmanifest', '.txt']);
const COMPRESSED_MAX = 32;
const compressedFiles = new Map();

// True when Accept-Encoding names gzip (or x-gzip) and does not set q=0.
function acceptsGzip(req) {
  const header = req && req.headers ? req.headers['accept-encoding'] : '';
  if (!header) return false;
  for (const part of String(header).split(',')) {
    const bits = part.trim().toLowerCase().split(';');
    const name = bits[0].trim();
    if (name !== 'gzip' && name !== 'x-gzip') continue;
    let q = 1;
    for (let i = 1; i < bits.length; i++) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(bits[i]);
      if (match) q = Number(match[1]);
    }
    return Number.isFinite(q) && q > 0;
  }
  return false;
}

// Built files do not change while the server runs; a small bounded cache keeps the
// gzip work off every page load. A new release has a new path and mtime, so it misses.
function gzippedFile(full, info, body) {
  const key = full + '|' + info.size + '|' + info.mtimeMs;
  const cached = compressedFiles.get(key);
  if (cached) return cached;
  const out = gzipSync(body);
  compressedFiles.set(key, out);
  if (compressedFiles.size > COMPRESSED_MAX) {
    compressedFiles.delete(compressedFiles.keys().next().value);
  }
  return out;
}

async function loadEnv() {
  try {
    const text = await readFile(ENV_FILE, 'utf8');
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i < 0) continue;
      const key = line.slice(0, i).trim();
      let value = line.slice(i + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = value;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[home] Could not read dashboard/.env');
  }
}

await loadEnv();

// State that must outlive a release: the deploy replaces the release directory, so the
// history lives in HOMEHQ_STATE_DIR. Read it after the .env file, or a value set there
// would be ignored.
const STATE_DIR = process.env.HOMEHQ_STATE_DIR ? resolve(process.env.HOMEHQ_STATE_DIR) : DATA_DIR;

// Compose mounts the HA token as a secret file. A direct run can still use HA_TOKEN.
async function readSecret(value, file, label) {
  if (value) return String(value).trim();
  if (!file) return '';
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch {
    console.warn('[home] Could not read ' + label + '.');
    return '';
  }
}

const HA_URL = (process.env.HA_URL || 'http://homeassistant.local:8123').replace(/\/+$/, '');
const HA_WS_URL = HA_URL.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:') + '/api/websocket';
const HA_TOKEN = await readSecret(process.env.HA_TOKEN, process.env.HA_TOKEN_FILE, 'the HA token file');
const PORT = Number(process.env.HOMEHQ_PORT) || 8787;
const HOST = process.env.HOMEHQ_HOST || '127.0.0.1';
// In Docker the LAN address of the host is not visible inside the container.
const PUBLIC_HOST = (process.env.HOMEHQ_PUBLIC_HOST || '').trim();
const CACHE_MS = 30_000;
const SLOW_TTL_MS = 5 * 60 * 1000;
// Forecasts refresh every 15 minutes; time zone, areas and music services rarely change.
const FORECAST_TTL_MS = 15 * 60 * 1000;
const SLOW_LONG_TTL_MS = 6 * 60 * 60 * 1000;
const CALENDAR_TTL_MS = Math.max(100, Number(process.env.HOMEHQ_CALENDAR_TTL_MS) || 5 * 60 * 1000);
// Safety resync of the state shadow while push is connected (tests can shorten it).
const STATE_RESYNC_MS = Math.max(100, Number(process.env.HOMEHQ_STATE_RESYNC_MS) || 10 * 60 * 1000);
// Safety fallback for todo list reads while push keeps them live (tests can shorten it).
const LIST_PUSH_FALLBACK_MS = Math.max(500, Number(process.env.HOMEHQ_LIST_FALLBACK_MS) || 5 * 60 * 1000);
// While calendar push subscriptions keep every calendar live, poll REST only hourly.
const CALENDAR_PUSH_FALLBACK_MS = Math.max(1000, Number(process.env.HOMEHQ_CALENDAR_FALLBACK_MS) || 60 * 60 * 1000);
const PUSH_DEBOUNCE_MS = 200;
const STREAM_HEARTBEAT_MS = 20_000;
const DOORBELL_FRESH_MS = 30_000;
const FETCH_MS = 12_000;
const PUSH_ON = !/^(0|false|off|no)$/i.test(String(process.env.HOMEHQ_PUSH ?? '1').trim());
const ACCESS_KEY = await readSecret(process.env.HOMEHQ_KEY, process.env.HOMEHQ_KEY_FILE, 'the access key file');
const LAN = !['127.0.0.1', 'localhost', '::1'].includes(HOST);

// Immich family photos. The frame gets only image URLs from this server; the Immich
// address and API key stay here. Leave IMMICH_URL empty to turn family photos off.
const IMMICH_INPUT = (process.env.IMMICH_URL || '').trim();
const IMMICH_URL = IMMICH_INPUT
  ? (/^https?:\/\//i.test(IMMICH_INPUT) ? IMMICH_INPUT : 'http://' + IMMICH_INPUT).replace(/\/+$/, '')
  : '';
const IMMICH_KEY = await readSecret(process.env.IMMICH_API_KEY, process.env.IMMICH_API_KEY_FILE, 'the Immich API key file');

// Pi-hole v6 ad blocking. One or more hosts, because a second Pi-hole would keep
// blocking after the first is paused. The password stays on this server.
function piholeBase(value) {
  let base = String(value || '').trim();
  if (!base) return '';
  if (!/^https?:\/\//i.test(base)) base = 'http://' + base;
  try {
    const url = new URL(base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.origin;
  } catch {
    return '';
  }
}

const PIHOLE_INPUT = (process.env.PIHOLE_URLS || process.env.PIHOLE_URL || '').trim();
const PIHOLE_HOSTS = [...new Set(PIHOLE_INPUT.split(/[\s,]+/).map(piholeBase).filter(Boolean))].slice(0, 4);
const PIHOLE_PASSWORD = await readSecret(process.env.PIHOLE_PASSWORD, process.env.PIHOLE_PASSWORD_FILE, 'the Pi-hole password');
const pauseSetting = Number(process.env.HOMEHQ_PIHOLE_PAUSE_MIN);
const PIHOLE_PAUSE_MIN = Number.isFinite(pauseSetting) && pauseSetting > 0
  ? Math.min(60, Math.max(1, Math.round(pauseSetting)))
  : 5;
const PIHOLE_ON = PIHOLE_HOSTS.length > 0 && !!PIHOLE_PASSWORD;

// A LAN binding must have a key. This stops an accidental open control page.
if (LAN && !ACCESS_KEY) {
  console.error('[home] Set HOMEHQ_KEY (or HOMEHQ_KEY_FILE) before the data service listens on the LAN.');
  process.exit(1);
}

let family = { people: [], calendars: [] };
try {
  const parsed = JSON.parse(await readFile(join(DATA_DIR, 'family.json'), 'utf8'));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) family = parsed;
  else console.warn('[home] .data/family.json must be an object; using defaults.');
} catch (error) {
  if (error.code !== 'ENOENT') console.warn('[home] Could not read .data/family.json');
}

const cache = { at: 0, data: null, gen: 0 };
let snapshotRevision = 0;

function stampSnapshot(data) {
  data.revision = ++snapshotRevision;
  return data;
}

function snapshotContentKey(data) {
  const copy = { ...data };
  delete copy.updated;
  delete copy.revision;
  return JSON.stringify(copy);
}

function sameSnapshotContent(a, b) {
  return !!a && !!b && snapshotContentKey(a) === snapshotContentKey(b);
}

function invalidateCache() {
  cache.data = null;
  cache.at = 0;
  cache.gen++;
}

// Slow data changes rarely (time zone, services, areas, forecasts, photos). Keep it
// separate from the in-memory Home Assistant states so push updates stay fast. `at` is
// the last 5-minute check; fetchedAt holds each field's own refresh time.
const slowCache = {
  data: null,
  at: 0,
  loading: null,
  fetchedAt: { config: 0, services: 0, forecast: 0, areas: 0 },
};

// Calendar events are updated by WebSocket subscriptions and refreshed by REST every
// five minutes as a backup for integrations that do not announce outside edits.
const calendarCache = {
  byCalendar: new Map(),
  events: [],
  restAt: 0,
  rangeStart: '',
  loading: null,
  liveBySub: new Set(),
  subVersion: new Map(),
};
const calendarSubs = new Map();

// Home Assistant push: one WebSocket in, one-way Server-Sent Events out to the frame.
const push = {
  enabled: PUSH_ON && !!HA_TOKEN,
  state: PUSH_ON && HA_TOKEN ? 'starting' : 'off',
  ws: null,
  reconnectTimer: null,
  reconnectIndex: 0,
  authFailed: false,
  authWarned: false,
  calendarWsUnsupported: false,
  calendarWarned: false,
  timeZone: '',
  shadow: new Map(),
  statesReady: false,
  stateSyncOk: false,
  stateSubOk: false,
  shoppingSubOk: false,
  lastEventAt: 0,
  lastSyncAt: 0,
  lastConnectedAt: 0,
  lastMessageAt: 0,
  lastError: '',
  eventSeq: 0,
  entitySeq: new Map(),
  lastDoorbellPressSec: 0,
  ignoredDoorbell: new Map(),
  sections: new Map(),
  timer: null,
  rebuilding: false,
  dirty: false,
  changed: new Set(),
  clients: new Set(),
};
let wsSeq = 0;
let stateSubId = 0;
let shoppingSubId = 0;
let calendarRefreshTimer = null;
let calendarNeedsRefresh = false;
let shoppingNeedsRefresh = false;
let choresNeedsRefresh = false;
let stateResyncRunning = false;
let lastPushStatus = '';

// The frame page posts its own memory use and photo count here (see js/health.js).
// /api/health returns the last report and the peaks since this service started, so the
// owner can see whether a large photo batch is too much for the frame. It lives in
// memory; a restart clears it.
const frameStatus = { at: 0, data: null, reports: 0, peakHeapMB: 0, peakImageMP: 0, since: Date.now() };

// A field the frame cannot read arrives as null; keep it null instead of showing 0.
function countOf(value, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
}

function decimalOf(value, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 10) / 10 : null;
}

// ---------------------------------------------------------------- daily record
// One short entry a day, so growth over weeks is visible after a restart. The frame's
// own date is used; a clock that is days off is ignored.
const HISTORY_FILE = join(STATE_DIR, 'frame-history.json');
const HISTORY_DAYS = 120;
let frameHistory = [];
let historyTimer = null;
let historyWarned = false;
let historySavedAt = 0;
let historyError = null;

function dayKey(value) {
  const text = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const time = Date.parse(text + 'T12:00:00Z');
  if (!Number.isFinite(time)) return null;
  // Allow a frame that is one day ahead or two days behind the server; reject the rest.
  const days = Math.round((time - Date.now()) / 864e5);
  if (days > 1 || days < -2) return null;
  return text;
}

function serverDay() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function recordDay(data) {
  const date = data.day || serverDay();
  let entry = frameHistory.filter((e) => e.date === date)[0];
  if (!entry) {
    entry = { date, peakHeapMB: null, peakImageMP: null, photos: 0, immich: 0, reports: 0 };
    frameHistory.push(entry);
    frameHistory.sort((a, b) => (a.date < b.date ? -1 : 1));
    if (frameHistory.length > HISTORY_DAYS) frameHistory = frameHistory.slice(-HISTORY_DAYS);
  }
  if (data.heapMB) entry.peakHeapMB = Math.max(entry.peakHeapMB || 0, data.heapMB);
  if (data.imageMP) entry.peakImageMP = Math.max(entry.peakImageMP || 0, data.imageMP);
  if (data.photos) entry.photos = Math.max(entry.photos || 0, data.photos);
  if (data.immich) entry.immich = Math.max(entry.immich || 0, data.immich);
  entry.reports = (entry.reports || 0) + 1;
  queueHistorySave();
}

// Write after a short wait, so a burst of reports makes one write.
function queueHistorySave() {
  clearTimeout(historyTimer);
  historyTimer = setTimeout(writeHistory, 3000);
  if (historyTimer.unref) historyTimer.unref();
}

async function writeHistory() {
  historyTimer = null;
  try {
    await mkdir(STATE_DIR, { recursive: true });
    const tmp = HISTORY_FILE + '.tmp';
    await writeFile(tmp, JSON.stringify(frameHistory) + '\n');
    await rename(tmp, HISTORY_FILE);
    historySavedAt = Date.now();
    historyError = null;
    historyWarned = false;
  } catch (error) {
    historyError = error.message;
    if (historyWarned) return;
    historyWarned = true;
    console.warn('[home] Frame history write failed: ' + error.message);
  }
}

try {
  const list = JSON.parse(await readFile(HISTORY_FILE, 'utf8'));
  if (Array.isArray(list)) {
    frameHistory = list
      .filter((e) => e && /^\d{4}-\d{2}-\d{2}$/.test(String(e.date)))
      .map((e) => ({
        date: String(e.date),
        peakHeapMB: countOf(e.peakHeapMB, 1000000),
        peakImageMP: decimalOf(e.peakImageMP, 100000),
        photos: countOf(e.photos, 100000) || 0,
        immich: countOf(e.immich, 100000) || 0,
        reports: countOf(e.reports, 1000000000) || 0,
      }))
      .slice(-HISTORY_DAYS);
  }
} catch (error) {
  if (error.code !== 'ENOENT') console.warn('[home] Frame history: ' + error.message);
}

// ---------------------------------------------------------------- shared lists
// Shopping and chores each own their state, sync and save logic in a module.
const shopping = await createShopping({
  stateDir: STATE_DIR,
  areas: family.shopping_areas,
  ha,
  badRequest,
  onChange(view) {
    if (cache.data) cache.data.shopping = view;
    sendStreamEvent('shopping', view);
  },
});
const chores = await createChores({
  stateDir: STATE_DIR,
  getEntity: () => validEntity(family.chores_todo, HOME_ENTITY.todo, 'todo.chores'),
  getTimeZone: () => push.timeZone || (slowCache.data && slowCache.data.timeZone) || 'America/New_York',
  getPersonIds: () => buildPeople(statesArray()).map((person) => person.id),
  dayParts,
  ha,
  badRequest,
  onChange(view) {
    if (cache.data) cache.data.chores = view;
    sendStreamEvent('chores', view);
  },
});

function onHaShoppingEvent() {
  push.lastEventAt = Date.now();
  if (!push.clients.size) {
    // Keep the cached view for /api/health, but make the next request rebuild it.
    shoppingNeedsRefresh = true;
    if (cache.data) cache.at = 0;
    return;
  }
  shopping.queueRefresh();
}

function saveFrameStatus(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Missing frame status');
  const photos = countOf(body.photos, 100000);
  if (photos === null) throw badRequest('Missing photo count');
  frameStatus.data = {
    day: dayKey(body.day) || serverDay(),
    photos,
    immich: countOf(body.immich, 100000),
    heapMB: countOf(body.heapMB, 1000000),
    heapLimitMB: countOf(body.heapLimitMB, 1000000),
    deviceMemoryGB: countOf(body.deviceMemoryGB, 1024),
    images: countOf(body.images, 100000),
    imageMP: decimalOf(body.imageMP, 100000),
    pageSec: countOf(body.pageSec, 1000000000),
    view: String(body.view || '').slice(0, 20),
    screen: String(body.screen || '').slice(0, 24),
    dpr: decimalOf(body.dpr, 10),
    webview: String(body.webview || '').slice(0, 40),
  };
  frameStatus.at = Date.now();
  frameStatus.reports++;
  if (frameStatus.data.heapMB) frameStatus.peakHeapMB = Math.max(frameStatus.peakHeapMB, frameStatus.data.heapMB);
  if (frameStatus.data.imageMP) frameStatus.peakImageMP = Math.max(frameStatus.peakImageMP, frameStatus.data.imageMP);
  recordDay(frameStatus.data);
}

function frameHealth() {
  if (!frameStatus.data) return null;
  return Object.assign({
    at: new Date(frameStatus.at).toISOString(),
    ageSec: Math.round((Date.now() - frameStatus.at) / 1000),
    peakHeapMB: frameStatus.peakHeapMB || null,
    peakImageMP: frameStatus.peakImageMP || null,
    reports: frameStatus.reports,
    peaksSince: new Date(frameStatus.since).toISOString(),
  }, frameStatus.data);
}

function healthBody() {
  const mem = process.memoryUsage();
  return {
    ok: true,
    source: cache.data ? cache.data.source : null,
    updated: cache.data ? cache.data.updated : null,
    frame: frameHealth(),
    push: {
      enabled: push.enabled,
      state: push.state,
      connected: push.state === 'connected',
      lastEventAt: push.lastEventAt ? new Date(push.lastEventAt).toISOString() : null,
      lastSyncAt: push.lastSyncAt ? new Date(push.lastSyncAt).toISOString() : null,
      lastConnectedAt: push.lastConnectedAt ? new Date(push.lastConnectedAt).toISOString() : null,
      lastError: push.lastError || null,
      clients: push.clients.size,
      calendarSubscriptions: Array.from(calendarSubs.values()).filter((sub) => sub.active).length,
    },
    // One entry a day: the highest values seen that day.
    frameHistory: {
      days: frameHistory,
      savedAt: historySavedAt ? new Date(historySavedAt).toISOString() : null,
      lastWriteError: historyError,
    },
    server: {
      memoryMB: Math.round(mem.rss / 1048576),
      heapMB: Math.round(mem.heapUsed / 1048576),
      photos: cache.data && Array.isArray(cache.data.photos) ? cache.data.photos.length : null,
      photoBatch: immichCount(),
    },
  };
}

async function runChangeRequest(req, res, change, options) {
  if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    json(res, 415, { error: 'Send a JSON body.' });
    return;
  }
  try {
    const body = JSON.parse(await readBody(req, 60000));
    json(res, 200, Object.assign({ ok: true }, await change(body)));
  } catch (error) {
    const status = error.status === 400 || error.status === 404 || error.status === 413 || error.status === 500
      ? error.status
      : (error instanceof SyntaxError ? 400 : 502);
    if (status === 500) console.warn('[home] ' + options.log + ': ' + error.message);
    else if (status >= 500) options.note(error);
    const message = status === 400 ? (error instanceof SyntaxError ? 'Bad request.' : error.message || 'Bad request.')
      : status === 404 ? error.message || options.notFound
      : status === 413 ? 'Request too large.'
      : status === 500 ? (error.message || options.saveError)
      : options.haError;
    json(res, status, { error: message });
  }
}

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  const raw = Buffer.from(text);
  const compress = raw.length >= COMPRESS_MIN;
  const useGzip = compress && acceptsGzip(res.req);
  const out = useGzip ? gzipSync(raw) : raw;
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(compress ? { Vary: 'Accept-Encoding' } : {}),
    ...(useGzip ? { 'Content-Encoding': 'gzip' } : {}),
    'Content-Length': out.length,
  });
  res.end(out);
}

function isLocalRequest(req) {
  const address = req.socket.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function keyMatches(value) {
  if (!ACCESS_KEY || !value) return false;
  const supplied = Buffer.from(String(value));
  const expected = Buffer.from(ACCESS_KEY);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list || []) {
      if (item && item.family === 'IPv4' && !item.internal) out.push(item.address);
    }
  }
  return out;
}

function slug(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'person';
}

function title(value) {
  return String(value || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function firstName(value) {
  return String(value || '').trim().split(/\s+/)[0] || 'Person';
}

// Readable fallback for a person entry with no name, using the entity object id.
function fallbackPersonName(entityId) {
  const objectId = String(entityId || '').split('.')[1] || '';
  const words = objectId.replace(/[_-]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ') || 'Person';
}

async function ha(path, options = {}) {
  const { timeout, ...rest } = options;
  const res = await fetch(HA_URL + path, {
    ...rest,
    headers: {
      Authorization: 'Bearer ' + HA_TOKEN,
      'Content-Type': 'application/json',
      ...(rest.headers || {}),
    },
    signal: AbortSignal.timeout(Number(timeout) || FETCH_MS),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error('Home Assistant answered ' + res.status + ' for ' + path.split('?')[0] + (body ? ': ' + body.slice(0, 160) : ''));
  }
  return res.json();
}

function dayParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const out = {};
  for (const part of parts) if (part.type !== 'literal') out[part.type] = part.value;
  return { y: Number(out.year), m: Number(out.month), d: Number(out.day) };
}

function tzOffset(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(date);
  const name = (parts.find((p) => p.type === 'timeZoneName') || {}).value || 'GMT+00:00';
  const match = name.match(/GMT([+-]\d{2}:\d{2})/);
  return match ? match[1] : '+00:00';
}

function dayStart(date, timeZone) {
  const p = dayParts(date, timeZone);
  const noon = new Date(Date.UTC(p.y, p.m - 1, p.d, 12));
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}T00:00:00${tzOffset(noon, timeZone)}`;
}

function addDays(date, timeZone, days) {
  const p = dayParts(date, timeZone);
  const next = new Date(Date.UTC(p.y, p.m - 1, p.d + days, 12));
  const q = dayParts(next, timeZone);
  return `${q.y}-${String(q.m).padStart(2, '0')}-${String(q.d).padStart(2, '0')}T00:00:00${tzOffset(next, timeZone)}`;
}

function hourInTz(value, timeZone) {
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone, hour: 'numeric', hourCycle: 'h23',
  }).format(new Date(value));
  return Number(hour) % 24;
}

// This household reads Fahrenheit. Convert whatever unit the HA entity reports.
function toF(value, unit) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(String(unit || '').toUpperCase().includes('F') ? n : n * 9 / 5 + 32);
}

function weatherIcon(condition) {
  return WEATHER[String(condition || '').toLowerCase()] || 'cloud';
}

function buildPeople(states) {
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  const configured = Array.isArray(family.people) && family.people.length
    ? family.people
    : states.filter((s) => s.entity_id.startsWith('person.')).map((s) => ({
      entity_id: s.entity_id,
      name: firstName(s.attributes && s.attributes.friendly_name),
    }));

  const used = new Set();
  return configured.map((entry, index) => {
    const state = byId.get(entry.entity_id);
    const full = (state && state.attributes && state.attributes.friendly_name) || entry.name || fallbackPersonName(entry.entity_id);
    const name = entry.name || firstName(full);
    let id = entry.id || slug(name);
    if (used.has(id)) id += '-' + (index + 1);
    used.add(id);
    const palette = PALETTE[index % PALETTE.length];
    const raw = state ? state.state : 'unknown';
    return {
      id,
      name,
      fullName: full,
      entity_id: entry.entity_id,
      home: raw === 'home',
      presence: entry.presence !== false,
      status: raw === 'home' ? 'Home' : raw === 'not_home' ? 'Away' : (entry.status || title(raw)),
      color: entry.color || palette.color,
      rgb: entry.rgb || palette.rgb,
      ink: entry.ink || palette.ink,
    };
  });
}

function peopleFor(calendar, people) {
  const ids = Array.isArray(calendar.people) && calendar.people.length ? calendar.people.slice() : ['family'];
  const expanded = ids.indexOf('family') >= 0 ? people.map((p) => p.id) : ids;
  const valid = expanded.filter((id) => people.some((p) => p.id === id));
  return valid.length ? valid : people.map((p) => p.id);
}

function allDayDate(value, timeZone) {
  const noon = new Date(value + 'T12:00:00Z');
  return new Date(value + 'T00:00:00' + tzOffset(noon, timeZone));
}

function namedPeople(title) {
  const rules = Array.isArray(family.event_people) ? family.event_people : [];
  const text = String(title || '').toLowerCase();
  const found = new Set();
  rules.forEach((rule) => {
    const patterns = Array.isArray(rule.match) ? rule.match : [rule.match];
    if (patterns.some((pattern) => pattern && text.includes(String(pattern).toLowerCase()))) {
      (rule.people || []).forEach((id) => found.add(id));
    }
  });
  return Array.from(found);
}

const CALENDAR_DEFAULTS = {
  'calendar.family': { name: 'Family', color: '#22c55e' },
  'calendar.david_mcclellan_p_gmail_com': { name: 'David', color: '#3b82f6' },
  'calendar.rachael_mcclellan_l_gmail_com': { name: 'Rachael', color: '#ec4899' },
  'calendar.home': { name: 'Home', color: '#14b8a6' },
  'calendar.bills': { name: 'Bills', color: '#f97316' },
  'calendar.birthdays': { name: 'Birthdays', color: '#c084fc' },
  'calendar.b_school': { name: 'B School', color: '#818cf8' },
  'calendar.c_school': { name: 'C School', color: '#0ea5e9' },
  'calendar.e_school': { name: 'E School', color: '#eab308' },
  'calendar.meal_planner': { name: 'Meals', color: '#ef4444' },
  'calendar.recurring_events': { name: 'Recurring', color: '#94a3b8' },
};
const CALENDAR_COLOR = /^#[0-9a-f]{6}$/i;

function calendarMeta(calendar) {
  const fallback = CALENDAR_DEFAULTS[calendar.entity_id] || {};
  const name = String(calendar.name || fallback.name || calendar.entity_id).trim().slice(0, 60);
  const rawColor = String(calendar.color || '').trim();
  const color = CALENDAR_COLOR.test(rawColor) ? rawColor : (fallback.color || '#64748b');
  return { name, color };
}

function eventTime(value, timeZone) {
  // REST calendar events use { date } or { dateTime } objects.
  // WebSocket subscription events use flat date or ISO datetime strings.
  if (value && typeof value === 'object') {
    if (typeof value.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.date)) {
      return { allDay: true, date: value.date, at: allDayDate(value.date, timeZone) };
    }
    return { allDay: false, date: '', at: new Date(value.dateTime) };
  }
  if (typeof value === 'string' && value) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return { allDay: true, date: value, at: allDayDate(value, timeZone) };
    }
    return { allDay: false, date: '', at: new Date(value) };
  }
  return { allDay: false, date: '', at: new Date(NaN) };
}

function normalizeEvent(event, calendar, people, index, timeZone, meta) {
  const startParts = eventTime(event.start, timeZone);
  const endParts = eventTime(event.end, timeZone);
  const allDay = event.all_day === true || startParts.allDay;
  let start = startParts.at;
  let end = endParts.at;
  if (allDay) {
    const startDate = startParts.date || (typeof event.start === 'string' ? event.start.slice(0, 10) : '');
    const endDate = endParts.date || (typeof event.end === 'string' ? event.end.slice(0, 10) : '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return null;
    start = allDayDate(startDate, timeZone);
    end = allDayDate(endDate, timeZone);
  }
  if (Number.isNaN(+start) || Number.isNaN(+end)) return null;
  const base = peopleFor(calendar, people);
  const named = namedPeople(event.summary).filter((id) => people.some((p) => p.id === id));
  return {
    id: 'ha-' + slug(calendar.entity_id) + '-' + (event.uid || index),
    title: event.summary || 'Untitled',
    start: start.toISOString(),
    end: end.toISOString(),
    allDay,
    people: Array.from(new Set(base.concat(named))),
    loc: event.location || '',
    notes: event.description || '',
    calendar: calendar.entity_id,
    calendarName: meta.name,
    calendarColor: meta.color,
  };
}

async function buildEvents(calendars, people, timeZone) {
  const range = calendarRange(timeZone);
  const start = range.start;
  const end = range.end;
  const lists = await Promise.all(calendars.map(async (calendar) => {
    const meta = calendarMeta(calendar);
    const path = '/api/calendars/' + encodeURIComponent(calendar.entity_id) +
      '?start=' + encodeURIComponent(start) + '&end=' + encodeURIComponent(end);
    let events;
    try {
      events = await ha(path);
    } catch (error) {
      console.warn('[home] Calendar ' + calendar.entity_id + ' unavailable: ' + error.message);
      return { calendar: calendar.entity_id, failed: true, events: [] };
    }
    if (!Array.isArray(events)) {
      console.warn('[home] Calendar ' + calendar.entity_id + ' returned no event list');
      return { calendar: calendar.entity_id, failed: true, events: [] };
    }
    return {
      calendar: calendar.entity_id,
      failed: false,
      events: events.map((event, index) => normalizeEvent(event, calendar, people, index, timeZone, meta)).filter(Boolean),
    };
  }));
  return lists;
}

async function forecast(entityId, type) {
  const body = JSON.stringify({ entity_id: entityId, type });
  const response = await ha('/api/services/weather/get_forecasts?return_response', { method: 'POST', body });
  const service = response && response.service_response;
  if (!service) return [];
  const entry = service[entityId] || service[Object.keys(service)[0]];
  return entry && Array.isArray(entry.forecast) ? entry.forecast : [];
}

async function fetchForecasts(weatherId) {
  try {
    const [hourly, daily] = await Promise.all([
      forecast(weatherId, 'hourly'),
      forecast(weatherId, 'daily'),
    ]);
    return { hourly, daily };
  } catch (error) {
    console.warn('[home] Weather forecast unavailable: ' + error.message);
    return null;
  }
}

function buildWeather(state, hourly, daily, timeZone) {
  if (!state) return null;
  const attrs = state.attributes || {};
  const unit = attrs.temperature_unit || '°C';
  const now = toF(attrs.temperature, unit);
  const currentIcon = weatherIcon(state.state);
  const t = new Array(24).fill(now == null ? 0 : now);
  const c = new Array(24).fill(currentIcon);
  const p = new Array(24).fill(0);
  const nowMs = Date.now();
  const seen = new Set();

  for (const slot of hourly) {
    const at = +new Date(slot.datetime);
    if (!Number.isFinite(at) || at < nowMs - 3600000 || at >= nowMs + 12 * 3600000) continue;
    const hour = hourInTz(slot.datetime, timeZone);
    if (seen.has(hour)) continue;
    seen.add(hour);
    const temp = toF(slot.temperature, unit);
    if (temp != null) t[hour] = temp;
    c[hour] = weatherIcon(slot.condition);
    const wet = /rain|pour|snow|lightning|hail/i.test(String(slot.condition || '')) || Number(slot.precipitation) > 0;
    p[hour] = slot.precipitation_probability != null
      ? Math.round(slot.precipitation_probability)
      : (wet ? 70 : 0);
  }

  const today = daily[0] || {};
  const high = toF(today.temperature, unit);
  const low = toF(today.templow, unit);
  return {
    temp: now == null ? 0 : now,
    condition: currentIcon,
    hi: high == null ? Math.max.apply(null, t) : high,
    lo: low == null ? Math.min.apply(null, t) : low,
    humidity: attrs.humidity == null ? null : Math.round(attrs.humidity),
    t, c, p,
  };
}

function buildHome(devices) {
  const lights = devices.filter((d) => d.type === 'light');
  const locks = devices.filter((d) => d.type === 'lock');
  return {
    lightsOn: lights.filter((d) => d.on).length,
    lightsTotal: lights.length,
    hasLocks: locks.length > 0,
    locked: locks.length > 0 && locks.every((d) => d.locked),
    locks: locks.length,
    unlocked: locks.filter((d) => !d.locked).map((d) => d.name),
  };
}

const AREA_TEMPLATE = [
  "{% set ns = namespace(items=[]) %}",
  ...['light', 'switch', 'fan', 'lock', 'alarm_control_panel'].map((domain) =>
    `{% for s in states.${domain} %}{% set ns.items = ns.items + [{'id': s.entity_id, 'area': area_name(s.entity_id)}] %}{% endfor %}`),
  "{{ ns.items | tojson }}",
].join('');

async function fetchAreas() {
  try {
    const rendered = await ha('/api/template', { method: 'POST', body: JSON.stringify({ template: AREA_TEMPLATE }) });
    const list = typeof rendered === 'string' ? JSON.parse(rendered) : rendered;
    if (!Array.isArray(list)) throw new Error('The areas template returned no list');
    return new Map(list.map((item) => [item.id, item.area || 'Other']));
  } catch (error) {
    console.warn('[home] Areas unavailable: ' + error.message);
    return null;
  }
}

// Cameras: configured ids in .data/family.json, or the first few that have a snapshot.
function cameraConfig() {
  if (!Array.isArray(family.cameras)) return [];
  return family.cameras
    .map((item) => (typeof item === 'string' ? { entity_id: item } : item))
    .filter((item) => item && /^camera\.[a-z0-9_]+$/i.test(item.entity_id || ''));
}

function buildCameras(states) {
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  const configured = cameraConfig();
  const ids = configured.length
    ? configured.map((item) => item.entity_id)
    : states
      .filter((s) => s.entity_id.startsWith('camera.') && s.attributes && s.attributes.entity_picture)
      .map((s) => s.entity_id)
      .slice(0, 4);
  return ids.map((id) => {
    const state = byId.get(id);
    if (!state) return null;
    const entry = configured.find((item) => item.entity_id === id) || {};
    const attrs = state.attributes || {};
    return {
      id,
      name: entry.name || attrs.friendly_name || id,
      // Agent DVR keeps a disconnected camera in the "idle" state. Its `connected`
      // flag is the real test; without it the dashboard gets an offline placeholder.
      available: state.state !== 'unavailable' && attrs.connected !== false,
      featured: entry.featured === true,
    };
  }).filter(Boolean);
}

// Media players for the Media tab. The Home tab still uses media_entity as a quick card;
// only the home player and the configured Media players can be controlled.
const MEDIA_PLAYERS_DEFAULTS = [
  { entity_id: 'media_player.living_room_tv', name: 'Living Room TV', remote: 'remote.living_room_tv' },
  { entity_id: 'media_player.shield_2', name: 'Living Room Shield' },
];

function mediaEntityConfig() {
  return validEntity(family.media_entity, HOME_ENTITY.media, '');
}

function mediaPlayersConfig() {
  const raw = family.media_players;
  if (!Array.isArray(raw)) return MEDIA_PLAYERS_DEFAULTS.map((item) => Object.assign({}, item));
  const seen = new Set();
  const out = raw.map((item) => {
    const obj = typeof item === 'string' ? { entity_id: item } : (item && typeof item === 'object' ? item : {});
    const entity_id = validEntity(obj.entity_id, HOME_ENTITY.media, '');
    if (!entity_id || seen.has(entity_id)) return null;
    seen.add(entity_id);
    const name = String(obj.name || '').trim().slice(0, 40) || entity_id;
    const remote = validEntity(obj.remote, HOME_ENTITY.remote, '');
    return remote ? { entity_id, name, remote } : { entity_id, name };
  }).filter(Boolean);
  if (!out.length && raw.length) return MEDIA_PLAYERS_DEFAULTS.map((item) => Object.assign({}, item));
  return out;
}

function allowedMediaIds() {
  return Array.from(new Set([mediaEntityConfig(), ...mediaPlayersConfig().map((item) => item.entity_id)].filter(Boolean)));
}

function mediaSourceList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const value = typeof item === 'string' ? item.trim() : '';
    if (!value || out.includes(value)) continue;
    out.push(value.slice(0, 80));
    if (out.length >= 40) break;
  }
  return out;
}

// Home Assistant media player feature bits. The snapshot flags and the control
// checks use this one map, so the browser and server agree on each player.
const MEDIA_FEATURE = {
  pause: 1, volumeSet: 4, volumeMute: 8, turnOn: 128, turnOff: 256,
  volumeStep: 1024, selectSource: 2048, play: 16384,
};

function mediaCapabilities(features) {
  const f = Number(features) || 0;
  return {
    canPlayPause: (f & MEDIA_FEATURE.pause) !== 0 || (f & MEDIA_FEATURE.play) !== 0,
    canSetVolume: (f & MEDIA_FEATURE.volumeSet) !== 0,
    canStepVolume: (f & MEDIA_FEATURE.volumeStep) !== 0,
    canMute: (f & MEDIA_FEATURE.volumeMute) !== 0,
    canTurnOn: (f & MEDIA_FEATURE.turnOn) !== 0,
    canTurnOff: (f & MEDIA_FEATURE.turnOff) !== 0,
    canSelectSource: (f & MEDIA_FEATURE.selectSource) !== 0,
  };
}

async function mediaCapabilityState(entityId) {
  const state = await ha('/api/states/' + encodeURIComponent(entityId));
  const features = state && state.attributes && state.attributes.supported_features;
  return { state, caps: mediaCapabilities(features) };
}

function mediaPlayerView(state) {
  const attrs = state.attributes || {};
  const caps = mediaCapabilities(attrs.supported_features);
  const title = attrs.media_title || '';
  const artist = attrs.media_artist || attrs.media_series_title || attrs.app_name || '';
  const appName = attrs.app_name || '';
  const source = attrs.source || '';
  const sources = mediaSourceList(attrs.source_list);
  const artKey = [title, artist, appName, source].filter(Boolean).join(' ');
  // The picture URL changes when the artwork changes even if the title stays the same.
  const picture = typeof attrs.entity_picture === 'string' ? attrs.entity_picture : '';
  const pictureKey = picture ? createHash('sha1').update(picture).digest('hex').slice(0, 8) : '';
  const artwork = picture
    ? '/api/media/art?entity=' + encodeURIComponent(state.entity_id) + '&v=' +
      slug(artKey) + (pictureKey ? '-' + pictureKey : '')
    : '';
  const volumeRaw = attrs.volume_level == null ? null : Number(attrs.volume_level);
  return {
    entity_id: state.entity_id,
    name: attrs.friendly_name || state.entity_id,
    title,
    artist,
    appName,
    source,
    sources,
    state: state.state,
    playing: state.state === 'playing',
    volume: Number.isFinite(volumeRaw) ? Math.round(volumeRaw * 100) : null,
    muted: attrs.is_volume_muted === true,
    artwork,
    available: state.state !== 'unavailable' && state.state !== 'unknown',
    ...caps,
    canSelectSource: caps.canSelectSource && sources.length > 0,
  };
}

// One media player for the Home card: media_entity from .data/family.json, else whatever
// allowed player is playing. Other media players are never exposed.
function buildMedia(states) {
  const allowed = new Set(allowedMediaIds());
  const players = states.filter((s) => allowed.has(s.entity_id));
  const configured = mediaEntityConfig();
  let state = configured ? players.find((s) => s.entity_id === configured) : null;
  // If the chosen player is idle, show whatever is actually playing.
  state = players.find((s) => s.state === 'playing') || state;
  if (!state) {
    state = players.find((s) => s.state !== 'unavailable' && s.state !== 'unknown' && s.state !== 'off') || players[0];
  }
  return state ? mediaPlayerView(state) : null;
}

function buildMediaPlayers(states) {
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  return mediaPlayersConfig().map((item) => {
    const state = byId.get(item.entity_id);
    if (!state) {
      return {
        entity_id: item.entity_id, name: item.name, title: '', artist: '', appName: '', source: '', sources: [], state: 'unavailable',
        playing: false, volume: null, muted: false, artwork: '', available: false,
        ...mediaCapabilities(0), canSelectSource: false,
        remote: item.remote || '', remoteAvailable: false,
      };
    }
    const view = mediaPlayerView(state);
    view.name = item.name || view.name;
    view.remote = item.remote || '';
    const remoteState = item.remote ? byId.get(item.remote) : null;
    view.remoteAvailable = !!remoteState && remoteState.state !== 'unavailable' && remoteState.state !== 'unknown';
    return view;
  });
}

// ---------------------------------------------------------------- music button
// One kid-friendly button on the Today screen. The track stays here, so a tap cannot
// ask Home Assistant to run anything else. Spotcast is the reliable path for a Google
// Cast speaker; the official Spotify integration is the fallback when the speaker is
// already a Spotify Connect source.
const MUSIC_DEFAULTS = {
  label: 'Dance Mode',
  track: 'spotify:track:34oa5y5p5SyWk7GfjdeNJY',
  artist: 'Bluey',
  speaker_entity: 'media_player.living_room_home_mini',
};
const MUSIC_SPOTIFY_URI = /^spotify:(track|album|playlist|episode|show):[a-z0-9]+$/i;

function musicConfig() {
  const raw = family.music_button && typeof family.music_button === 'object' ? family.music_button : {};
  const pick = (value, fallback, max) => String(value || fallback).trim().slice(0, max);
  const track = pick(raw.track, MUSIC_DEFAULTS.track, 120);
  return {
    label: pick(raw.label, MUSIC_DEFAULTS.label, 40),
    track: MUSIC_SPOTIFY_URI.test(track) ? track : MUSIC_DEFAULTS.track,
    artist: pick(raw.artist, MUSIC_DEFAULTS.artist, 80),
    speakerEntity: /^media_player\.[a-z0-9_]+$/i.test(raw.speaker_entity || '')
      ? raw.speaker_entity
      : MUSIC_DEFAULTS.speaker_entity,
    spotifyEntity: /^media_player\.spotify_[a-z0-9_]+$/i.test(raw.spotify_entity || '')
      ? raw.spotify_entity
      : '',
    source: pick(raw.source, '', 80),
  };
}

function serviceNames(services, domain) {
  const entry = (services || []).find((item) => item && item.domain === domain);
  if (!entry) return [];
  return Array.isArray(entry.services) ? entry.services : Object.keys(entry.services || {});
}

function buildMusic(states, services) {
  const cfg = musicConfig();
  const byId = new Map((states || []).map((s) => [s.entity_id, s]));
  const speaker = byId.get(cfg.speakerEntity);
  const spotify = cfg.spotifyEntity
    ? byId.get(cfg.spotifyEntity)
    : (states || []).find((s) => s.entity_id.startsWith('media_player.spotify_'));
  // Spotcast starts the Spotify Cast app on an idle Google speaker. The official
  // Spotify integration only knows devices that Spotify already lists.
  const provider = serviceNames(services, 'spotcast').includes('play_media') ? 'spotcast'
    : spotify ? 'spotify' : 'none';
  const player = provider === 'spotify' ? spotify : speaker;
  const speakerName = (speaker && speaker.attributes && speaker.attributes.friendly_name) || cfg.source || 'Living Room';
  const attrs = (player && player.attributes) || {};
  const title = String(attrs.media_title || '');
  const source = String(attrs.source || '');
  const app = String(attrs.app_name || '');
  const sources = Array.isArray(attrs.source_list) ? attrs.source_list.slice(0, 40) : [];
  const thisTrack = /dance mode/i.test(title);
  const spotifyApp = !app || /spotify/i.test(app);
  const onSpeaker = provider === 'spotcast'
    ? thisTrack && spotifyApp
    : thisTrack && (!source || source.toLowerCase() === speakerName.toLowerCase());
  const playing = provider !== 'none' && !!player && player.state === 'playing' && onSpeaker;
  const available = !!speaker && speaker.state !== 'unavailable' && speaker.state !== 'unknown';
  // A non-empty Spotify source list that does not name this speaker is a real
  // "not available" state. An empty list can mean the speaker is asleep; the
  // play route wakes it and reads the list again.
  const sourceMatch = provider !== 'spotify' || !sources.length ||
    sources.some((name) => {
      const lower = String(name).toLowerCase();
      const want = speakerName.toLowerCase();
      return lower === want || lower.startsWith(want);
    });
  let reason = '';
  if (provider === 'none') reason = 'spotify';
  else if (!speaker) reason = 'speaker';
  else if (!available) reason = 'offline';
  else if (provider === 'spotify' && (!spotify || spotify.state === 'unavailable')) reason = 'spotify-offline';
  else if (!sourceMatch) reason = 'source';
  return {
    configured: provider !== 'none',
    provider,
    reason,
    label: cfg.label,
    artist: cfg.artist,
    track: cfg.track,
    speaker: speakerName,
    speaker_entity: cfg.speakerEntity,
    spotify_entity: spotify ? spotify.entity_id : null,
    source,
    sources,
    playing,
    canPlay: provider !== 'none' && available && reason !== 'spotify-offline' && reason !== 'source',
  };
}

// The browser needs only these fields; the route keeps the full state above.
function musicView(music) {
  return {
    configured: music.configured,
    provider: music.provider,
    reason: music.reason,
    label: music.label,
    artist: music.artist,
    speaker: music.speaker,
    playing: music.playing,
    canPlay: music.canPlay,
  };
}

function musicSource(music, cfg) {
  const wanted = [cfg.source, music.speaker].filter(Boolean).map((name) => String(name).toLowerCase());
  const sources = Array.isArray(music.sources) ? music.sources : [];
  const exact = sources.find((name) => wanted.includes(String(name).toLowerCase()));
  if (exact) return exact;
  // A Cast name can gain a suffix such as "(2)" after a reboot.
  return sources.find((name) => wanted.some((want) => String(name).toLowerCase().startsWith(want))) || '';
}

async function playMusic() {
  const [states, services] = await Promise.all([ha('/api/states'), ha('/api/services')]);
  const music = buildMusic(states, services);
  if (!music.configured) {
    const error = new Error('Spotify is not set up in Home Assistant.');
    error.status = 409;
    error.code = 'not-configured';
    throw error;
  }
  if (!music.canPlay) {
    const error = new Error(music.reason === 'source'
      ? 'The living room speaker is not in Spotify yet.'
      : 'The living room speaker is not available.');
    error.status = 409;
    throw error;
  }
  const cfg = musicConfig();
  if (music.provider === 'spotcast') {
    await ha('/api/services/spotcast/play_media', {
      method: 'POST',
      timeout: 30_000,
      body: JSON.stringify({
        media_player: { entity_id: cfg.speakerEntity },
        spotify_uri: cfg.track,
        data: { track_context: 'track' },
      }),
    });
  } else {
    // Wake the Cast speaker first; Spotify only lists a device that is awake.
    const speakerState = ((states.find((s) => s.entity_id === cfg.speakerEntity)) || {}).state;
    if (speakerState === 'off') {
      try {
        await ha('/api/services/media_player/turn_on', {
          method: 'POST',
          body: JSON.stringify({ entity_id: cfg.speakerEntity }),
        });
        await new Promise((resolve) => setTimeout(resolve, 3500));
      } catch (error) {
        console.warn('[home] Music speaker wake: ' + error.message);
      }
    }
    // The source list can change when the speaker wakes, so read it again.
    const fresh = buildMusic(await ha('/api/states'), services);
    const source = musicSource(fresh, cfg);
    if (!source) {
      const error = new Error('The living room speaker is not a Spotify device yet.');
      error.status = 409;
      throw error;
    }
    await ha('/api/services/media_player/select_source', {
      method: 'POST',
      body: JSON.stringify({ entity_id: fresh.spotify_entity, source }),
    });
    await ha('/api/services/media_player/play_media', {
      method: 'POST',
      body: JSON.stringify({
        entity_id: fresh.spotify_entity,
        media_content_id: cfg.track,
        media_content_type: 'track',
      }),
    });
  }
  invalidateCache();
  return { ok: true, provider: music.provider, speaker: music.speaker };
}

// Home Assistant image proxies need the token, so the browser loads them from this server.
async function haImage(path) {
  const res = await fetch(HA_URL + path, {
    headers: { Authorization: 'Bearer ' + HA_TOKEN },
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error('Home Assistant answered ' + res.status + ' for an image');
  return {
    type: res.headers.get('content-type') || 'image/jpeg',
    body: Buffer.from(await res.arrayBuffer()),
  };
}

// A small bounded cache covers multiple screens and full page reloads; the browser
// cache (via the v= URL key) covers rerenders of the same page.
async function mediaArtwork(entityId) {
  if (!allowedMediaIds().includes(entityId)) throw badRequest('Unknown media player');
  const state = await ha('/api/states/' + encodeURIComponent(entityId));
  const picture = state && state.attributes && state.attributes.entity_picture;
  if (!picture || typeof picture !== 'string' || picture.slice(0, 5) !== '/api/') {
    throw new Error('No artwork for ' + entityId);
  }
  return haImage(picture);
}

const MEDIA_ART_TTL_MS = 10 * 60 * 1000;
const MEDIA_ART_MAX = 16;
const mediaArtCache = new Map();

// ---------------------------------------------------------------- home controls
// The Home tab follows the Home 2.0 dashboard. These defaults match that dashboard;
// .data/family.json can override any of them with a "home" block.
const HOME_DEFAULTS = {
  lightSwitches: [
    { entity_id: 'switch.kitchen_light_switch', name: 'Kitchen' },
    { entity_id: 'switch.dining_room_light_switch', name: 'Dining Room' },
    { entity_id: 'switch.living_room_track_lights_living_room_track_lights', name: 'Living Room' },
    { entity_id: 'switch.pianotracklights', name: 'Piano' },
  ],
  lightNames: { 'light.tasmota': "Ezra's Light", 'light.outside_lights_2': 'Outside' },
  fanSwitches: [{ entity_id: 'switch.bedroomfanoutlet_bedroom_fan_outlet', name: 'Master Bedroom Fan' }],
  fans: [{ entity_id: 'fan.tasmota', name: "Ezra's Fan" }],
  alarmEntity: 'alarm_control_panel.alarm',
  routines: [
    { id: 'good_night', name: 'Good Night', script: 'script.good_night', icon: 'moon' },
    { id: 'shared_lights_off', name: 'Shared Lights Off', script: 'script.shared_lights_off', icon: 'bulb' },
    { id: 'movie_night', name: 'Movie Night', script: 'script.movie_night', icon: 'film' },
    { id: 'dinner_time', name: 'Dinner Time', script: 'script.dinner_time', icon: 'utensils' },
  ],
  napTimer: 'timer.nap_timer',
  napScript: 'script.nap_time_toggle',
  frontDoor: {
    camera: 'camera.front_door_live_view',
    lastActivity: 'sensor.front_door_last_activity',
    battery: 'sensor.front_door_battery',
    chime: 'switch.front_door_in_home_chime',
    doorbell: 'event.front_door_ding',
  },
  safety: {
    leaks: [
      { name: 'Kitchen', entity_id: 'binary_sensor.kitchen_water_leak_xs_sensor_water_leak_detected' },
      { name: 'Kids Bathroom', entity_id: 'binary_sensor.kids_bathroom_water_leak_sensor_water_leak_detected' },
      { name: 'Basement Water Softener', entity_id: 'binary_sensor.basement_water_softener_leak_detector_water_leak_detected' },
    ],
    smoke: 'todo.smoke_detectors',
  },
  doors: [
    { name: 'Ezra', entity_id: 'binary_sensor.ezra_bedroom_door_window_door_is_open' },
    { name: 'Brynn', entity_id: 'binary_sensor.door_window_sensor_access_control_window_door_is_open_2' },
  ],
  outsideLights: 'light.outside_lights_2',
};

const HOME_ENTITY = {
  light: /^light\.[a-z0-9_]+$/i,
  switch: /^switch\.[a-z0-9_]+$/i,
  fan: /^fan\.[a-z0-9_]+$/i,
  lock: /^lock\.[a-z0-9_]+$/i,
  alarm: /^alarm_control_panel\.[a-z0-9_]+$/i,
  timer: /^timer\.[a-z0-9_]+$/i,
  script: /^script\.[a-z0-9_]+$/i,
  camera: /^camera\.[a-z0-9_]+$/i,
  sensor: /^sensor\.[a-z0-9_]+$/i,
  binary: /^binary_sensor\.[a-z0-9_]+$/i,
  event: /^event\.[a-z0-9_]+$/i,
  todo: /^todo\.[a-z0-9_]+$/i,
  media: /^media_player\.[a-z0-9_]+$/i,
  remote: /^remote\.[a-z0-9_]+$/i,
  inputText: /^input_text\.[a-z0-9_]+$/i,
};

function validEntity(value, re, fallback) {
  const id = String(value || '').trim();
  return re.test(id) ? id : fallback;
}

function entityMap(value, re, fallback) {
  if (!Array.isArray(value)) return fallback.slice();
  const out = value.map((item) => {
    const raw = typeof item === 'string' ? { entity_id: item } : item;
    const entity_id = validEntity(raw && raw.entity_id, re, '');
    if (!entity_id) return null;
    const name = String((raw && raw.name) || '').trim().slice(0, 40);
    return name ? { entity_id, name } : { entity_id };
  }).filter(Boolean);
  if (!out.length && value.length) return fallback.slice();
  return out;
}

function nameMap(value, fallback) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return Object.assign({}, fallback);
  const out = {};
  for (const [id, name] of Object.entries(value)) {
    if (HOME_ENTITY.light.test(id) && typeof name === 'string' && name.trim()) out[id] = name.trim().slice(0, 40);
  }
  return out;
}

function homeConfig() {
  const raw = family.home && typeof family.home === 'object' ? family.home : {};
  const fd = raw.front_door && typeof raw.front_door === 'object' ? raw.front_door : {};
  const safety = raw.safety && typeof raw.safety === 'object' ? raw.safety : {};
  const leaks = Array.isArray(safety.leaks)
    ? safety.leaks.map((item) => ({
        name: String((item && item.name) || '').trim().slice(0, 40),
        entity_id: validEntity(item && item.entity_id, HOME_ENTITY.binary, ''),
      })).filter((item) => item.name && item.entity_id)
    : null;
  const doors = Array.isArray(raw.doors)
    ? raw.doors.map((item) => ({
        name: String((item && item.name) || '').trim().slice(0, 40),
        entity_id: validEntity(item && item.entity_id, HOME_ENTITY.binary, ''),
      })).filter((item) => item.name && item.entity_id)
    : null;
  const routines = Array.isArray(raw.routines)
    ? raw.routines.map((item) => ({
        id: String((item && item.id) || '').trim().slice(0, 40),
        name: String((item && item.name) || '').trim().slice(0, 40),
        script: validEntity(item && item.script, HOME_ENTITY.script, ''),
        icon: String((item && item.icon) || 'bolt').trim().slice(0, 20),
      })).filter((item) => item.id && item.name && item.script)
    : null;
  return {
    lightSwitches: entityMap(raw.light_switches, HOME_ENTITY.switch, HOME_DEFAULTS.lightSwitches),
    lightNames: nameMap(raw.light_names, HOME_DEFAULTS.lightNames),
    fanSwitches: entityMap(raw.fan_switches, HOME_ENTITY.switch, HOME_DEFAULTS.fanSwitches),
    fans: entityMap(raw.fans, HOME_ENTITY.fan, HOME_DEFAULTS.fans),
    alarmEntity: validEntity(raw.alarm_entity, HOME_ENTITY.alarm, HOME_DEFAULTS.alarmEntity),
    routines: routines && (routines.length || !raw.routines.length) ? routines : HOME_DEFAULTS.routines,
    napTimer: validEntity(raw.nap_timer, HOME_ENTITY.timer, HOME_DEFAULTS.napTimer),
    napScript: validEntity(raw.nap_script, HOME_ENTITY.script, HOME_DEFAULTS.napScript),
    frontDoor: {
      camera: validEntity(fd.camera, HOME_ENTITY.camera, HOME_DEFAULTS.frontDoor.camera),
      lastActivity: validEntity(fd.last_activity, HOME_ENTITY.sensor, HOME_DEFAULTS.frontDoor.lastActivity),
      battery: validEntity(fd.battery, HOME_ENTITY.sensor, HOME_DEFAULTS.frontDoor.battery),
      chime: validEntity(fd.chime, HOME_ENTITY.switch, HOME_DEFAULTS.frontDoor.chime),
      doorbell: validEntity(fd.doorbell, HOME_ENTITY.event, HOME_DEFAULTS.frontDoor.doorbell),
    },
    safety: {
      leaks: leaks && (leaks.length || !safety.leaks.length) ? leaks : HOME_DEFAULTS.safety.leaks,
      smoke: validEntity(safety.smoke, HOME_ENTITY.todo, HOME_DEFAULTS.safety.smoke),
    },
    doors: doors && (doors.length || !raw.doors.length) ? doors : HOME_DEFAULTS.doors,
    outsideLights: validEntity(raw.outside_lights, HOME_ENTITY.light, HOME_DEFAULTS.outsideLights),
  };
}

function buildDevices(states, areas) {
  const cfg = homeConfig();
  const lightSwitches = new Map(cfg.lightSwitches.map((item) => [item.entity_id, item.name || '']));
  const fanSwitches = new Map(cfg.fanSwitches.map((item) => [item.entity_id, item.name || '']));
  const fans = new Map(cfg.fans.map((item) => [item.entity_id, item.name || '']));
  // Light groups are left out; their member lights get their own tiles.
  const groups = new Set(states.filter((s) => Array.isArray(s.attributes && s.attributes.entity_id)).map((s) => s.entity_id));
  const devices = [];
  const rooms = [];
  const seen = new Set();
  function addRoom(area) {
    const id = slug(area);
    if (seen.has(id)) return;
    seen.add(id);
    rooms.push({ id, name: area });
  }
  for (const s of states) {
    const attrs = s.attributes || {};
    const area = areas.get(s.entity_id) || 'Other';
    if (s.entity_id.startsWith('light.') && !groups.has(s.entity_id)) {
      const modes = Array.isArray(attrs.supported_color_modes) ? attrs.supported_color_modes : [];
      const on = s.state === 'on';
      const raw = attrs.brightness == null ? (on ? 100 : 0) : (Number(attrs.brightness) / 255) * 100;
      devices.push({
        id: s.entity_id,
        type: 'light',
        name: cfg.lightNames[s.entity_id] || attrs.friendly_name || s.entity_id,
        room: slug(area),
        on,
        level: Math.max(0, Math.min(100, Math.round(raw))),
        dimmable: modes.some((m) => m !== 'onoff') || attrs.brightness != null,
        available: s.state !== 'unavailable' && s.state !== 'unknown',
      });
      addRoom(area);
    } else if (lightSwitches.has(s.entity_id)) {
      const on = s.state === 'on';
      devices.push({
        id: s.entity_id,
        type: 'light',
        name: lightSwitches.get(s.entity_id) || attrs.friendly_name || s.entity_id,
        room: slug(area),
        on,
        level: on ? 100 : 0,
        dimmable: false,
        available: s.state !== 'unavailable' && s.state !== 'unknown',
      });
      addRoom(area);
    } else if (fanSwitches.has(s.entity_id)) {
      const on = s.state === 'on';
      devices.push({
        id: s.entity_id,
        type: 'fan',
        name: fanSwitches.get(s.entity_id) || attrs.friendly_name || s.entity_id,
        room: slug(area),
        on,
        level: on ? 100 : 0,
        dimmable: false,
        available: s.state !== 'unavailable' && s.state !== 'unknown',
      });
      addRoom(area);
    } else if (fans.has(s.entity_id)) {
      const on = s.state === 'on';
      const pct = attrs.percentage == null ? null : Number(attrs.percentage);
      const hasPct = Number.isFinite(pct);
      const raw = hasPct ? pct : (on ? 100 : 0);
      devices.push({
        id: s.entity_id,
        type: 'fan',
        name: fans.get(s.entity_id) || attrs.friendly_name || s.entity_id,
        room: slug(area),
        on,
        level: Math.max(0, Math.min(100, Math.round(raw))),
        dimmable: hasPct || (Number(attrs.supported_features) & 1) === 1,
        available: s.state !== 'unavailable' && s.state !== 'unknown',
      });
      addRoom(area);
    } else if (s.entity_id.startsWith('lock.')) {
      devices.push({
        id: s.entity_id,
        type: 'lock',
        name: attrs.friendly_name || s.entity_id,
        room: slug(area),
        locked: s.state === 'locked',
        available: s.state !== 'unavailable' && s.state !== 'unknown',
      });
      addRoom(area);
    }
  }
  rooms.sort((a, b) => (a.name === 'Other' ? 1 : b.name === 'Other' ? -1 : a.name.localeCompare(b.name)));
  return { devices, rooms };
}

function buildAlarm(states) {
  const cfg = homeConfig();
  const state = states.find((s) => s.entity_id === cfg.alarmEntity);
  if (!state) return null;
  const attrs = state.attributes || {};
  const features = Number(attrs.supported_features) || 0;
  const modes = [];
  if (features & 1) modes.push({ id: 'home', label: 'Home', active: state.state === 'armed_home' });
  if (features & 2) modes.push({ id: 'away', label: 'Away', active: state.state === 'armed_away' });
  if (features & 4) modes.push({ id: 'night', label: 'Night', active: state.state === 'armed_night' });
  if (features & 32) modes.push({ id: 'vacation', label: 'Vacation', active: state.state === 'armed_vacation' });
  modes.push({ id: 'disarm', label: 'Disarm', active: state.state === 'disarmed' });
  const labels = {
    disarmed: 'Disarmed', armed_home: 'Home', armed_away: 'Away', armed_night: 'Night',
    armed_vacation: 'Vacation', arming: 'Arming', pending: 'Pending', triggered: 'Triggered',
  };
  const available = state.state !== 'unavailable' && state.state !== 'unknown';
  return {
    entity_id: state.entity_id,
    name: attrs.friendly_name || 'House Alarm',
    state: state.state,
    label: labels[state.state] || (available ? state.state : 'Unavailable'),
    available,
    modes,
  };
}

function buildHomeRoutines(states) {
  const cfg = homeConfig();
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  return cfg.routines.map((item) => {
    const script = byId.get(item.script);
    return {
      id: item.id,
      name: item.name,
      script: item.script,
      icon: item.icon,
      available: !!script && script.state !== 'unavailable' && script.state !== 'unknown',
    };
  });
}

function parseDuration(value) {
  const parts = String(value || '').split(':').map(Number);
  if (parts.length === 3 && parts.every(Number.isFinite)) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2 && parts.every(Number.isFinite)) return parts[0] * 60 + parts[1];
  return null;
}

function buildNapTimer(states) {
  const cfg = homeConfig();
  const state = states.find((s) => s.entity_id === cfg.napTimer);
  if (!state) return null;
  const attrs = state.attributes || {};
  let remaining = null;
  let endsAt = null;
  if (state.state === 'active' && attrs.finishes_at) {
    endsAt = attrs.finishes_at;
    const end = +new Date(endsAt);
    if (Number.isFinite(end)) remaining = Math.max(0, Math.round((end - Date.now()) / 1000));
  } else if (state.state === 'paused' && attrs.remaining) {
    remaining = parseDuration(attrs.remaining);
  }
  return {
    entity_id: state.entity_id,
    script: cfg.napScript,
    state: state.state,
    remaining,
    endsAt,
    duration: attrs.duration || '',
  };
}

function buildSafety(states) {
  const cfg = homeConfig();
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  const leaks = cfg.safety.leaks.map((item) => {
    const state = byId.get(item.entity_id);
    const value = state ? state.state : 'unavailable';
    return { name: item.name, entity_id: item.entity_id, state: value, active: value === 'on', offline: value !== 'on' && value !== 'off' };
  });
  const active = leaks.filter((item) => item.active);
  const offline = leaks.filter((item) => item.offline);
  const smokeState = byId.get(cfg.safety.smoke);
  const smokeRaw = smokeState ? smokeState.state : 'unavailable';
  const smokeOffline = !smokeState || smokeRaw === 'unavailable' || smokeRaw === 'unknown';
  const smokeDue = smokeOffline ? 0 : Math.max(0, parseInt(smokeRaw, 10) || 0);
  let status = 'clear';
  if (active.length) status = 'leak';
  else if (offline.length || smokeOffline || smokeDue > 0) status = 'attention';
  let detail;
  if (status === 'leak') {
    const bits = ['Water detected: ' + active.map((item) => item.name).join(', ')];
    if (offline.length) bits.push('Leak sensor offline: ' + offline.map((item) => item.name).join(', '));
    if (smokeOffline) bits.push('Smoke detector list unavailable');
    else if (smokeDue > 0) bits.push('Smoke checks: ' + smokeDue + ' due');
    detail = bits.join(' · ');
  } else if (status === 'attention') {
    const bits = [];
    if (offline.length) bits.push('Leak sensor offline: ' + offline.map((item) => item.name).join(', '));
    if (smokeOffline) bits.push('Smoke detector list unavailable');
    else if (smokeDue > 0) bits.push('Smoke checks: ' + smokeDue + ' due');
    detail = bits.join(' · ');
  } else {
    detail = leaks.length + ' leak sensor' + (leaks.length === 1 ? '' : 's') + ' dry · Smoke checks: none due';
  }
  return { status, detail, leaks, smokeDue, smokeOffline };
}

function isCameraAvailable(state) {
  if (!state) return false;
  const attrs = state.attributes || {};
  return state.state !== 'unavailable' && state.state !== 'unknown' && attrs.connected !== false;
}

function doorbellStateKey(state) {
  return String(state.state) + '|' + String(state.last_changed || '');
}

// One doorbell press shape for both snapshot and live paths.
// Ring's last-activity sensor still updates through polling when Ring's push listener is
// down (a known Home Assistant bug), so a "ding" there is a second press signal.
function doorbellSignal(entityId, state, checkIgnored = true) {
  if (!state || !state.state || state.state === 'unknown' || state.state === 'unavailable') return null;
  const cfg = homeConfig();
  const attrs = state.attributes || {};
  if (entityId === cfg.frontDoor.doorbell) {
    if (attrs.event_type && attrs.event_type !== 'ring') return null;
  } else if (entityId === cfg.frontDoor.lastActivity) {
    if (attrs.category !== 'ding') return null;
  } else {
    return null;
  }
  const pressed = Date.parse(state.state);
  if (!Number.isFinite(pressed)) return null;
  if (checkIgnored && push.ignoredDoorbell.get(entityId) === doorbellStateKey(state)) return null;
  const changed = Date.parse(state.last_changed);
  return {
    entity_id: entityId,
    pressed_at: state.state,
    detected_at: Number.isFinite(changed) ? state.last_changed : state.state,
  };
}

function buildFrontDoor(states) {
  const cfg = homeConfig();
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  const camera = byId.get(cfg.frontDoor.camera);
  const last = byId.get(cfg.frontDoor.lastActivity);
  const battery = byId.get(cfg.frontDoor.battery);
  const chime = byId.get(cfg.frontDoor.chime);
  const doorbell = byId.get(cfg.frontDoor.doorbell);
  const batteryValue = battery ? Number(battery.state) : null;
  const eventPress = doorbellSignal(cfg.frontDoor.doorbell, doorbell);
  const activityPress = doorbellSignal(cfg.frontDoor.lastActivity, last);
  let press = eventPress;
  if (activityPress && (!press || Date.parse(activityPress.detected_at) > Date.parse(press.detected_at))) {
    // Keep the first report of a press. A later poll for the same ring must not make an old
    // press look new again.
    const sameSecond = press && Math.floor(Date.parse(activityPress.pressed_at) / 1000) ===
      Math.floor(Date.parse(press.pressed_at) / 1000);
    if (!sameSecond) press = activityPress;
  }
  return {
    camera: {
      id: cfg.frontDoor.camera,
      name: (camera && camera.attributes && camera.attributes.friendly_name) || 'Front Door',
      available: isCameraAvailable(camera),
    },
    lastActivity: last ? last.state : null,
    battery: Number.isFinite(batteryValue) ? Math.round(batteryValue) : null,
    chime: chime ? {
      entity_id: cfg.frontDoor.chime,
      on: chime.state === 'on',
      available: chime.state !== 'unavailable' && chime.state !== 'unknown',
    } : null,
    doorbell: {
      entity_id: press ? press.entity_id : cfg.frontDoor.doorbell,
      lastPressed: press ? press.pressed_at : null,
      detectedAt: press ? press.detected_at : null,
      windowMs: DOORBELL_FRESH_MS,
    },
  };
}

function buildHouse(states, devices, alarm) {
  const cfg = homeConfig();
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  const locks = devices.filter((d) => d.type === 'lock');
  const unlocked = locks.filter((d) => !d.locked).map((d) => d.name);
  const doors = cfg.doors.map((item) => {
    const state = byId.get(item.entity_id);
    return {
      name: item.name,
      entity_id: item.entity_id,
      open: !!state && state.state === 'on',
      available: !!state && state.state !== 'unavailable' && state.state !== 'unknown',
    };
  });
  const outside = byId.get(cfg.outsideLights);
  return {
    alarm: alarm ? { state: alarm.state, label: alarm.label, available: alarm.available } : null,
    locks: { total: locks.length, locked: locks.length > 0 && locks.every((d) => d.locked), unlocked },
    doors,
    outsideLights: { entity_id: cfg.outsideLights, on: !!outside && outside.state === 'on', available: !!outside && outside.state !== 'unavailable' && outside.state !== 'unknown' },
  };
}

// ---------------------------------------------------------------- picture of the day
// NASA APOD and the Wikipedia picture of the day join the screensaver rotation.
const NASA_API_KEY = (process.env.NASA_API_KEY || 'DEMO_KEY').trim();
const WIKI_LANG = (process.env.WIKI_LANG || 'en').trim();
const PHOTO_TTL = 60 * 60 * 1000;
// One picture of the pair is still worth showing, but try the other again sooner.
const PHOTO_PARTIAL_TTL = 10 * 60 * 1000;
const PHOTO_FETCH_MS = 8000;
// Do not ask a failed source again on every 30-second snapshot.
const PHOTO_RETRY_MS = 5 * 60 * 1000;
// A cached picture is better than a broken one while the photo sources are slow to answer.
const PHOTO_META_WAIT_MS = 1500;
const photoCache = { at: 0, retryAt: 0, data: [], images: new Map() };

function stripHtml(text) {
  return String(text || '').replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function pad2(n) { return String(n).padStart(2, '0'); }

function todayIso() {
  const now = new Date();
  return now.getUTCFullYear() + '-' + pad2(now.getUTCMonth() + 1) + '-' + pad2(now.getUTCDate());
}

// These fetches go to NASA and Wikipedia, not to Home Assistant.
async function ask(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'HomeHQ/1.0 (home dashboard)' },
    signal: AbortSignal.timeout(PHOTO_FETCH_MS),
  });
  if (!res.ok) throw new Error(new URL(url).host + ' answered ' + res.status);
  return res.text();
}

const APOD_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];

function apodDateFromSlug(text) {
  const m = String(text || '').match(/apod-(\d{4})-([a-z]+)-(\d{1,2})(?=[-/]|$)/i);
  if (!m) return '';
  const month = APOD_MONTHS.indexOf(m[2].toLowerCase()) + 1;
  const day = Number(m[3]);
  if (!month || day < 1 || day > 31) return '';
  return m[1] + '-' + pad2(month) + '-' + pad2(day);
}

// The APOD page shows the picture (or a video embed) in the hero block above its heading.
// Read only that block: the page head and header carry the site's own eagle.jpg, and the
// front page keeps the previous day's APOD until about 05:05 UTC.
function apodPagePhoto(html) {
  const heroAt = html.search(/<div[^>]*class="[^"]*\bmedia-detail-hero\b[^"]*"/);
  if (heroAt < 0) throw new Error('The APOD page has no hero block');
  const hero = html.slice(heroAt, heroAt + 80000);
  const heading = hero.match(/<h[12][^>]*class="[^"]*\bdisplay-48\b[^"]*"[^>]*>([\s\S]{3,300}?)<\/h[12]>/);
  if (!heading) throw new Error('The APOD page has no heading');
  const mediaAt = hero.search(/<div[^>]*class="[^"]*\bmedia-detail-hero__media\b[^"]*"/);
  const media = mediaAt >= 0 && mediaAt < heading.index ? hero.slice(mediaAt, heading.index) : '';
  const img = media.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
  const src = img ? img[1].replace(/&amp;/g, '&').replace(/^http:/, 'https:') : '';
  if (!src) throw new Error('The APOD page has no picture today (video or missing hero image)');
  const date = apodDateFromSlug(media);
  if (!date) throw new Error('The APOD page has no date');
  const image = /^https:\/\/assets\.science\.nasa\.gov\/dynamicimage\//.test(src)
    ? src.split('?')[0] + '?w=1200&h=1200&fit=clip'
    : src;
  return {
    title: stripHtml(heading[1]) || 'NASA photo of the day',
    date,
    image,
  };
}

async function nasaPhoto() {
  // The shared DEMO_KEY is nearly always rate limited by api.nasa.gov. Read the APOD page
  // directly with it instead of paying for a failed request and a timeout first.
  if (NASA_API_KEY !== 'DEMO_KEY') {
    try {
      const data = JSON.parse(await ask('https://api.nasa.gov/planetary/apod?api_key=' +
        encodeURIComponent(NASA_API_KEY) + '&thumbs=true'));
      const image = data.media_type === 'image' ? data.url : data.thumbnail_url;
      if (!image) throw new Error('APOD has no picture today (' + data.media_type + ')');
      return {
        title: data.title || 'NASA photo of the day',
        date: data.date || todayIso(),
        image: String(image).replace(/^http:/, 'https:'),
      };
    } catch (error) {
      console.warn('[home] NASA APOD API: ' + error.message + '; reading the APOD page instead');
    }
  }
  return apodPagePhoto(await ask('https://science.nasa.gov/apod/'));
}

async function wikiPhoto() {
  const date = todayIso();
  const data = JSON.parse(await ask('https://' + WIKI_LANG + '.wikipedia.org/api/rest_v1/feed/featured/' +
    date.replace(/-/g, '/')));
  const image = data && data.image;
  const src = image && image.thumbnail && image.thumbnail.source;
  if (!src) throw new Error('No picture today');
  const title = String(image.title || '').replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' ');
  return { title: title || 'Wikipedia photo of the day', date, image: src };
}

const PHOTO_SOURCES = [
  ['nasa', 'NASA photo of the day', nasaPhoto],
  ['wikipedia', 'Wikipedia photo of the day', wikiPhoto],
];

async function pressPhotos() {
  const keepFor = photoCache.data.length < 2 ? PHOTO_PARTIAL_TTL : PHOTO_TTL;
  if (photoCache.data.length && Date.now() - photoCache.at < keepFor) return photoCache.data;
  if (!photoCache.data.length && Date.now() < photoCache.retryAt) return photoCache.data;

  const results = await Promise.all(PHOTO_SOURCES.map(([id, label, load]) =>
    load().then((item) => ({ id, label, item }))
      .catch((error) => { console.warn('[home] ' + label + ': ' + error.message); return null; })));
  const items = results.filter(Boolean);
  if (!items.length) {
    photoCache.at = Date.now(); // Keep the last good pair rather than going blank.
    photoCache.retryAt = photoCache.at + PHOTO_RETRY_MS;
    return photoCache.data;
  }

  const images = new Map();
  const photos = items.map(({ id, label, item }) => {
    images.set(id, item.image);
    return {
      id,
      sourceLabel: label,
      title: item.title,
      date: item.date,
      src: '/api/photo/' + id + '?v=' + item.date,
    };
  });
  photoCache.data = photos;
  photoCache.images = images;
  photoCache.at = Date.now();
  return photos;
}

// The picture sources are the only way to learn today's picture URL. After a restart
// with the internet down, a page left open can still ask for a picture that is already
// converted; serve the newest cached file for that source instead of returning an error.
async function newestCachedPhoto(id, size) {
  const prefix = 'press-' + id + '-';
  const suffix = '-' + size.w + 'x' + size.h + '.jpg';
  try {
    let newest = null;
    for (const name of await readdir(PHOTO_CACHE_DIR)) {
      if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
      let info;
      try { info = await stat(join(PHOTO_CACHE_DIR, name)); } catch { continue; }
      if (!info.isFile() || !info.size) continue;
      if (!newest || info.mtimeMs > newest.mtimeMs) newest = { name, mtimeMs: info.mtimeMs };
    }
    if (!newest) return null;
    const body = await readFile(join(PHOTO_CACHE_DIR, newest.name));
    if (body.length) return { type: 'image/jpeg', body };
  } catch {}
  return null;
}

async function photoImage(id, small) {
  const size = small ? PHOTO_SMALL : PHOTO_BIG;
  // Known URL: serve its converted file now; the next snapshot refreshes the metadata.
  const known = photoCache.images.get(id);
  if (known) {
    const name = 'press-' + id + '-' + createHash('sha1').update(known).digest('hex').slice(0, 12);
    const cached = await readCachedPhoto(name, size);
    if (cached) return cached;
  }
  // Ask the sources for today's picture, but do not hold the image behind a slow or
  // dropped internet when a converted file is already on disk.
  const loading = pressPhotos();
  let url = photoCache.images.get(id);
  if (!url) {
    let timer = null;
    const waited = await Promise.race([
      loading.then(() => 'done'),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('wait'), PHOTO_META_WAIT_MS);
        if (timer.unref) timer.unref();
      }),
    ]);
    clearTimeout(timer);
    url = photoCache.images.get(id);
    if (!url) {
      const cached = await newestCachedPhoto(id, size);
      if (cached) return cached;
      if (waited === 'wait') await loading;
      url = photoCache.images.get(id);
    }
  }
  if (!url) throw new Error('No picture for ' + id);
  const name = 'press-' + id + '-' + createHash('sha1').update(url).digest('hex').slice(0, 12);
  const cached = await readCachedPhoto(name, size);
  if (cached) return cached;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'HomeHQ/1.0 (home dashboard)' },
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error(url + ' answered ' + res.status);
  const type = res.headers.get('content-type') || '';
  if (!type.startsWith('image/')) throw new Error('That is not an image');
  return shrinkOrOriginal(Buffer.from(await res.arrayBuffer()), type, name, size);
}

// ---------------------------------------------------------------- family photos (Immich)
// A random batch from the whole library. The batch lasts an hour, and the last good
// batch stays in place when Immich is down. The browser never sees the Immich key.
const IMMICH_TTL = 60 * 60 * 1000;
const IMMICH_RETRY_MS = 5 * 60 * 1000;
// A brief network blip at boot should not hide family photos for five minutes.
const IMMICH_FIRST_RETRY_MS = 30 * 1000;
const IMMICH_FETCH_MS = 8000;
const immichCache = { at: 0, retryAt: 0, data: [] };

function immichCount() {
  const wanted = Math.round(Number(family.immich && family.immich.count));
  return Math.min(60, Math.max(2, Number.isFinite(wanted) ? wanted : 20));
}

// Only what the slideshow needs: no path, no owner, no GPS.
function immichShot(asset) {
  if (!asset || !asset.id) return null;
  const exif = asset.exifInfo || {};
  const local = String(asset.localDateTime || '').trim();
  const date = (local || String(asset.fileCreatedAt || '')).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const width = Number(asset.width || exif.exifImageWidth) || 0;
  const height = Number(asset.height || exif.exifImageHeight) || 0;
  const place = [exif.city || exif.state, exif.country].filter(Boolean).join(', ');
  return {
    src: '/api/immich/' + encodeURIComponent(asset.id) + '?v=' +
      encodeURIComponent(String(asset.thumbhash || asset.updatedAt || date)),
    o: height > width ? 'p' : 'l',
    date,
    // localDateTime is the time on the camera, with no zone. fileCreatedAt is UTC,
    // so it would show the wrong hour; use it only when there is no local time.
    takenAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(local) ? local.slice(0, 19) : '',
    place: place || 'Family photo',
  };
}

async function immichPhotos() {
  if (!IMMICH_URL || !IMMICH_KEY) return [];
  if (immichCache.data.length && Date.now() - immichCache.at < IMMICH_TTL) return immichCache.data;
  if (Date.now() < immichCache.retryAt) return immichCache.data;
  try {
    const res = await fetch(IMMICH_URL + '/api/search/random', {
      method: 'POST',
      headers: {
        'x-api-key': IMMICH_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      // No album filter: any picture in the library.
      body: JSON.stringify({ size: immichCount(), type: 'IMAGE', withExif: true }),
      signal: AbortSignal.timeout(IMMICH_FETCH_MS),
    });
    if (!res.ok) throw new Error('answered ' + res.status);
    const body = await res.json();
    const list = Array.isArray(body) ? body : (body && Array.isArray(body.assets) ? body.assets : []);
    const photos = list.map(immichShot).filter(Boolean);
    if (!photos.length) throw new Error('returned no usable pictures');
    immichCache.data = photos;
    immichCache.at = Date.now();
    immichCache.retryAt = 0;
    return photos;
  } catch (error) {
    const kept = immichCache.data.length ? 'keeping the last family photos' : 'no family photos until Immich answers';
    console.warn('[home] Immich: ' + error.message + '; ' + kept + '.');
    immichCache.retryAt = Date.now() + (immichCache.data.length ? IMMICH_RETRY_MS : IMMICH_FIRST_RETRY_MS);
    return immichCache.data;
  }
}

async function immichImage(id, small, version) {
  if (!IMMICH_URL || !IMMICH_KEY) throw new Error('Immich is not set up');
  const size = small ? PHOTO_SMALL : PHOTO_BIG;
  const name = 'immich-' + id + '-' + createHash('sha1').update(String(version)).digest('hex').slice(0, 12);
  const cached = await readCachedPhoto(name, size);
  if (cached) return cached;
  const res = await fetch(IMMICH_URL + '/api/assets/' + encodeURIComponent(id) +
    '/thumbnail?size=preview', {
    headers: { 'x-api-key': IMMICH_KEY },
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error('Immich answered ' + res.status);
  const type = res.headers.get('content-type') || '';
  if (!type.startsWith('image/')) throw new Error('That is not an image');
  return shrinkOrOriginal(Buffer.from(await res.arrayBuffer()), type, name, size);
}

// ---------------------------------------------------------------- Pi-hole
// Pi-hole v6 uses a short-lived session. Keep one per host and log in again when it expires.
const piholeSessions = new Map();

async function piholeLogin(base) {
  const res = await fetch(base + '/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: PIHOLE_PASSWORD }),
    signal: AbortSignal.timeout(FETCH_MS),
  });
  const body = await res.json().catch(() => null);
  const session = body && body.session;
  if (!res.ok || !session || !session.valid || !session.sid) {
    const why = (session && session.message) || ('HTTP ' + res.status);
    const error = new Error('Pi-hole login failed for ' + base + ': ' + why);
    error.code = 'login';
    throw error;
  }
  const validity = Number(session.validity);
  const seconds = Number.isFinite(validity) && validity > 60 ? validity : 300;
  piholeSessions.set(base, {
    sid: session.sid,
    csrf: session.csrf || '',
    expires: Date.now() + (seconds - 30) * 1000,
  });
  return piholeSessions.get(base);
}

async function piholeRequest(base, path, options = {}, retry = true) {
  let session = piholeSessions.get(base);
  if (!session || Date.now() >= session.expires) session = await piholeLogin(base);
  let res;
  try {
    res = await fetch(base + path, {
      ...options,
      headers: {
        'X-FTL-SID': session.sid,
        ...(session.csrf ? { 'X-FTL-CSRF': session.csrf } : {}),
        ...(options.headers || {}),
      },
      signal: AbortSignal.timeout(FETCH_MS),
    });
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') error.code = 'timeout';
    throw error;
  }
  const text = await res.text().catch(() => '');
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch {}
  if (res.status === 401 && retry) {
    piholeSessions.delete(base);
    return piholeRequest(base, path, options, false);
  }
  if (!res.ok) {
    const why = (body && body.error && body.error.message) || ('HTTP ' + res.status);
    const error = new Error('Pi-hole answered ' + res.status + ' for ' + path + ': ' + why);
    error.status = res.status;
    if (res.status === 401) error.code = 'login';
    if (res.status === 403) error.code = 'forbidden';
    throw error;
  }
  return body || {};
}

function piholeBlocking(value) {
  if (value === true || value === 'enabled') return true;
  if (value === false || value === 'disabled') return false;
  return null;
}

function piholeTimer(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function piholeStatusFrom(hosts) {
  const blocking = hosts.every((h) => h.blocking === true) ? true
    : hosts.some((h) => h.blocking === false) ? false : null;
  const paused = hosts.filter((h) => h.blocking === false);
  // Show when the last host comes back. If any host is off without a timer, it will
  // not come back on its own, so do not show a countdown.
  const timer = paused.length && paused.every((h) => h.timer != null)
    ? Math.max(...paused.map((h) => h.timer))
    : null;
  return {
    configured: true,
    blocking,
    timer,
    pauseMinutes: PIHOLE_PAUSE_MIN,
    hosts: hosts.length,
  };
}

async function piholeStatus() {
  if (!PIHOLE_ON) return { configured: false };
  const hosts = await Promise.all(PIHOLE_HOSTS.map(async (base) => {
    const body = await piholeRequest(base, '/api/dns/blocking');
    return { blocking: piholeBlocking(body.blocking), timer: piholeTimer(body.timer) };
  }));
  return piholeStatusFrom(hosts);
}

async function piholeSet(paused) {
  if (!PIHOLE_ON) throw new Error('Pi-hole is not set up');
  const writes = PIHOLE_HOSTS.map(async (base) => {
    const body = await piholeRequest(base, '/api/dns/blocking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        blocking: !paused,
        timer: paused ? PIHOLE_PAUSE_MIN * 60 : null,
      }),
    });
    const state = piholeBlocking(body.blocking);
    return { blocking: state === null ? !paused : state, timer: piholeTimer(body.timer) };
  });
  const results = await Promise.allSettled(writes);
  const failed = results.filter((r) => r.status === 'rejected');
  if (!failed.length) return piholeStatusFrom(results.map((r) => r.value));
  // All or nothing: a half-paused network still blocks ads on the other host.
  if (paused) {
    const rollback = await Promise.allSettled(PIHOLE_HOSTS.map((base) => piholeRequest(base, '/api/dns/blocking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocking: true, timer: null }),
    })));
    rollback.filter((r) => r.status === 'rejected').forEach((r) => {
      console.warn('[home] Pi-hole rollback: ' + r.reason.message);
    });
  }
  throw failed[0].reason;
}

function piholeErrorText(error) {
  if (error && error.code === 'login') return 'Pi-hole login failed. Check PIHOLE_PASSWORD.';
  if (error && error.code === 'forbidden') return 'Pi-hole refused the change. Enable app_sudo for the app password.';
  if (error && (error.code === 'timeout' || error.name === 'TimeoutError')) return 'Pi-hole did not answer in time.';
  return 'Pi-hole did not answer.';
}

function calendarConfig() {
  return Array.isArray(family.calendars) ? family.calendars.filter((c) => c && c.entity_id) : [];
}

// The meal planner calendar feeds the Today dinner card. family.meal_calendar can name
// another calendar entity; otherwise use the standard Meals calendar.
function mealCalendarConfig() {
  const calendars = calendarConfig();
  const wanted = String(family.meal_calendar || '').trim();
  if (wanted) {
    const named = calendars.find((c) => c.entity_id === wanted);
    if (named) return named;
  }
  return calendars.find((c) => c.entity_id === 'calendar.meal_planner') ||
    calendars.find((c) => /meal|dinner/i.test(String(c.name || '') + ' ' + c.entity_id)) || null;
}

function buildDinner(events, timeZone) {
  const calendar = mealCalendarConfig();
  const p = dayParts(new Date(), timeZone);
  const date = p.y + '-' + pad2(p.m) + '-' + pad2(p.d);
  if (!calendar) {
    return { configured: false, date, meal: '', rawTitle: '', allDay: false, time: '', calendarColor: '' };
  }
  const meta = calendarMeta(calendar);
  const start = +new Date(addDays(new Date(), timeZone, 0));
  const end = +new Date(addDays(new Date(), timeZone, 1));
  const today = events
    .filter((e) => e.calendar === calendar.entity_id && +new Date(e.start) < end && +new Date(e.end) > start)
    .sort((a, b) => +new Date(a.start) - +new Date(b.start) || (a.allDay === b.allDay ? 0 : a.allDay ? -1 : 1));
  const dinners = today.filter((e) => /^\s*(dinner|supper)\b/i.test(e.title || ''));
  const pick = dinners[0] || today[0] || null;
  const rawTitle = pick ? String(pick.title || '').trim() : '';
  const meal = rawTitle.replace(/^\s*(dinner|supper)\s*[:\-–—]\s*/i, '').trim() || rawTitle;
  return {
    configured: true,
    calendar: calendar.entity_id,
    calendarName: meta.name,
    calendarColor: meta.color,
    date,
    meal,
    rawTitle,
    allDay: pick ? !!pick.allDay : false,
    time: pick && !pick.allDay ? pick.start : '',
  };
}

function calendarRange(timeZone) {
  const now = new Date();
  return {
    start: dayStart(now, timeZone),
    end: addDays(now, timeZone, 62),
    key: dayStart(now, timeZone),
  };
}

function sortEvents(events) {
  return events.slice().sort((a, b) => +new Date(a.start) - +new Date(b.start));
}

function currentTimeZone() {
  return (slowCache.data && slowCache.data.timeZone) || push.timeZone || 'America/New_York';
}

function calendarEventsFromMap() {
  return sortEvents(Array.from(calendarCache.byCalendar.values()).flat());
}

async function ensureCalendarEvents(people, timeZone, force) {
  const calendars = calendarConfig();
  if (!calendars.length) {
    calendarCache.byCalendar = new Map();
    calendarCache.events = [];
    calendarCache.restAt = Date.now();
    calendarCache.rangeStart = '';
    return calendarCache.events;
  }
  const range = calendarRange(timeZone);
  if (calendarCache.rangeStart && calendarCache.rangeStart !== range.key) force = true;
  if (!force) {
    const allSubscribed = calendars.every((c) => calendarCache.liveBySub.has(c.entity_id));
    if (push.enabled && push.state === 'connected' && allSubscribed) return calendarCache.events;
    const ttl = push.enabled && push.state === 'connected' ? CALENDAR_TTL_MS : CACHE_MS;
    if (calendarCache.restAt && Date.now() - calendarCache.restAt < ttl && calendarCache.rangeStart === range.key) {
      return calendarCache.events;
    }
  }
  if (calendarCache.loading) return calendarCache.loading;
  const versions = new Map(calendars.map((c) => [c.entity_id, calendarCache.subVersion.get(c.entity_id) || 0]));
  let p;
  p = buildEvents(calendars, people, timeZone).then((results) => {
    const grouped = new Map(calendars.map((c) => [c.entity_id, []]));
    const failed = new Set();
    results.forEach((result) => {
      if (result.failed) failed.add(result.calendar);
      else grouped.set(result.calendar, result.events);
    });
    const configured = new Set(calendars.map((c) => c.entity_id));
    for (const id of Array.from(calendarCache.byCalendar.keys())) {
      if (!configured.has(id)) calendarCache.byCalendar.delete(id);
    }
    for (const calendar of calendars) {
      const id = calendar.entity_id;
      // A subscription event can arrive while the REST fetch is in flight. Keep it.
      if ((calendarCache.subVersion.get(id) || 0) !== versions.get(id)) continue;
      // A failed fetch keeps the last good list instead of clearing the calendar.
      if (failed.has(id)) continue;
      calendarCache.byCalendar.set(id, grouped.get(id) || []);
    }
    calendarCache.events = calendarEventsFromMap();
    calendarCache.restAt = Date.now();
    calendarCache.rangeStart = range.key;
    return calendarCache.events;
  }).finally(() => {
    if (calendarCache.loading === p) calendarCache.loading = null;
  });
  calendarCache.loading = p;
  return p;
}

function applyCalendarSubscription(entityId, rawEvents) {
  const calendar = calendarConfig().find((c) => c.entity_id === entityId);
  if (!calendar) return;
  push.lastEventAt = Date.now();
  const previous = calendarCache.byCalendar.get(entityId) || [];
  if (!Array.isArray(rawEvents)) {
    // Home Assistant sends null when the calendar cannot read its events.
    // Keep the last good list and check by REST instead of clearing the calendar.
    console.warn('[home] Calendar ' + entityId + ' update failed; keeping the last good events.');
    if (previous.length) scheduleCalendarRefresh();
    return;
  }
  const timeZone = currentTimeZone();
  const people = buildPeople(statesArray());
  const meta = calendarMeta(calendar);
  const list = rawEvents
    .map((event, index) => normalizeEvent(event, calendar, people, index, timeZone, meta))
    .filter(Boolean);
  if (!list.length && previous.length) {
    // An empty update can come from a temporary fetch error; verify by REST
    // before clearing events that were just on screen.
    scheduleCalendarRefresh();
    return;
  }
  calendarCache.subVersion.set(entityId, (calendarCache.subVersion.get(entityId) || 0) + 1);
  const before = JSON.stringify(previous);
  const after = JSON.stringify(list);
  calendarCache.byCalendar.set(entityId, list);
  calendarCache.liveBySub.add(entityId);
  if (!calendarCache.rangeStart) calendarCache.rangeStart = calendarRange(timeZone).key;
  if (before === after) return;
  calendarCache.events = calendarEventsFromMap();
  queuePushRefresh(['events']);
}

function ensureCalendarRange() {
  if (!push.enabled || !HA_TOKEN) return;
  if (!calendarConfig().length) return;
  const range = calendarRange(currentTimeZone());
  if (calendarCache.rangeStart && calendarCache.rangeStart !== range.key && push.ws && push.state === 'connected') {
    resubscribeCalendars();
  }
}

function calendarsPushCurrent() {
  if (!push.enabled || push.state !== 'connected') return false;
  const calendars = calendarConfig();
  return calendars.length > 0 && calendars.every((c) => calendarCache.liveBySub.has(c.entity_id));
}

async function refreshCalendarsREST() {
  // Background calendar refreshes only run while a screen is listening.
  if (!push.clients.size) {
    calendarNeedsRefresh = true;
    return;
  }
  const calendars = calendarConfig();
  if (!calendars.length || !HA_TOKEN) return;
  const timeZone = currentTimeZone();
  const people = buildPeople(statesArray());
  const before = JSON.stringify(calendarCache.events);
  try {
    const events = await ensureCalendarEvents(people, timeZone, true);
    if (JSON.stringify(events) !== before && push.enabled && cache.data) queuePushRefresh(['events']);
  } catch (error) {
    console.warn('[home] Calendar refresh: ' + error.message);
  }
}

function scheduleCalendarRefresh() {
  if (!push.enabled) return;
  if (!push.clients.size) {
    calendarNeedsRefresh = true;
    return;
  }
  if (calendarRefreshTimer) clearTimeout(calendarRefreshTimer);
  calendarRefreshTimer = setTimeout(() => {
    calendarRefreshTimer = null;
    refreshCalendarsREST();
  }, PUSH_DEBOUNCE_MS);
  if (calendarRefreshTimer.unref) calendarRefreshTimer.unref();
}

// Photo metadata comes from NASA, Wikipedia and Immich. A slow or down photo host
// must not hold the snapshot, so it refreshes in the background; the snapshot serves
// the last good pictures and updates when new ones arrive.
const photoRefresh = { loading: null };

function currentPhotos() {
  return photoCache.data.concat(immichCache.data);
}

function samePhotos(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((photo, i) => {
    const other = b[i];
    return photo && other && photo.src === other.src && photo.title === other.title && photo.date === other.date;
  });
}

// Copy new pictures onto the slow data and cached snapshot so a cache hit and
// /api/health show them at once, bump the snapshot revision, and tell live streams.
function publishPhotos() {
  if (!slowCache.data) return false;
  const photos = currentPhotos();
  if (!samePhotos(slowCache.data.photos, photos)) slowCache.data.photos = photos;
  if (!cache.data || samePhotos(cache.data.photos, photos)) return false;
  cache.data.photos = photos;
  cache.at = Date.now();
  stampSnapshot(cache.data);
  broadcastSnapshot(['photos'], cache.data);
  return true;
}

function schedulePhotoRefresh() {
  if (photoRefresh.loading) return photoRefresh.loading;
  let p;
  p = Promise.all([pressPhotos(), immichPhotos()]).then(() => {
    publishPhotos();
  }).catch((error) => {
    console.warn('[home] Photo refresh: ' + error.message);
  }).finally(() => {
    if (photoRefresh.loading === p) photoRefresh.loading = null;
  });
  photoRefresh.loading = p;
  return p;
}

// A photo refresh can finish while a snapshot is being built. Apply the completed
// photo list to the fresh snapshot before it is returned or broadcast. This reads
// slowCache.data, not the live caches, so a half-finished refresh is never published.
function syncCachedPhotos(snapshotData, announce) {
  if (!slowCache.data) return false;
  const photos = slowCache.data.photos;
  if (!snapshotData || samePhotos(snapshotData.photos, photos)) return false;
  snapshotData.photos = photos;
  stampSnapshot(snapshotData);
  cache.at = Date.now();
  if (announce) broadcastSnapshot(['photos'], snapshotData);
  return true;
}

// Fetch only the slow fields whose own TTL has expired. A failed field keeps its last
// good value and is retried on the next 5-minute check. The music button uses the
// service list to tell Spotcast from the Spotify integration, so it stays exact.
async function loadSlowData(force) {
  const weatherId = family.weather_entity || 'weather.home';
  const old = slowCache.data;
  const fetchedAt = slowCache.fetchedAt;
  const now = Date.now();
  const all = force || !old;
  const due = (at, ttl) => all || now - at >= ttl;
  const want = {
    config: due(fetchedAt.config, SLOW_LONG_TTL_MS),
    services: due(fetchedAt.services, SLOW_LONG_TTL_MS),
    forecast: due(fetchedAt.forecast, FORECAST_TTL_MS),
    areas: due(fetchedAt.areas, SLOW_LONG_TTL_MS),
  };
  if (!want.config && !want.services && !want.forecast && !want.areas) return { refreshed: false, data: old };

  const [config, services, forecasts, areas] = await Promise.all([
    want.config
      ? ha('/api/config').then((value) => {
        fetchedAt.config = Date.now();
        return (value && value.time_zone) || 'America/New_York';
      }).catch((error) => {
        console.warn('[home] Slow data config: ' + error.message + '; keeping the last time zone.');
        return undefined;
      })
      : undefined,
    want.services
      ? ha('/api/services').then((value) => {
        fetchedAt.services = Date.now();
        return Array.isArray(value) ? value : [];
      }).catch((error) => {
        console.warn('[home] Music services: ' + error.message);
        return undefined;
      })
      : undefined,
    want.forecast
      ? fetchForecasts(weatherId).then((value) => {
        if (value) fetchedAt.forecast = Date.now();
        return value;
      })
      : undefined,
    want.areas
      ? fetchAreas().then((value) => {
        if (value) fetchedAt.areas = Date.now();
        return value;
      })
      : undefined,
  ]);

  const timeZone = config !== undefined ? config : (old ? old.timeZone : 'America/New_York');
  push.timeZone = timeZone;
  const fallbackForecasts = { hourly: old ? old.hourly : [], daily: old ? old.daily : [] };
  return {
    refreshed: true,
    data: {
      timeZone,
      services: services !== undefined ? services : (old ? old.services : []),
      photos: currentPhotos(),
      hourly: (forecasts || fallbackForecasts).hourly,
      daily: (forecasts || fallbackForecasts).daily,
      areas: areas || (old ? old.areas : new Map()),
    },
  };
}

function ensureSlow(force) {
  if (!force && slowCache.data && Date.now() - slowCache.at < SLOW_TTL_MS) return Promise.resolve(slowCache.data);
  if (slowCache.loading) return slowCache.loading;
  let p;
  p = loadSlowData(force).then((result) => {
    if (result.refreshed) slowCache.data = result.data;
    slowCache.at = Date.now();
    schedulePhotoRefresh();
    return slowCache.data;
  }).catch((error) => {
    if (slowCache.data) {
      console.warn('[home] Slow data refresh: ' + error.message + '; keeping the last values.');
      slowCache.at = Date.now();
      schedulePhotoRefresh();
      return slowCache.data;
    }
    throw error;
  }).finally(() => {
    if (slowCache.loading === p) slowCache.loading = null;
  });
  slowCache.loading = p;
  return p;
}

function statesArray() {
  return Array.from(push.shadow.values());
}

// The shadow is only safe for snapshot polls when THIS WebSocket connection has
// completed its initial state sync and its state_changed subscription succeeded.
function shadowSnapshotReady() {
  return push.enabled && push.state === 'connected' && push.stateSyncOk && push.stateSubOk;
}

// While push keeps a list current, poll Home Assistant only as a slow safety net.
// Without a healthy matching subscription (or with push off), use the short default.
function shoppingReadThrottle() {
  return push.enabled && push.state === 'connected' && push.stateSyncOk && push.shoppingSubOk
    ? LIST_PUSH_FALLBACK_MS : undefined;
}

function choresReadThrottle() {
  return push.enabled && push.state === 'connected' && push.stateSyncOk && push.stateSubOk
    ? LIST_PUSH_FALLBACK_MS : undefined;
}

// Read one list: force it when events were skipped while no screen was connected,
// otherwise use the push-aware throttle.
function readShoppingList() {
  if (shoppingNeedsRefresh) {
    shoppingNeedsRefresh = false;
    return shopping.refresh({ force: true });
  }
  return shopping.refreshRead({ throttleMs: shoppingReadThrottle() });
}

function readChoresList() {
  if (choresNeedsRefresh) {
    choresNeedsRefresh = false;
    return chores.refresh({ force: true });
  }
  return chores.refreshRead({ throttleMs: choresReadThrottle() });
}

function refreshListReads() {
  return Promise.all([
    readShoppingList().catch(shopping.noteError),
    readChoresList().catch(chores.noteError),
  ]);
}

function setShadowStates(states, sinceSeq) {
  let changed = false;
  if (sinceSeq == null) {
    const next = new Map((states || []).map((s) => [s.entity_id, s]));
    if (next.size !== push.shadow.size) changed = true;
    else {
      for (const [id, state] of next) {
        if (JSON.stringify(push.shadow.get(id)) !== JSON.stringify(state)) { changed = true; break; }
      }
    }
    push.shadow = next;
  } else {
    const fresh = new Set();
    (states || []).forEach((state) => {
      fresh.add(state.entity_id);
      // Keep a WebSocket event that arrived while the REST fetch was in flight.
      if ((push.entitySeq.get(state.entity_id) || 0) > sinceSeq) return;
      if (JSON.stringify(push.shadow.get(state.entity_id)) !== JSON.stringify(state)) changed = true;
      push.shadow.set(state.entity_id, state);
    });
    for (const id of Array.from(push.shadow.keys())) {
      if (fresh.has(id)) continue;
      if ((push.entitySeq.get(id) || 0) > sinceSeq) continue;
      push.shadow.delete(id);
      changed = true;
    }
  }
  push.statesReady = true;
  push.lastSyncAt = Date.now();
  return changed;
}

function assembleSnapshot(states, slow, events) {
  const timeZone = slow.timeZone;
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  const people = buildPeople(states);
  const weatherId = family.weather_entity || 'weather.home';
  const control = buildDevices(states, slow.areas);
  const alarm = buildAlarm(states);
  return {
    source: 'live',
    updated: new Date().toISOString(),
    timezone: timeZone,
    people,
    events,
    weather: buildWeather(byId.get(weatherId), slow.hourly, slow.daily, timeZone),
    home: buildHome(control.devices),
    control,
    alarm,
    house: buildHouse(states, control.devices, alarm),
    homeRoutines: buildHomeRoutines(states),
    napTimer: buildNapTimer(states),
    safety: buildSafety(states),
    frontDoor: buildFrontDoor(states),
    cameras: buildCameras(states),
    media: buildMedia(states),
    mediaPlayers: buildMediaPlayers(states),
    chores: chores.view(),
    dinner: buildDinner(events, timeZone),
    shopping: shopping.view(),
    music: musicView(buildMusic(states, slow.services)),
    photos: slow.photos,
  };
}

async function buildRestSnapshot() {
  const seq = push.eventSeq;
  const [states, slow] = await Promise.all([ha('/api/states'), ensureSlow(false)]);
  setShadowStates(states, seq);
  const current = statesArray();
  const events = await ensureCalendarEvents(buildPeople(current), slow.timeZone);
  await refreshListReads();
  return assembleSnapshot(statesArray(), slow, events);
}

async function buildShadowSnapshot() {
  const seq = push.eventSeq;
  const slow = await ensureSlow(false);
  const events = await ensureCalendarEvents(buildPeople(statesArray()), slow.timeZone);
  await refreshListReads();
  // The connection or subscription can fail while we wait. Use REST in that case
  // so the snapshot never relies on a shadow that stopped updating.
  if (!shadowSnapshotReady()) return buildRestSnapshot();
  if (push.eventSeq !== seq) {
    // A push event updated the shadow while we waited. Build the event view from
    // the newer people states before assembling.
    const fresh = await ensureCalendarEvents(buildPeople(statesArray()), slow.timeZone);
    return assembleSnapshot(statesArray(), slow, fresh);
  }
  return assembleSnapshot(statesArray(), slow, events);
}

async function buildSnapshot() {
  if (!HA_TOKEN) throw new Error('HA_TOKEN is not set in dashboard/.env');
  return shadowSnapshotReady() ? buildShadowSnapshot() : buildRestSnapshot();
}

async function buildPushSnapshot() {
  // Slow safety-net read if a push update has not refreshed the lists for a while.
  // Do not await it here: a slow todo endpoint must not hold the snapshot broadcast.
  refreshListReads();
  const states = statesArray();
  let slow = slowCache.data;
  if (!slow) slow = await ensureSlow(false);
  else if (Date.now() - slowCache.at >= SLOW_TTL_MS && !slowCache.loading) {
    ensureSlow(false).catch((error) => console.warn('[home] Slow refresh: ' + error.message));
  }
  const events = await ensureCalendarEvents(buildPeople(states), slow.timeZone);
  return assembleSnapshot(states, slow, events);
}

async function snapshot() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  let data = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const gen = cache.gen;
    data = await buildSnapshot();
    // A control call can invalidate the cache while this snapshot is in flight.
    // Build once more when that happens, instead of returning the older state.
    if (gen !== cache.gen) continue;
    cache.data = stampSnapshot(data);
    cache.at = Date.now();
    syncCachedPhotos(cache.data, true);
    return cache.data;
  }
  return stampSnapshot(data);
}

// ---------------------------------------------------------------- Home Assistant push
// One WebSocket from this server to Home Assistant. Relevant state changes update the
// in-memory state map and mark the snapshot dirty. A short debounce merges bursts.
function watchedSections(entityId) {
  if (!entityId) return [];
  if (push.sections.has(entityId)) return push.sections.get(entityId);
  const cfg = homeConfig();
  const sections = [];
  const add = (name) => { if (sections.indexOf(name) < 0) sections.push(name); };
  if (/^light\./i.test(entityId)) { add('control'); add('home'); add('house'); }
  if (/^lock\./i.test(entityId)) { add('control'); add('home'); add('house'); }
  if (/^fan\./i.test(entityId)) { add('control'); add('home'); }
  if (/^switch\./i.test(entityId)) {
    if (cfg.lightSwitches.some((x) => x.entity_id === entityId) || cfg.fanSwitches.some((x) => x.entity_id === entityId)) {
      add('control'); add('home');
    }
    if (cfg.frontDoor.chime === entityId) add('frontDoor');
  }
  if (entityId === cfg.alarmEntity) { add('alarm'); add('house'); }
  if (cfg.safety.leaks.some((x) => x.entity_id === entityId) || entityId === cfg.safety.smoke) add('safety');
  if (cfg.doors.some((x) => x.entity_id === entityId)) add('house');
  if (entityId === cfg.frontDoor.camera || entityId === cfg.frontDoor.lastActivity ||
      entityId === cfg.frontDoor.battery || entityId === cfg.frontDoor.chime ||
      entityId === cfg.frontDoor.doorbell) add('frontDoor');
  if (entityId === cfg.napTimer || entityId === cfg.napScript) add('napTimer');
  if (cfg.routines.some((x) => x.script === entityId)) add('homeRoutines');
  if (chores.matches(entityId)) add('chores');
  if (entityId === (family.weather_entity || 'weather.home')) add('weather');
  if (allowedMediaIds().includes(entityId) || mediaPlayersConfig().some((x) => x.remote === entityId)) {
    add('media'); add('mediaPlayers');
  }
  const music = musicConfig();
  if (entityId === music.speakerEntity || (music.spotifyEntity && entityId === music.spotifyEntity) || /^media_player\.spotify_/i.test(entityId)) add('music');
  if (/^camera\./i.test(entityId)) { add('cameras'); add('frontDoor'); }
  const people = Array.isArray(family.people) && family.people.length
    ? family.people.map((p) => p && p.entity_id).filter(Boolean)
    : null;
  if ((people && people.includes(entityId)) || (!people && /^person\./i.test(entityId))) add('people');
  push.sections.set(entityId, sections);
  return sections;
}

function clearIdlePushWork() {
  push.changed.clear();
  push.dirty = false;
  if (push.timer) {
    clearTimeout(push.timer);
    push.timer = null;
  }
}

function queuePushRefresh(changed, delay) {
  if (!push.enabled) return;
  // No live client, no background rebuild. Clear the sections so they cannot leak
  // into the first broadcast when a screen connects again.
  if (!push.clients.size) {
    if (cache.data) cache.at = 0;
    clearIdlePushWork();
    return;
  }
  (changed || []).forEach((section) => push.changed.add(section));
  if (push.rebuilding) { push.dirty = true; return; }
  if (push.timer) clearTimeout(push.timer);
  push.timer = setTimeout(() => {
    push.timer = null;
    runPushRefresh();
  }, delay == null ? PUSH_DEBOUNCE_MS : delay);
  if (push.timer.unref) push.timer.unref();
}

function sendStreamEvent(name, payload) {
  if (!push.clients.size) return;
  const note = 'event: ' + name + '\ndata: ' + JSON.stringify(payload) + '\n\n';
  push.clients.forEach((res) => {
    try { res.write(note); } catch (error) { push.clients.delete(res); }
  });
}

function pushStreamStatus() {
  return { push: push.state, pushReady: shadowSnapshotReady() };
}

// Tell open streams when Home Assistant push becomes healthy or fails, so the frame
// can slow its fallback poll only while push updates are flowing.
function sendPushStatus() {
  const status = pushStreamStatus();
  const key = status.push + '|' + status.pushReady;
  if (key === lastPushStatus) return;
  lastPushStatus = key;
  if (!push.clients.size) return;
  sendStreamEvent('status', status);
}

function broadcastSnapshot(changed, snapshotData) {
  sendStreamEvent('snapshot', {
    revision: snapshotData.revision,
    updated: snapshotData.updated,
    changed: changed || [],
  });
}

function isFreshDoorbellTime(value, now) {
  const at = Date.parse(value);
  return Number.isFinite(at) && Math.abs(now - at) <= DOORBELL_FRESH_MS;
}

// A doorbell press is a state change to a fresh ISO timestamp on the Ring ding event
// entity or a fresh "ding" on the front-door last-activity sensor.
// Ignore old restored timestamps, unchanged states, recovery of an old press, and non-ring events.
function doorbellPressFromChange(data, now) {
  if (!data || !data.entity_id) return null;
  const next = data.new_state;
  const old = data.old_state;
  if (!next || !next.state || next.state === 'unknown' || next.state === 'unavailable') return null;
  if (old && old.state === next.state) return null;
  const press = doorbellSignal(data.entity_id, next);
  if (!press) return null;
  if (!isFreshDoorbellTime(press.pressed_at, now) && !isFreshDoorbellTime(next.last_changed, now)) return null;
  // A stale ding that comes back when an entity recovers is not a new press.
  if (old && (old.state === 'unavailable' || old.state === 'unknown') && !isFreshDoorbellTime(press.pressed_at, now)) return null;
  return press;
}

function broadcastDoorbell(press) {
  const cfg = homeConfig();
  const cameraId = cfg.frontDoor.camera;
  const camera = push.shadow.get(cameraId);
  sendStreamEvent('doorbell', {
    entity_id: press.entity_id,
    pressed_at: press.pressed_at,
    detected_at: press.detected_at,
    at: new Date().toISOString(),
    windowMs: DOORBELL_FRESH_MS,
    camera: {
      id: cameraId,
      available: isCameraAvailable(camera),
    },
  });
}

async function runPushRefresh() {
  if (!push.enabled || push.rebuilding) {
    if (push.rebuilding) push.dirty = true;
    return;
  }
  if (!push.clients.size) {
    clearIdlePushWork();
    return;
  }
  if (!cache.data || !push.statesReady) {
    push.changed.clear();
    return;
  }
  push.rebuilding = true;
  const changed = Array.from(push.changed);
  push.changed.clear();
  const gen = cache.gen;
  try {
    const data = await buildPushSnapshot();
    // An action can clear the cache while this build runs. Do not cache old state;
    // the action's own refresh or the next event builds a fresh snapshot.
    if (gen !== cache.gen || !cache.data) return;
    if (sameSnapshotContent(cache.data, data)) {
      // A noisy entity changed an attribute the dashboard does not show. Keep the old
      // snapshot and revision so screens do not reload for nothing.
      cache.at = Date.now();
      return;
    }
    cache.data = stampSnapshot(data);
    cache.at = Date.now();
    cache.gen++;
    syncCachedPhotos(cache.data, false);
    broadcastSnapshot(changed, cache.data);
  } catch (error) {
    console.warn('[home] Push snapshot: ' + error.message);
  } finally {
    push.rebuilding = false;
    if (push.dirty) {
      push.dirty = false;
      queuePushRefresh([], 0);
    }
  }
}

function nextWsId() {
  wsSeq += 1;
  return wsSeq;
}

function sendWs(socket, message) {
  if (!socket || socket.readyState !== 1) return false;
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch (error) {
    return false;
  }
}

function wsText(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return String(data);
}

// Cast and music integrations emit media_position / duration attribute updates several
// times a second while playing. The snapshot does not show those fields; only queue a
// rebuild when a field the dashboard renders changed.
const MEDIA_SNAPSHOT_ATTRS = [
  'friendly_name', 'media_title', 'media_artist', 'media_series_title', 'app_name',
  'source', 'source_list', 'entity_picture', 'volume_level', 'is_volume_muted',
  'supported_features',
];

function mediaStateAffectsSnapshot(oldState, newState) {
  if (!oldState || !newState) return true;
  if (oldState.state !== newState.state) return true;
  const before = oldState.attributes || {};
  const after = newState.attributes || {};
  for (const key of MEDIA_SNAPSHOT_ATTRS) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) return true;
  }
  return false;
}

function onHaStateChanged(entityId, newState, oldState) {
  if (!entityId) return;
  push.lastEventAt = Date.now();
  push.eventSeq += 1;
  push.entitySeq.set(entityId, push.eventSeq);
  if (newState) push.shadow.set(entityId, newState);
  else push.shadow.delete(entityId);
  // An event with no screen connected still updates the shadow. Expire the old
  // snapshot cache (but keep cache.data for /api/health) so the next request rebuilds.
  if (!push.clients.size && cache.data) cache.at = 0;
  if (!push.statesReady) return;
  if (/^calendar\./i.test(entityId) && calendarConfig().some((c) => c.entity_id === entityId)) {
    // A calendar event subscription handles this when it works. Without one, refresh by REST.
    if (!calendarCache.liveBySub.has(entityId)) scheduleCalendarRefresh();
    return;
  }
  if (chores.matches(entityId)) {
    if (push.clients.size) chores.queueRefresh();
    else choresNeedsRefresh = true;
  }
  const sections = watchedSections(entityId);
  if (sections.length) {
    if (/^media_player\./i.test(entityId) && !mediaStateAffectsSnapshot(oldState, newState)) return;
    queuePushRefresh(sections);
  }
}

function handleStateEvent(event) {
  if (!event || event.event_type !== 'state_changed') return;
  const data = event.data || {};
  onHaStateChanged(data.entity_id, data.new_state, data.old_state);
  const press = doorbellPressFromChange(data, Date.now());
  if (!press) {
    // Keep an ignored old or restored press out of the snapshot fallback too. Do not mark
    // an unchanged state: an attribute-only update must keep an accepted press in the snapshot.
    const next = data.new_state;
    const changed = next && next.state && (!data.old_state || data.old_state.state !== next.state);
    if (changed && doorbellSignal(data.entity_id, next, false)) {
      push.ignoredDoorbell.set(data.entity_id, doorbellStateKey(next));
    }
    return;
  }
  push.ignoredDoorbell.delete(data.entity_id);
  // The Ring event entity and activity sensor can report the same press. Send it once.
  const pressSec = Math.floor(Date.parse(press.pressed_at) / 1000);
  if (pressSec === push.lastDoorbellPressSec) return;
  push.lastDoorbellPressSec = pressSec;
  broadcastDoorbell(press);
}

async function subscribeCalendars(socket) {
  const calendars = calendarConfig();
  if (!calendars.length || push.calendarWsUnsupported) return;
  let timeZone = push.timeZone || (slowCache.data && slowCache.data.timeZone) || '';
  if (!timeZone) {
    try {
      const config = await ha('/api/config');
      if (push.ws !== socket) return;
      timeZone = (config && config.time_zone) || 'America/New_York';
      push.timeZone = timeZone;
    } catch (error) {
      timeZone = 'America/New_York';
    }
  }
  const range = calendarRange(timeZone);
  calendars.forEach((calendar) => {
    if (push.ws !== socket || push.calendarWsUnsupported) return;
    const id = nextWsId();
    calendarSubs.set(id, { entity_id: calendar.entity_id, active: false });
    sendWs(socket, {
      id,
      type: 'calendar/event/subscribe',
      entity_id: calendar.entity_id,
      start: range.start,
      end: range.end,
    });
  });
}

function resubscribeCalendars() {
  if (!push.ws || push.state !== 'connected') return;
  const socket = push.ws;
  calendarSubs.forEach((sub, id) => {
    sendWs(socket, { id: nextWsId(), type: 'unsubscribe_events', subscription: id });
  });
  calendarSubs.clear();
  calendarCache.liveBySub.clear();
  subscribeCalendars(socket).catch((error) => console.warn('[home] Calendar resubscribe: ' + error.message));
}

async function onPushReady(socket) {
  const seq = push.eventSeq;
  try {
    const states = await ha('/api/states');
    if (push.ws !== socket) return;
    setShadowStates(states, seq);
    push.stateSyncOk = true;
  } catch (error) {
    if (push.ws === socket) {
      push.lastError = 'State sync failed: ' + error.message;
      console.warn('[home] Push state sync: ' + error.message);
    }
  }
  if (push.ws !== socket) return;
  sendPushStatus();
  await subscribeCalendars(socket);
  if (push.ws !== socket) return;
  if (push.clients.size) {
    shoppingNeedsRefresh = true;
    choresNeedsRefresh = true;
    refreshListReads();
  }
  if (cache.data) queuePushRefresh(['sync'], 0);
}

// A missed WebSocket event (subscription glitch, network stall) would leave the shadow
// stale forever. Re-read states on a slow cadence and refresh clients if anything moved.
async function resyncShadowStates() {
  if (!shadowSnapshotReady() || stateResyncRunning) return;
  const socket = push.ws;
  stateResyncRunning = true;
  try {
    const seq = push.eventSeq;
    const states = await ha('/api/states');
    if (push.ws !== socket || !shadowSnapshotReady()) return;
    if (setShadowStates(states, seq) && cache.data) queuePushRefresh(['sync'], 0);
  } catch (error) {
    if (push.ws === socket) console.warn('[home] State resync: ' + error.message);
  } finally {
    stateResyncRunning = false;
  }
}

// Nothing is watching while no event-stream client is connected. On the first client,
// refresh what was skipped and announce a new snapshot revision right away.
function wakePushClients() {
  if (!push.clients.size || !push.enabled) return;
  if (HA_TOKEN) refreshListReads();
  ensureCalendarRange();
  if (calendarNeedsRefresh) {
    calendarNeedsRefresh = false;
    refreshCalendarsREST();
  }
  if (shadowSnapshotReady() && Date.now() - push.lastSyncAt >= STATE_RESYNC_MS) {
    resyncShadowStates();
  }
  if (cache.data) {
    queuePushRefresh(['sync'], 0);
    return;
  }
  // No cached snapshot yet: build one so connected clients get a revision to load.
  snapshot().then((data) => {
    if (data && cache.data && push.clients.size) broadcastSnapshot(['sync'], cache.data);
  }).catch((error) => console.warn('[home] First snapshot after idle: ' + error.message));
}

function handleWsMessage(socket, msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'auth_required') {
    sendWs(socket, { type: 'auth', access_token: HA_TOKEN });
    return;
  }
  if (msg.type === 'auth_ok') {
    push.state = 'connected';
    push.reconnectIndex = 0;
    push.authFailed = false;
    push.calendarWsUnsupported = false;
    push.lastConnectedAt = Date.now();
    push.lastError = '';
    // A new WebSocket must complete its own sync and state subscription first.
    push.statesReady = false;
    push.stateSyncOk = false;
    push.stateSubOk = false;
    push.shoppingSubOk = false;
    stateSubId = nextWsId();
    sendWs(socket, { id: stateSubId, type: 'subscribe_events', event_type: 'state_changed' });
    shoppingSubId = nextWsId();
    sendWs(socket, { id: shoppingSubId, type: 'subscribe_events', event_type: 'shopping_list_updated' });
    sendPushStatus();
    onPushReady(socket).catch((error) => console.warn('[home] Push ready: ' + error.message));
    return;
  }
  if (msg.type === 'auth_invalid') {
    push.authFailed = true;
    push.lastError = 'Home Assistant rejected the HA token for push.';
    if (!push.authWarned) {
      push.authWarned = true;
      console.warn('[home] Push login failed: Home Assistant rejected the HA token. Using snapshots only.');
    }
    try { socket.close(); } catch (error) {}
    return;
  }
  if (msg.type === 'ping') {
    sendWs(socket, { id: msg.id, type: 'pong' });
    return;
  }
  if (msg.type === 'result') {
    if (msg.id === stateSubId) {
      if (!msg.success) {
        push.lastError = 'State subscription failed.';
        console.warn('[home] Push state subscription failed: ' + (msg.error && msg.error.message ? msg.error.message : 'unknown error'));
      }
      push.stateSubOk = !!msg.success;
      sendPushStatus();
      return;
    }
    if (msg.id === shoppingSubId) {
      if (msg.success) {
        push.shoppingSubOk = true;
      } else {
        push.shoppingSubOk = false;
        console.warn('[home] Shopping list push unavailable: ' +
          (msg.error && msg.error.message ? msg.error.message : 'unknown error') + '. Using polling.');
      }
      return;
    }
    const sub = calendarSubs.get(msg.id);
    if (!sub) return;
    if (msg.success) {
      sub.active = true;
      return;
    }
    calendarSubs.delete(msg.id);
    if (msg.error && msg.error.code === 'unknown_command') push.calendarWsUnsupported = true;
    if (!push.calendarWarned) {
      push.calendarWarned = true;
      console.warn('[home] Calendar push subscriptions unavailable: ' +
        (msg.error && msg.error.message ? msg.error.message : 'unknown error') + '. Using REST calendar refresh.');
    }
    return;
  }
  if (msg.type === 'event') {
    if (msg.id === stateSubId) {
      handleStateEvent(msg.event);
      return;
    }
    if (msg.id === shoppingSubId) {
      onHaShoppingEvent();
      return;
    }
    const sub = calendarSubs.get(msg.id);
    if (sub) applyCalendarSubscription(sub.entity_id, msg.event && msg.event.events);
  }
}

function schedulePushReconnect() {
  if (!push.enabled) { push.state = 'off'; sendPushStatus(); return; }
  if (push.reconnectTimer) clearTimeout(push.reconnectTimer);
  const delays = [1000, 2000, 5000, 15000, 60000];
  const index = push.authFailed ? delays.length - 1 : Math.min(push.reconnectIndex, delays.length - 1);
  const delay = delays[index];
  if (!push.authFailed) push.reconnectIndex = Math.min(push.reconnectIndex + 1, delays.length - 1);
  push.state = 'reconnecting';
  sendPushStatus();
  push.reconnectTimer = setTimeout(() => {
    push.reconnectTimer = null;
    startPush();
  }, delay);
  if (push.reconnectTimer.unref) push.reconnectTimer.unref();
}

function startPush() {
  if (!push.enabled) { push.state = 'off'; sendPushStatus(); return; }
  if (push.ws) return;
  push.state = push.reconnectIndex > 0 ? 'reconnecting' : 'connecting';
  sendPushStatus();
  let socket;
  try {
    socket = new WebSocket(HA_WS_URL);
  } catch (error) {
    push.lastError = error.message;
    schedulePushReconnect();
    return;
  }
  push.ws = socket;
  push.lastMessageAt = Date.now();
  const authTimer = setTimeout(() => {
    if (push.ws === socket && push.state !== 'connected') {
      push.lastError = 'Home Assistant push login timed out.';
      try { socket.close(); } catch (error) {}
    }
  }, 15000);
  if (authTimer.unref) authTimer.unref();
  socket.addEventListener('open', () => {
    if (push.ws === socket) push.lastMessageAt = Date.now();
  });
  socket.addEventListener('message', (event) => {
    if (push.ws !== socket) return;
    push.lastMessageAt = Date.now();
    let msg;
    try { msg = JSON.parse(wsText(event.data)); } catch (error) { return; }
    handleWsMessage(socket, msg);
  });
  socket.addEventListener('error', () => {
    if (push.ws === socket) push.lastError = 'Home Assistant push connection failed.';
  });
  socket.addEventListener('close', () => {
    clearTimeout(authTimer);
    if (push.ws !== socket) return;
    push.ws = null;
    calendarSubs.clear();
    calendarCache.liveBySub.clear();
    stateSubId = 0;
    shoppingSubId = 0;
    push.statesReady = false;
    push.stateSyncOk = false;
    push.stateSubOk = false;
    push.shoppingSubOk = false;
    if (!push.enabled) { push.state = 'off'; sendPushStatus(); return; }
    push.state = 'reconnecting';
    sendPushStatus();
    schedulePushReconnect();
  });
}

function startPushTimers() {
  const heartbeat = setInterval(() => {
    if (!push.clients.size) return;
    push.clients.forEach((res) => {
      try { res.write(': ping\n\n'); } catch (error) { push.clients.delete(res); }
    });
  }, STREAM_HEARTBEAT_MS);
  if (heartbeat.unref) heartbeat.unref();

  const watchdog = setInterval(() => {
    if (!push.ws || push.state !== 'connected') return;
    if (Date.now() - push.lastMessageAt > 90000) {
      push.lastError = 'No message from Home Assistant in 90 seconds.';
      try { push.ws.close(); } catch (error) {}
    }
  }, 15000);
  if (watchdog.unref) watchdog.unref();

  const stateResync = setInterval(() => {
    if (!push.clients.size) return;
    resyncShadowStates();
  }, STATE_RESYNC_MS);
  if (stateResync.unref) stateResync.unref();

  const calendarTimer = setInterval(() => {
    if (!push.enabled || !HA_TOKEN) return;
    if (!push.clients.size) return;
    if (!calendarConfig().length) return;
    ensureCalendarRange();
    // Subscriptions keep every calendar current. Poll REST only as an occasional
    // safety net, not every five minutes.
    if (calendarsPushCurrent() && calendarCache.restAt &&
        Date.now() - calendarCache.restAt < CALENDAR_PUSH_FALLBACK_MS) return;
    refreshCalendarsREST();
  }, CALENDAR_TTL_MS);
  if (calendarTimer.unref) calendarTimer.unref();

  // Load the lists at startup. Screens refresh them on GET and snapshot reads, and push
  // events refresh them at once when Home Assistant changes.
  if (HA_TOKEN) {
    shopping.refresh({ force: true }).catch(shopping.noteError);
    chores.refresh({ force: true }).catch(chores.noteError);
  }
}

async function serveFile(req, res, pathname) {
  let file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let full = resolve(DIST_DIR, file);
  if (full !== DIST_DIR && !full.startsWith(DIST_DIR + sep)) {
    json(res, 403, { error: 'Forbidden' });
    return;
  }
  try {
    const info = await stat(full);
    if (info.isDirectory()) {
      full = join(full, 'index.html');
      file = join(file, 'index.html');
    }
  } catch (error) {
    if (extname(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    full = join(DIST_DIR, 'index.html');
  }
  try {
    const info = await stat(full);
    if (!info.isFile()) throw new Error('not a file');
    const ext = extname(full).toLowerCase();
    const headers = {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    // Only this server can serve live data. Mark its HTML so the app waits for a snapshot;
    // the static public demo has no marker and keeps its demo data.
    if (ext === '.html') {
      const html = markServiceHtml(await readFile(full, 'utf8'));
      if (!/data-homehq-service\b/i.test(html)) {
        console.error('[home] dist/index.html has no <html> tag to mark for live data.');
        json(res, 500, { error: 'Dashboard build is not usable.' });
        return;
      }
      const body = Buffer.from(html);
      const compress = body.length >= COMPRESS_MIN;
      const useGzip = compress && acceptsGzip(req);
      const out = useGzip ? gzippedFile(full, info, body) : body;
      res.writeHead(200, {
        ...headers,
        ...(compress ? { Vary: 'Accept-Encoding' } : {}),
        ...(useGzip ? { 'Content-Encoding': 'gzip' } : {}),
        'Content-Length': out.length,
      });
      if (req.method === 'HEAD') res.end();
      else res.end(out);
      return;
    }
    // Text files are small and compress well, so read and compress them in memory once.
    // Images and fonts are already compressed and keep streaming from disk.
    if (COMPRESSIBLE.has(ext) && info.size >= COMPRESS_MIN) {
      const body = await readFile(full);
      const useGzip = acceptsGzip(req);
      const out = useGzip ? gzippedFile(full, info, body) : body;
      res.writeHead(200, {
        ...headers,
        Vary: 'Accept-Encoding',
        ...(useGzip ? { 'Content-Encoding': 'gzip' } : {}),
        'Content-Length': out.length,
      });
      if (req.method === 'HEAD') res.end();
      else res.end(out);
      return;
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end();
    else createReadStream(full).pipe(res);
  } catch (error) {
    if (!existsSync(join(DIST_DIR, 'index.html'))) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Dashboard build not found. Run npm run build, or use npm run dev for Vite.');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function readBody(req, limit) {
  const max = Number(limit) > 0 ? Number(limit) : 4096;
  return new Promise((resolve, reject) => {
    let text = '';
    let stopped = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      // Keep reading a body that is too large, so the error response can still be sent.
      if (stopped) return;
      text += chunk;
      if (text.length > max) {
        stopped = true;
        text = '';
        const error = new Error('Request too large');
        error.status = 413;
        reject(error);
      }
    });
    req.on('end', () => resolve(text));
    req.on('error', reject);
  });
}

async function setDevice(body) {
  const cfg = homeConfig();
  if (body && typeof body.script === 'string') {
    const script = body.script.trim();
    const allowed = new Set([...cfg.routines.map((item) => item.script), cfg.napScript]);
    if (!allowed.has(script)) throw badRequest('Unknown routine');
    await ha('/api/services/script/turn_on', {
      method: 'POST',
      body: JSON.stringify({ entity_id: script }),
    });
    invalidateCache();
    return { ok: true };
  }
  const entityId = String((body && body.entity_id) || '');
  const isLight = /^light\.[a-z0-9_]+$/i.test(entityId);
  const isLock = /^lock\.[a-z0-9_]+$/i.test(entityId);
  const isMedia = /^media_player\.[a-z0-9_]+$/i.test(entityId);
  const isRemote = /^remote\.[a-z0-9_]+$/i.test(entityId);
  const isSwitch = /^switch\.[a-z0-9_]+$/i.test(entityId);
  const isFan = /^fan\.[a-z0-9_]+$/i.test(entityId);
  const isAlarm = /^alarm_control_panel\.[a-z0-9_]+$/i.test(entityId);
  if (!isLight && !isLock && !isMedia && !isRemote && !isSwitch && !isFan && !isAlarm) throw badRequest('Unknown device');
  if (isRemote) {
    const remotes = new Set(mediaPlayersConfig().map((item) => item.remote).filter(Boolean));
    if (!remotes.has(entityId)) throw badRequest('Unknown remote');
    const command = String((body && body.command) || '');
    const allowedCommands = new Set(['home', 'back', 'up', 'down', 'left', 'right', 'select']);
    if (!allowedCommands.has(command)) throw badRequest('Unknown remote command');
    await ha('/api/services/remote/send_command', {
      method: 'POST',
      body: JSON.stringify({ entity_id: entityId, command }),
    });
    invalidateCache();
    return { ok: true };
  }
  if (isAlarm) {
    if (entityId !== cfg.alarmEntity) throw badRequest('Unknown alarm');
    const mode = String((body && body.mode) || '');
    const services = {
      home: 'alarm_arm_home', away: 'alarm_arm_away', night: 'alarm_arm_night',
      vacation: 'alarm_arm_vacation', disarm: 'alarm_disarm',
    };
    const service = services[mode];
    if (!service) throw badRequest('Unknown alarm mode');
    const state = await ha('/api/states/' + encodeURIComponent(entityId));
    if (!state || state.state === 'unavailable' || state.state === 'unknown') throw badRequest('Alarm is unavailable');
    const features = Number(state.attributes && state.attributes.supported_features) || 0;
    const bits = { home: 1, away: 2, night: 4, vacation: 32 };
    if (mode !== 'disarm' && !(features & bits[mode])) throw badRequest('Alarm mode is not supported');
    await ha('/api/services/alarm_control_panel/' + service, {
      method: 'POST',
      body: JSON.stringify({ entity_id: entityId }),
    });
    invalidateCache();
    return { ok: true };
  }
  if (isSwitch) {
    const allowed = new Set([
      ...cfg.lightSwitches.map((item) => item.entity_id),
      ...cfg.fanSwitches.map((item) => item.entity_id),
      cfg.frontDoor.chime,
    ]);
    if (!allowed.has(entityId)) throw badRequest('Unknown switch');
    if (typeof body.on !== 'boolean') throw badRequest('Missing switch state');
    await ha('/api/services/switch/' + (body.on ? 'turn_on' : 'turn_off'), {
      method: 'POST',
      body: JSON.stringify({ entity_id: entityId }),
    });
  } else if (isFan) {
    if (!cfg.fans.some((item) => item.entity_id === entityId)) throw badRequest('Unknown fan');
    if (typeof body.on !== 'boolean') throw badRequest('Missing fan state');
    const data = { entity_id: entityId };
    if (body.on) {
      if (body.level != null) {
        const level = Number(body.level);
        if (!Number.isFinite(level) || level < 1 || level > 100) throw badRequest('Bad fan level');
        data.percentage = Math.round(level);
      }
      await ha('/api/services/fan/turn_on', { method: 'POST', body: JSON.stringify(data) });
    } else {
      await ha('/api/services/fan/turn_off', { method: 'POST', body: JSON.stringify(data) });
    }
  } else if (isMedia) {
    if (!allowedMediaIds().includes(entityId)) throw badRequest('Unknown media player');
    if (body && typeof body.playing === 'boolean') {
      await ha('/api/services/media_player/' + (body.playing ? 'media_play' : 'media_pause'), {
        method: 'POST',
        body: JSON.stringify({ entity_id: entityId }),
      });
    } else {
      const action = String((body && body.action) || '');
      const services = {
        turn_on: 'turn_on', turn_off: 'turn_off',
        volume_up: 'volume_up', volume_down: 'volume_down',
      };
      if (action === 'volume_set') {
        const level = Number(body.volume);
        if (!Number.isFinite(level) || level < 0 || level > 100) throw badRequest('Bad volume level');
        const { caps } = await mediaCapabilityState(entityId);
        if (!caps.canSetVolume) throw badRequest('Volume cannot be set on this player');
        await ha('/api/services/media_player/volume_set', {
          method: 'POST',
          body: JSON.stringify({ entity_id: entityId, volume_level: Math.round(level) / 100 }),
        });
      } else if (action === 'select_source') {
        const source = typeof body.source === 'string' ? body.source : '';
        if (!source) throw badRequest('Missing source');
        const { state, caps } = await mediaCapabilityState(entityId);
        const sources = state && state.attributes && Array.isArray(state.attributes.source_list) ? state.attributes.source_list : [];
        if (!caps.canSelectSource || !sources.includes(source)) throw badRequest('Source is not available');
        await ha('/api/services/media_player/select_source', {
          method: 'POST',
          body: JSON.stringify({ entity_id: entityId, source }),
        });
      } else if (action === 'mute' || action === 'unmute') {
        const { caps } = await mediaCapabilityState(entityId);
        if (!caps.canMute) throw badRequest('Mute is not available on this player');
        await ha('/api/services/media_player/volume_mute', {
          method: 'POST',
          body: JSON.stringify({ entity_id: entityId, is_volume_muted: action === 'mute' }),
        });
      } else if (services[action]) {
        if (action === 'volume_up' || action === 'volume_down') {
          const { caps } = await mediaCapabilityState(entityId);
          if (!caps.canStepVolume) throw badRequest('Volume steps are not available on this player');
        }
        await ha('/api/services/media_player/' + services[action], {
          method: 'POST',
          body: JSON.stringify({ entity_id: entityId }),
        });
      } else {
        throw badRequest('Unknown media action');
      }
    }
    invalidateCache();
    return { ok: true };
  } else if (isLight) {
    if (typeof body.on !== 'boolean') throw badRequest('Missing light state');
    const data = { entity_id: entityId };
    if (body.on) {
      if (body.level != null) {
        const level = Number(body.level);
        if (!Number.isFinite(level) || level < 1 || level > 100) throw badRequest('Bad light level');
        data.brightness_pct = Math.round(level);
      }
      await ha('/api/services/light/turn_on', { method: 'POST', body: JSON.stringify(data) });
    } else {
      await ha('/api/services/light/turn_off', { method: 'POST', body: JSON.stringify(data) });
    }
  } else {
    if (typeof body.locked !== 'boolean') throw badRequest('Missing lock state');
    await ha('/api/services/lock/' + (body.locked ? 'lock' : 'unlock'), {
      method: 'POST',
      body: JSON.stringify({ entity_id: entityId }),
    });
  }
  invalidateCache();
  return { ok: true };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (error) {
    json(res, 400, { error: 'Bad request' });
    return;
  }
  const method = req.method || 'GET';
  const readOnly = method === 'GET' || method === 'HEAD';

  // Local requests (Vite, curl on this Mac) stay open. Other devices need the frame key.
  // Compare in lower case: the Mac file system serves /INDEX.HTML from index.html.
  const lowerPath = pathname.toLowerCase();
  const protectedPath = lowerPath === '/' || lowerPath === '/index.html' ||
    lowerPath === '/shop' || lowerPath === '/shop.html' ||
    lowerPath === '/api' || lowerPath.startsWith('/api/') || !extname(lowerPath);
  if (!isLocalRequest(req) && ACCESS_KEY && protectedPath) {
    const supplied = req.headers['x-homehq-key'] || url.searchParams.get('key') || '';
    if (!keyMatches(supplied)) {
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        json(res, 401, { error: 'Home HQ access key required.' });
      } else {
        const text = 'Home HQ access key required. Open the saved frame link.';
        res.writeHead(401, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': Buffer.byteLength(text),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(text);
      }
      return;
    }
  }

  if (pathname === '/api/snapshot' || pathname === '/api/health') {
    if (!readOnly) {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
      return;
    }
    if (pathname === '/api/health') {
      json(res, 200, healthBody());
      return;
    }
    try {
      const data = await snapshot();
      json(res, 200, Object.assign({}, data, { serverTime: new Date().toISOString() }));
    } catch (error) {
      console.error('[home] ' + error.message);
      json(res, 502, { error: 'Home Assistant is not reachable.' });
    }
    return;
  }

  // One-way live update stream to the frame. The stream only announces a new snapshot
  // revision and the affected sections; the frame still loads /api/snapshot.
  if (pathname === '/api/events') {
    if (method !== 'GET') {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return;
    }
    if (push.clients.size >= 16) {
      json(res, 429, { error: 'Too many live update streams.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write(': connected\n\n');
    res.write('event: ready\ndata: ' + JSON.stringify({
      revision: cache.data ? cache.data.revision : 0,
      updated: cache.data ? cache.data.updated : null,
      push: push.state,
      pushReady: shadowSnapshotReady(),
    }) + '\n\n');
    const wasIdle = push.clients.size === 0;
    push.clients.add(res);
    const cleanup = () => { push.clients.delete(res); };
    res.on('close', cleanup);
    res.on('error', cleanup);
    if (wasIdle) wakePushClients();
    return;
  }

  // Camera snapshots and media artwork: the image tag cannot send the access key header,
  // so the key may come in the query string. The HA token stays here.
  if (pathname.startsWith('/api/camera/')) {
    if (!readOnly) {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
      return;
    }
    const entityId = pathname.slice('/api/camera/'.length);
    if (!/^camera\.[a-z0-9_]+$/i.test(entityId)) {
      json(res, 400, { error: 'Bad camera' });
      return;
    }
    try {
      let image = await haImage('/api/camera_proxy/' + encodeURIComponent(entityId));
      const width = Number(new URL(req.url, 'http://localhost').searchParams.get('w'));
      if (Number.isFinite(width) && width >= 160 && width <= 1280) {
        try {
          image = await resizeCamera(image.body, Math.round(width));
        } catch (error) {
          console.warn('[home] Camera resize: ' + error.message + '; serving the original.');
        }
      }
      res.writeHead(200, {
        'Content-Type': image.type,
        'Content-Length': image.body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      if (method === 'HEAD') res.end();
      else res.end(image.body);
    } catch (error) {
      console.warn('[home] Camera ' + entityId + ' unavailable: ' + error.message);
      json(res, 502, { error: 'Camera did not answer.' });
    }
    return;
  }

  if (pathname === '/api/photo/nasa' || pathname === '/api/photo/wikipedia') {
    if (!readOnly) {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
      return;
    }
    const id = pathname.slice('/api/photo/'.length);
    try {
      const image = await photoImage(id, url.searchParams.get('size') === 'small');
      res.writeHead(200, {
        'Content-Type': image.type,
        'Content-Length': image.body.length,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      if (method === 'HEAD') res.end();
      else res.end(image.body);
    } catch (error) {
      console.warn('[home] Picture ' + id + ': ' + error.message);
      json(res, 502, { error: 'Picture of the day is not available.' });
    }
    return;
  }

  if (pathname.startsWith('/api/immich/')) {
    if (!readOnly) {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
      return;
    }
    const id = pathname.slice('/api/immich/'.length);
    if (!/^[a-f0-9-]{36}$/i.test(id)) {
      json(res, 400, { error: 'Bad photo' });
      return;
    }
    try {
      const image = await immichImage(id, url.searchParams.get('size') === 'small',
        url.searchParams.get('v') || '');
      res.writeHead(200, {
        'Content-Type': image.type,
        'Content-Length': image.body.length,
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      if (method === 'HEAD') res.end();
      else res.end(image.body);
    } catch (error) {
      console.warn('[home] Family photo: ' + error.message);
      json(res, 502, { error: 'Family photo is not available.' });
    }
    return;
  }

  if (pathname === '/api/media/art') {
    if (!readOnly) {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
      return;
    }
    try {
      const entityId = String(url.searchParams.get('entity') || '');
      const version = String(url.searchParams.get('v') || '').slice(0, 96);
      const cacheKey = version ? entityId + '|' + version : '';
      let image = null;
      const cached = cacheKey ? mediaArtCache.get(cacheKey) : null;
      if (cached && Date.now() - cached.at < MEDIA_ART_TTL_MS) {
        image = cached.image;
        mediaArtCache.delete(cacheKey);
        mediaArtCache.set(cacheKey, cached);
      } else {
        image = await mediaArtwork(entityId);
        if (cacheKey) {
          mediaArtCache.set(cacheKey, { at: Date.now(), image });
          if (mediaArtCache.size > MEDIA_ART_MAX) {
            mediaArtCache.delete(mediaArtCache.keys().next().value);
          }
        }
      }
      res.writeHead(200, {
        'Content-Type': image.type,
        'Content-Length': image.body.length,
        'Cache-Control': version ? 'private, max-age=3600' : 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      if (method === 'HEAD') res.end();
      else res.end(image.body);
    } catch (error) {
      json(res, error.status || 404, { error: 'No media artwork.' });
    }
    return;
  }

  if (pathname === '/api/frame') {
    if (method !== 'POST') {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      return;
    }
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      json(res, 415, { error: 'Send a JSON body.' });
      return;
    }
    try {
      saveFrameStatus(JSON.parse(await readBody(req)));
      json(res, 200, { ok: true });
    } catch (error) {
      json(res, error.status || 400, { error: error.status === 413 ? 'Request too large.' : 'Bad frame status.' });
    }
    return;
  }

  if (pathname === '/api/pihole') {
    if (!PIHOLE_ON) {
      json(res, 404, { error: 'Pi-hole is not set up.', configured: false });
      return;
    }
    if (readOnly) {
      try {
        json(res, 200, await piholeStatus());
      } catch (error) {
        console.warn('[home] Pi-hole: ' + error.message);
        json(res, 502, { error: piholeErrorText(error), configured: true });
      }
      return;
    }
    if (method !== 'POST') {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' });
      return;
    }
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      json(res, 415, { error: 'Send a JSON body.' });
      return;
    }
    try {
      const body = JSON.parse(await readBody(req));
      if (typeof body.paused !== 'boolean') throw badRequest('Missing pause state');
      json(res, 200, await piholeSet(body.paused));
    } catch (error) {
      const status = error.status === 400 || error.status === 413 ? error.status : 502;
      if (status >= 500) console.warn('[home] Pi-hole: ' + error.message);
      json(res, status, {
        error: status === 400 ? 'Bad request.' : status === 413 ? 'Request too large.' : piholeErrorText(error),
        configured: true,
      });
    }
    return;
  }

  if (pathname === '/api/control') {
    if (method !== 'POST') {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      return;
    }
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      json(res, 415, { error: 'Send a JSON body.' });
      return;
    }
    try {
      const body = JSON.parse(await readBody(req));
      await setDevice(body);
      json(res, 200, { ok: true });
    } catch (error) {
      const status = error.status || (error instanceof SyntaxError ? 400 : 502);
      if (status >= 500) console.error('[home] Control failed: ' + error.message);
      json(res, status, { error: status === 400 ? 'Bad request.' : status === 413 ? 'Request too large.' : 'Home Assistant did not accept the change.' });
    }
    return;
  }

  if (pathname === '/api/music/play') {
    if (method !== 'POST') {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      return;
    }
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      json(res, 415, { error: 'Send a JSON body.' });
      return;
    }
    try {
      const text = await readBody(req);
      if (text) {
        const body = JSON.parse(text);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Bad request');
      }
      json(res, 200, await playMusic());
    } catch (error) {
      const status = error.status === 409 ? 409
        : error.status === 400 || error.status === 413 || error instanceof SyntaxError ? 400
        : 502;
      if (status >= 500) console.warn('[home] Music: ' + error.message);
      const notConfigured = error.code === 'not-configured';
      json(res, status, {
        error: status === 400 ? 'Bad request.' : status === 413 ? 'Request too large.' :
          status === 409 ? error.message : 'Home Assistant did not start the music.',
        configured: !notConfigured,
      });
    }
    return;
  }

  if (pathname === '/api/shopping') {
    if (readOnly) {
      try {
        await readShoppingList();
        json(res, 200, shopping.view());
      } catch (error) {
        shopping.noteError(error);
        json(res, 502, { error: 'Could not load the list from Home Assistant.' });
      }
      return;
    }
    if (method !== 'POST') {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' });
      return;
    }
    await runChangeRequest(req, res, (body) => shopping.change(body), {
      log: 'Shopping list', note: shopping.noteError,
      notFound: 'Item not found.', saveError: 'Could not save the list.',
      haError: 'Could not save the list in Home Assistant.',
    });
    return;
  }

  if (pathname === '/api/chores') {
    if (readOnly) {
      try {
        await readChoresList();
        json(res, 200, chores.view());
      } catch (error) {
        chores.noteError(error);
        json(res, 502, { error: 'Could not load the chores from Home Assistant.' });
      }
      return;
    }
    if (method !== 'POST') {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' });
      return;
    }
    await runChangeRequest(req, res, (body) => chores.change(body), {
      log: 'Chores', note: chores.noteError,
      notFound: 'Chore not found.', saveError: 'Could not save the chores.',
      haError: 'Could not save the chore in Home Assistant.',
    });
    return;
  }

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    json(res, 404, { error: 'Not found' });
    return;
  }

  // The phone shopping page shares the list with the frame. It uses the same access key
  // as the frame page. The static assets it loads are public shells; its data calls need the key.
  if (pathname === '/shop' || pathname === '/shop.html') {
    if (!readOnly) {
      json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
      return;
    }
    await serveFile(req, res, '/shop.html');
    return;
  }

  if (!readOnly) {
    json(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
    return;
  }

  await serveFile(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log('[home] Data service on http://' + HOST + ':' + PORT);
  console.log('[home] Home Assistant: configured');
  if (push.enabled) console.log('[home] Home Assistant push: on');
  else console.log('[home] Home Assistant push: off (snapshot polling only)');
  if (LAN) {
    console.log('[home] LAN mode: the frame URL needs the access key.');
    const publicHosts = PUBLIC_HOST ? [PUBLIC_HOST] : lanAddresses();
    publicHosts.forEach((ip) => console.log('[home] Frame URL: http://' + ip + ':' + PORT + '/?key=...'));
    if (ACCESS_KEY.length < 24) console.warn('[home] HOMEHQ_KEY is short. Use at least 24 characters.');
  }
  if (!HA_TOKEN) console.log('[home] No HA_TOKEN or HA_TOKEN_FILE; /api/snapshot will answer 502.');
  if (IMMICH_URL && IMMICH_KEY) console.log('[home] Immich: configured for family photos.');
  else if (IMMICH_URL) console.warn('[home] IMMICH_URL is set but the Immich API key is empty; family photos are off.');
  if (PIHOLE_HOSTS.length) {
    if (PIHOLE_PASSWORD) {
      console.log('[home] Pi-hole: ' + PIHOLE_HOSTS.length + ' host' + (PIHOLE_HOSTS.length === 1 ? '' : 's') + ', pause ' + PIHOLE_PAUSE_MIN + ' min.');
    } else {
      console.warn('[home] Pi-hole is off: set PIHOLE_PASSWORD or PIHOLE_PASSWORD_FILE.');
    }
  }
  if (!Array.isArray(family.calendars) || !family.calendars.length) {
    console.log('[home] No calendars in .data/family.json; the Today screen will show no events.');
  }
  startPushTimers();
  if (push.enabled) startPush();
});
