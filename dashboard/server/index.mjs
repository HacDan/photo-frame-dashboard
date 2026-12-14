// Home HQ data service.
// Reads Home Assistant over its REST API and gives the dashboard one small JSON snapshot.
// The browser never sees HA_URL or HA_TOKEN. Run: npm run api
import { createHash, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { markServiceHtml } from './html-marker.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA_DIR = join(ROOT, '.data');
const DIST_DIR = join(ROOT, 'dist');
const ENV_FILE = join(ROOT, '.env');
const PHOTO_CACHE_DIR = join(tmpdir(), 'homehq-photo-cache');
const PHOTO_BIG = { w: 1280, h: 800 };
const PHOTO_SMALL = { w: 640, h: 400 };
await mkdir(PHOTO_CACHE_DIR, { recursive: true }).catch((error) => {
  console.warn('[home] Photo cache dir: ' + error.message);
});

// The frame screen is 1280x800. Shrink every live picture that is larger, and keep the
// result in the temp cache so each picture is converted only once. ImageMagick's `convert` reads
// the source on stdin and writes JPEG on stdout; `1280x800>` shrinks but never enlarges.
async function shrinkPhoto(body, name, size) {
  const file = join(PHOTO_CACHE_DIR, name + '-' + size.w + 'x' + size.h + '.jpg');
  try {
    return { type: 'image/jpeg', body: await readFile(file) };
  } catch {}
  const out = await new Promise((resolve, reject) => {
    const child = spawn('convert', ['-', '-resize', size.w + 'x' + size.h + '>', '-strip',
      '-quality', '84', 'jpg:-'], { stdio: ['pipe', 'pipe', 'pipe'] });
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
  await writeFile(file, out).catch((error) => {
    console.warn('[home] Photo cache write: ' + error.message);
  });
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
    const child = spawn('convert', ['-', '-resize', width + 'x>', '-strip', '-quality', '82', 'jpg:-'],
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
const HA_TOKEN = await readSecret(process.env.HA_TOKEN, process.env.HA_TOKEN_FILE, 'the HA token file');
const PORT = Number(process.env.HOMEHQ_PORT) || 8787;
const HOST = process.env.HOMEHQ_HOST || '127.0.0.1';
// In Docker the LAN address of the host is not visible inside the container.
const PUBLIC_HOST = (process.env.HOMEHQ_PUBLIC_HOST || '').trim();
const CACHE_MS = 30_000;
const FETCH_MS = 12_000;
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
  family = JSON.parse(await readFile(join(DATA_DIR, 'family.json'), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') console.warn('[home] Could not read .data/family.json');
}

const cache = { at: 0, data: null };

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
  checkMemoryJump(entry);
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
        memoryAlert: e.memoryAlert === true,
        alertedPeakMB: countOf(e.alertedPeakMB, 1000000),
      }))
      .slice(-HISTORY_DAYS);
  }
} catch (error) {
  if (error.code !== 'ENOENT') console.warn('[home] Frame history: ' + error.message);
}

// ---------------------------------------------------------------- alerts
// A Home Assistant notification when the daily peak memory jumps, or when the frame
// stops reporting. HOMEHQ_NOTIFY picks the service; notify.notify is the usual group.
function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const NOTIFY_SERVICE = (() => {
  const value = String(process.env.HOMEHQ_NOTIFY || 'notify.notify').trim();
  return /^(notify|persistent_notification)\.[a-z0-9_]+$/i.test(value) ? value : '';
})();
const ALERT_JUMP_MB = positive(process.env.HOMEHQ_ALERT_JUMP_MB, 20);
const ALERT_JUMP_PCT = positive(process.env.HOMEHQ_ALERT_JUMP_PCT, 25);
const ALERT_SILENT_MS = positive(process.env.HOMEHQ_ALERT_SILENT_MIN, 6) * 60000;
// A restart waits the same time again before it calls the frame silent.
const alertsStart = Date.now();
// Any record means the frame was alive at some point, so a dead frame after a restart
// still gets the silence alert.
let frameSeen = frameHistory.length > 0;
let silentAlerted = false;
let silenceBusy = false;
let alertSentAt = 0;
let alertError = null;
let alertWarned = false;

async function notify(title, message) {
  if (!NOTIFY_SERVICE) return false;
  if (!HA_TOKEN) {
    if (!alertWarned) {
      alertWarned = true;
      console.warn('[home] Frame alerts are off: no HA_TOKEN.');
    }
    return false;
  }
  try {
    await ha('/api/services/' + NOTIFY_SERVICE.replace('.', '/'), {
      method: 'POST',
      body: JSON.stringify({ title, message }),
    });
    alertSentAt = Date.now();
    alertError = null;
    alertWarned = false;
    console.log('[home] Alert sent: ' + title);
    return true;
  } catch (error) {
    alertError = error.message;
    if (!alertWarned) {
      alertWarned = true;
      console.warn('[home] Alert failed: ' + error.message);
    }
    return false;
  }
}

// Compare today's peak with the highest peak of the 7 days before it. Both limits must
// pass, so a small frame does not alert on a few megabytes. One alert a day, and another
// only if the peak later doubles, so a bigger jump is not hidden.
async function checkMemoryJump(entry) {
  if (!entry.peakHeapMB) return;
  const alerted = entry.alertedPeakMB || 0;
  if (entry.memoryAlert && (!alerted || entry.peakHeapMB < alerted * 2)) return;
  const before = frameHistory.filter((e) => e.date < entry.date && e.peakHeapMB).slice(-7);
  if (before.length < 2) return;
  const base = Math.max(...before.map((e) => e.peakHeapMB));
  const jump = entry.peakHeapMB - base;
  const percent = base ? Math.round((jump / base) * 100) : 100;
  if (jump < ALERT_JUMP_MB || percent < ALERT_JUMP_PCT) return;
  // Mark the day only when Home Assistant accepts the call, so a failed send retries.
  const sent = await notify('Home HQ frame memory jump',
    'Today\'s peak is ' + entry.peakHeapMB + ' MB. The highest of the ' + before.length +
    ' earlier days was ' + base + ' MB, so this is ' + jump + ' MB more (+' + percent +
    '%). The frame holds ' + entry.photos + ' photos.');
  if (!sent) return;
  entry.memoryAlert = true;
  entry.alertedPeakMB = entry.peakHeapMB;
  queueHistorySave();
}

async function silenceCheck() {
  if (!frameSeen || silentAlerted || !NOTIFY_SERVICE || silenceBusy) return;
  const last = frameStatus.at || alertsStart;
  const quiet = Date.now() - last;
  if (quiet < ALERT_SILENT_MS) return;
  // A failed send tries again on the next check.
  silenceBusy = true;
  const minutes = Math.max(1, Math.round(quiet / 60000));
  const sent = await notify('Home HQ frame stopped reporting',
    'The frame sent no report for ' + minutes + (minutes === 1 ? ' minute' : ' minutes') +
    '. It may have crashed or lost the network.');
  if (sent) silentAlerted = true;
  silenceBusy = false;
}

// One check a minute is enough; a test can shorten the silence limit.
const SILENCE_CHECK_MS = Math.min(60000, Math.max(1000, Math.round(ALERT_SILENT_MS / 4)));
setInterval(silenceCheck, SILENCE_CHECK_MS).unref();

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
  const wasSilent = silentAlerted;
  silentAlerted = false;
  frameSeen = true;
  if (wasSilent) notify('Home HQ frame is back', 'The frame is sending reports again.');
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
    // One entry a day: the highest values seen that day.
    frameHistory: {
      days: frameHistory,
      savedAt: historySavedAt ? new Date(historySavedAt).toISOString() : null,
      lastWriteError: historyError,
    },
    alerts: {
      notify: NOTIFY_SERVICE || null,
      jumpMB: ALERT_JUMP_MB,
      jumpPercent: ALERT_JUMP_PCT,
      silentMinutes: Math.max(1, Math.round(ALERT_SILENT_MS / 60000)),
      lastSentAt: alertSentAt ? new Date(alertSentAt).toISOString() : null,
      lastError: alertError,
    },
    server: {
      memoryMB: Math.round(mem.rss / 1048576),
      heapMB: Math.round(mem.heapUsed / 1048576),
      photos: cache.data && Array.isArray(cache.data.photos) ? cache.data.photos.length : null,
      photoBatch: immichCount(),
    },
  };
}

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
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

async function ha(path, options = {}) {
  const res = await fetch(HA_URL + path, {
    ...options,
    headers: {
      Authorization: 'Bearer ' + HA_TOKEN,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(FETCH_MS),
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
    const full = (state && state.attributes && state.attributes.friendly_name) || entry.name || 'Person';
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

function normalizeEvent(event, calendar, people, index, timeZone) {
  const allDay = !!(event.start && event.start.date);
  const start = allDay
    ? allDayDate(event.start.date, timeZone)
    : new Date(event.start && event.start.dateTime);
  const end = allDay
    ? allDayDate((event.end && event.end.date), timeZone)
    : new Date(event.end && event.end.dateTime);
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
  };
}

async function buildEvents(calendars, people, timeZone) {
  const start = dayStart(new Date(), timeZone);
  const end = addDays(new Date(), timeZone, 62);
  const lists = await Promise.all(calendars.map(async (calendar) => {
    const path = '/api/calendars/' + encodeURIComponent(calendar.entity_id) +
      '?start=' + encodeURIComponent(start) + '&end=' + encodeURIComponent(end);
    let events;
    try {
      events = await ha(path);
    } catch (error) {
      console.warn('[home] Calendar ' + calendar.entity_id + ' unavailable: ' + error.message);
      return [];
    }
    if (!Array.isArray(events)) return [];
    return events.map((event, index) => normalizeEvent(event, calendar, people, index, timeZone)).filter(Boolean);
  }));
  return lists.flat().sort((a, b) => +new Date(a.start) - +new Date(b.start));
}

async function forecast(entityId, type) {
  try {
    const body = JSON.stringify({ entity_id: entityId, type });
    const response = await ha('/api/services/weather/get_forecasts?return_response', { method: 'POST', body });
    const service = response && response.service_response;
    if (!service) return [];
    const entry = service[entityId] || service[Object.keys(service)[0]];
    return entry && Array.isArray(entry.forecast) ? entry.forecast : [];
  } catch (error) {
    console.warn('[home] Weather forecast unavailable: ' + error.message);
    return [];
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

const AREA_TEMPLATE = "{% set ns = namespace(items=[]) %}{% for s in states.light %}{% set ns.items = ns.items + [{'id': s.entity_id, 'area': area_name(s.entity_id)}] %}{% endfor %}{% for s in states.lock %}{% set ns.items = ns.items + [{'id': s.entity_id, 'area': area_name(s.entity_id)}] %}{% endfor %}{{ ns.items | tojson }}";

async function fetchAreas() {
  try {
    const rendered = await ha('/api/template', { method: 'POST', body: JSON.stringify({ template: AREA_TEMPLATE }) });
    const list = typeof rendered === 'string' ? JSON.parse(rendered) : rendered;
    if (!Array.isArray(list)) return new Map();
    return new Map(list.map((item) => [item.id, item.area || 'Other']));
  } catch (error) {
    console.warn('[home] Areas unavailable: ' + error.message);
    return new Map();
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
    };
  }).filter(Boolean);
}

// One media player: media_entity from .data/family.json, else whatever is playing.
function buildMedia(states) {
  const players = states.filter((s) => s.entity_id.startsWith('media_player.'));
  const configured = String(family.media_entity || '').trim();
  let state = configured ? players.find((s) => s.entity_id === configured) : null;
  // If the chosen player is idle, show whatever is actually playing.
  state = players.find((s) => s.state === 'playing') || state;
  if (!state) {
    state = players.find((s) => s.state !== 'unavailable' && s.state !== 'off') || players[0];
  }
  if (!state) return null;
  const attrs = state.attributes || {};
  const features = Number(attrs.supported_features) || 0;
  const title = attrs.media_title || '';
  const artist = attrs.media_artist || attrs.media_series_title || attrs.app_name || '';
  const artwork = attrs.entity_picture
    ? '/api/media/art?entity=' + encodeURIComponent(state.entity_id) + '&v=' + slug(title + ' ' + artist)
    : '';
  return {
    entity_id: state.entity_id,
    name: attrs.friendly_name || state.entity_id,
    title,
    artist,
    state: state.state,
    playing: state.state === 'playing',
    volume: attrs.volume_level == null ? null : Math.round(Number(attrs.volume_level) * 100),
    artwork,
    available: state.state !== 'unavailable',
    // PAUSE = 1, PLAY = 16384
    canPlayPause: (features & 1) !== 0 || (features & 16384) !== 0,
  };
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

async function mediaArtwork(entityId) {
  if (!/^media_player\.[a-z0-9_]+$/i.test(entityId)) throw badRequest('Unknown media player');
  const state = await ha('/api/states/' + encodeURIComponent(entityId));
  const picture = state && state.attributes && state.attributes.entity_picture;
  if (!picture || typeof picture !== 'string' || picture.slice(0, 5) !== '/api/') {
    throw new Error('No artwork for ' + entityId);
  }
  return haImage(picture);
}

function buildDevices(states, areas) {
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
        name: attrs.friendly_name || s.entity_id,
        room: slug(area),
        on,
        level: Math.max(0, Math.min(100, Math.round(raw))),
        dimmable: modes.some((m) => m !== 'onoff') || attrs.brightness != null,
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

async function nasaPhoto() {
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
  // Fallback: the APOD page holds today's picture above its one big heading.
  const html = await ask('https://science.nasa.gov/apod/');
  const paths = [...html.matchAll(/https:\/\/assets\.science\.nasa\.gov[^"'\s?]*\/apod\/apod\/\d{4}\/[a-z]+\/[^"'\s?]+/g)];
  const heading = html.match(/<h2[^>]*class="[^"]*display-48[^"]*"[^>]*>([\s\S]{3,300}?)<\/h2>/);
  const limit = heading ? heading.index : html.length;
  const above = paths.filter((match) => match.index < limit);
  const picture = above[above.length - 1] || paths[paths.length - 1];
  if (!picture) throw new Error('The APOD page has no picture');
  return {
    title: stripHtml(heading && heading[1]) || 'NASA photo of the day',
    date: todayIso(),
    image: picture[0] + '?w=1200&h=1200&fit=clip',
  };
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

async function photoImage(id, small) {
  await pressPhotos();
  const url = photoCache.images.get(id);
  if (!url) throw new Error('No picture for ' + id);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'HomeHQ/1.0 (home dashboard)' },
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error(url + ' answered ' + res.status);
  const type = res.headers.get('content-type') || '';
  if (!type.startsWith('image/')) throw new Error('That is not an image');
  const name = 'press-' + id + '-' + createHash('sha1').update(url).digest('hex').slice(0, 12);
  return shrinkOrOriginal(Buffer.from(await res.arrayBuffer()), type, name, small ? PHOTO_SMALL : PHOTO_BIG);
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
  const res = await fetch(IMMICH_URL + '/api/assets/' + encodeURIComponent(id) +
    '/thumbnail?size=preview', {
    headers: { 'x-api-key': IMMICH_KEY },
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error('Immich answered ' + res.status);
  const type = res.headers.get('content-type') || '';
  if (!type.startsWith('image/')) throw new Error('That is not an image');
  const name = 'immich-' + id + '-' + createHash('sha1').update(String(version)).digest('hex').slice(0, 12);
  return shrinkOrOriginal(Buffer.from(await res.arrayBuffer()), type, name, small ? PHOTO_SMALL : PHOTO_BIG);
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

async function buildSnapshot() {
  if (!HA_TOKEN) throw new Error('HA_TOKEN is not set in dashboard/.env');
  const [config, states, photos, familyPhotos] = await Promise.all([
    ha('/api/config'), ha('/api/states'), pressPhotos(), immichPhotos(),
  ]);
  const timeZone = (config && config.time_zone) || 'America/New_York';
  const byId = new Map(states.map((s) => [s.entity_id, s]));
  const people = buildPeople(states);
  const calendars = Array.isArray(family.calendars) ? family.calendars.filter((c) => c && c.entity_id) : [];
  const weatherId = (family.weather_entity) || 'weather.home';
  const [events, hourly, daily, areas] = await Promise.all([
    buildEvents(calendars, people, timeZone),
    forecast(weatherId, 'hourly'),
    forecast(weatherId, 'daily'),
    fetchAreas(),
  ]);
  const control = buildDevices(states, areas);
  return {
    source: 'live',
    updated: new Date().toISOString(),
    timezone: timeZone,
    people,
    events,
    weather: buildWeather(byId.get(weatherId), hourly, daily, timeZone),
    home: buildHome(control.devices),
    control,
    cameras: buildCameras(states),
    media: buildMedia(states),
    photos: photos.concat(familyPhotos),
  };
}

async function snapshot() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  const data = await buildSnapshot();
  cache.data = data;
  cache.at = Date.now();
  return data;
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
      res.writeHead(200, { ...headers, 'Content-Length': body.length });
      if (req.method === 'HEAD') res.end();
      else res.end(body);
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    let text = '';
    let stopped = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      // Keep reading a body that is too large, so the error response can still be sent.
      if (stopped) return;
      text += chunk;
      if (text.length > 4096) {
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
  const entityId = String((body && body.entity_id) || '');
  const isLight = /^light\.[a-z0-9_]+$/i.test(entityId);
  const isLock = /^lock\.[a-z0-9_]+$/i.test(entityId);
  const isMedia = /^media_player\.[a-z0-9_]+$/i.test(entityId);
  if (!isLight && !isLock && !isMedia) throw badRequest('Unknown device');
  if (isMedia) {
    if (typeof body.playing !== 'boolean') throw badRequest('Missing player state');
    await ha('/api/services/media_player/' + (body.playing ? 'media_play' : 'media_pause'), {
      method: 'POST',
      body: JSON.stringify({ entity_id: entityId }),
    });
    cache.data = null;
    cache.at = 0;
    return { ok: true };
  }
  if (isLight) {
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
    await ha('/api/services/lock/' + (body.locked ? 'lock' : 'unlock'), { method: 'POST', body: JSON.stringify({ entity_id: entityId }) });
  }
  cache.data = null;
  cache.at = 0;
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
      json(res, 200, await snapshot());
    } catch (error) {
      console.error('[home] ' + error.message);
      json(res, 502, { error: 'Home Assistant is not reachable.' });
    }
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
      const image = await mediaArtwork(String(url.searchParams.get('entity') || ''));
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

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    json(res, 404, { error: 'Not found' });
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
  if (NOTIFY_SERVICE) {
    console.log('[home] Frame alerts: ' + NOTIFY_SERVICE + ' (jump ' + ALERT_JUMP_MB + ' MB / ' +
      ALERT_JUMP_PCT + '%, silent ' + Math.round(ALERT_SILENT_MS / 60000) + ' min).');
  } else {
    console.warn('[home] Frame alerts are off: HOMEHQ_NOTIFY is not a notify service.');
  }
});
