// Live data from the local Home Assistant service.
// The data-service page waits for the first snapshot, so the frame never shows the demo family.
// The static public demo has no data service and keeps its demo data.
import { mergeShopping } from './shopping-shared.js';
import { applyChores } from './chores-shared.js';

(function () {
  'use strict';
  var D = window.DATA;
  var SERVICE = document.documentElement.getAttribute('data-homehq-service') === '1';
  var REQUEST_MS = 30000;
  var POLL_MS = 60000;
  var SLOW_POLL_MS = 300000;
  var STREAM_STALE_MS = 60000;
  var STREAM_WATCH_MS = 15000;
  var pollTimer = null;
  var pollMs = 0;
  var busy = false;
  var again = false;
  var tried = false;
  var refreshTimer = null;
  var refreshAt = 0;
  var staleEl = null;
  var stream = null;
  var streamGen = 0;
  var streamTimer = null;
  var streamIndex = 0;
  var streamWarned = false;
  var streamPushReady = false;
  var streamLastChunkAt = 0;
  var streamWatchTimer = null;
  var STREAM_RETRY = [1000, 2000, 5000, 15000, 60000];
  var eventsKey = null;

  function idList(list, fallback) {
    var ids = Array.isArray(list) && list.length ? list.slice() : fallback.slice();
    return ids.filter(function (id) { return D.ALL.indexOf(id) >= 0; });
  }

  function apply(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.people) || !snapshot.people.length) return false;

    D.people = snapshot.people.map(function (p) {
      return {
        id: p.id,
        name: p.name,
        color: p.color,
        rgb: p.rgb,
        ink: p.ink,
        home: !!p.home,
        presence: p.presence !== false,
        status: p.status || (p.home ? 'Home' : 'Away'),
        eta: p.eta || null
      };
    });
    D.ALL = D.people.map(function (p) { return p.id; });

    var rawEvents = snapshot.events || [];
    var nextEventsKey = JSON.stringify([D.ALL, rawEvents]);
    if (nextEventsKey !== eventsKey) {
      eventsKey = nextEventsKey;
      D.events = rawEvents.map(function (e, i) {
        var ids = idList(e.people, D.ALL);
        if (!ids.length) ids = D.ALL.slice();
        return {
          id: e.id || 'live-' + i,
          title: e.title || 'Untitled',
          start: new Date(e.start),
          end: new Date(e.end),
          allDay: !!e.allDay,
          people: ids,
          loc: e.loc || '',
          notes: e.notes || '',
          travel: e.travel || null,
          calendar: e.calendar || '',
          calendarName: e.calendarName || '',
          calendarColor: e.calendarColor || ''
        };
      }).filter(function (e) { return !isNaN(+e.start) && !isNaN(+e.end); });
    }

    D.weatherLive = !!snapshot.weather;
    if (snapshot.weather) D.weather = snapshot.weather;
    D.homeStatus = snapshot.home || null;
    if (snapshot.control && Array.isArray(snapshot.control.devices)) {
      D.devices = snapshot.control.devices;
      D.rooms = Array.isArray(snapshot.control.rooms) ? snapshot.control.rooms : [];
      D.controlLive = true;
    }
    // Cameras and the media player come from the same snapshot.
    if (Array.isArray(snapshot.cameras)) {
      D.cameras = snapshot.cameras;
      D.camerasLive = true;
    }
    if (snapshot.media !== undefined) {
      D.media = snapshot.media || null;
      D.mediaLive = true;
    }
    if (snapshot.mediaPlayers !== undefined) {
      D.mediaPlayers = Array.isArray(snapshot.mediaPlayers) ? snapshot.mediaPlayers : [];
      D.mediaPlayersLive = true;
    }
    if (snapshot.chores !== undefined) {
      var nextChores = snapshot.chores === null ? null : applyChores(D.liveChores, snapshot.chores);
      if (nextChores) D.liveChores = nextChores;
      else if (snapshot.chores === null) D.liveChores = null;
    }
    if (snapshot.shopping !== undefined) {
      var shop = mergeShopping(D.shopping, snapshot.shopping);
      if (shop) D.shopping = shop;
      else if (!D.shopping) D.shopping = { items: [], updated: null };
    }
    if (snapshot.dinner !== undefined) D.dinner = snapshot.dinner || null;
    if (snapshot.music !== undefined) {
      D.music = snapshot.music || null;
      D.musicLive = true;
    }
    if (snapshot.homeRoutines !== undefined) D.homeRoutines = snapshot.homeRoutines || [];
    if (snapshot.napTimer !== undefined) D.napTimer = snapshot.napTimer || null;
    if (snapshot.alarm !== undefined) D.alarm = snapshot.alarm || null;
    if (snapshot.safety !== undefined) D.safety = snapshot.safety || null;
    if (snapshot.frontDoor !== undefined) D.frontDoor = snapshot.frontDoor || null;
    maybeDoorbellSnapshot(snapshot);
    if (snapshot.house !== undefined) D.house = snapshot.house || null;
    // Pictures of the day and Immich family photos. An empty list must replace the
    // demo photos, or a frame with no sources would show another household's pictures.
    D.photos = Array.isArray(snapshot.photos) ? snapshot.photos : [];
    D.photosLive = D.photos.length > 0;
    D.live = {
      source: snapshot.source || 'live',
      updated: snapshot.updated || null,
      revision: typeof snapshot.revision === 'number' ? snapshot.revision : 0
    };
    D.liveState = D.live.source === 'live' ? 'live' : 'stale';
    document.documentElement.dataset.live = D.live.source;

    App.dataChanged(!!App.current);
    return true;
  }

  // Fallback when the push stream missed a doorbell event or the frame loaded during a ring.
  // Use the server's response time, so a wrong frame clock does not hide a fresh press.
  function maybeDoorbellSnapshot(snapshot) {
    var fd = D.frontDoor;
    var bell = fd && fd.doorbell;
    if (!bell || !bell.lastPressed || !App.doorbellLive) return;
    // detectedAt is when Home Assistant learned about the press. It can be later than the
    // Ring event time when Ring's live push is down and the activity sensor updates by polling.
    var at = Date.parse(bell.detectedAt || bell.lastPressed);
    if (!isFinite(at)) return;
    var serverAt = Date.parse(snapshot && snapshot.serverTime);
    var ref = isFinite(serverAt) ? serverAt : Date.now();
    var windowMs = Number(bell.windowMs) > 0 ? Number(bell.windowMs) : App.doorbellWindow;
    var age = ref - at;
    if (age < -10000 || age > windowMs) return;
    App.doorbellLive({ entity_id: bell.entity_id, pressed_at: bell.lastPressed, camera: fd.camera, windowMs: windowMs });
  }

  // ------------------------------------------------------------ boot screen
  function bootNode() { return document.getElementById('boot'); }

  function setBootNote(note) {
    var el = bootNode();
    if (!el) return;
    var noteEl = el.querySelector('#bootNote');
    if (noteEl) noteEl.textContent = note;
  }

  function setBoot(state, note) {
    var el = bootNode();
    if (!el) return;
    if (state === 'ready') {
      el.classList.add('is-gone');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 350);
      return;
    }
    var title = el.querySelector('#bootTitle');
    var text = el.querySelector('#bootText');
    var noteEl = el.querySelector('#bootNote');
    var retry = el.querySelector('#bootRetry');
    if (state === 'error') {
      title.textContent = 'No live data';
      text.textContent = 'The dashboard cannot reach Home Assistant. Check that the dashboard container and Home Assistant are running.';
      noteEl.textContent = note || 'It will try again every minute.';
      retry.hidden = false;
      retry.disabled = false;
      retry.textContent = 'Try again';
      el.classList.add('is-error');
    } else {
      title.textContent = 'Connecting to home';
      text.textContent = 'Waiting for live data from Home Assistant.';
      noteEl.textContent = note || 'This can take a few seconds.';
      retry.hidden = true;
      el.classList.remove('is-error');
    }
  }

  function hideBoot() {
    var el = bootNode();
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  // The app shell stays unbuilt until live data is in. Clear the demo family first so even a
  // hidden view or a manual boot-screen removal cannot show another household's names.
  // These are the fields live.js owns; the other demo collections stay and are labelled.
  function clearDemoFamily() {
    eventsKey = null;
    D.people = [];
    D.ALL = [];
    D.events = [];
    D.busyExtras = [];
    D.homeStatus = null;
    D.devices = [];
    D.rooms = [];
    D.cameras = [];
    D.media = null;
    D.mediaPlayers = [];
    D.mediaPlayersLive = false;
    D.liveChores = null;
    D.shopping = null;
    D.dinner = null;
    D.music = null;
    D.homeRoutines = [];
    D.napTimer = null;
    D.alarm = null;
    D.safety = null;
    D.frontDoor = null;
    D.house = null;
    D.photos = [];
    D.photosLive = false;
    D.weatherLive = false;
  }

  // ------------------------------------------------------------ stale data
  function staleBar() {
    if (!SERVICE) return null;
    if (!staleEl) {
      staleEl = document.createElement('div');
      staleEl.className = 'live-status';
      staleEl.innerHTML = '<i aria-hidden="true"></i><span role="status" aria-live="polite"></span><button type="button">Retry</button>';
      document.getElementById('stage').appendChild(staleEl);
      staleEl.querySelector('button').addEventListener('click', function () {
        staleEl.querySelector('span').textContent = 'Trying to reconnect…';
        staleEl.querySelector('button').disabled = true;
        load();
      });
    }
    return staleEl;
  }

  function showStale() {
    var el = staleBar();
    if (!el) return;
    var when = D.live && D.live.updated ? App.fmt.time(new Date(D.live.updated)) : '';
    el.querySelector('span').textContent = 'Live data is stale' + (when ? ' · last update ' + when : '');
    el.querySelector('button').disabled = busy;
    el.classList.add('is-on');
  }

  function hideStale() {
    if (staleEl) staleEl.classList.remove('is-on');
  }

  // ------------------------------------------------------------ load
  function load() {
    if (busy) { again = true; return Promise.resolve(false); }
    again = false;
    busy = true;
    var first = !tried;
    tried = true;
    if (SERVICE && !D.live) {
      if (first) {
        setBoot('loading');
      } else {
        // Keep the clear error state and its retry button. Only the note changes.
        setBootNote('Trying again…');
        var retry = document.getElementById('bootRetry');
        if (retry) retry.disabled = true;
      }
    }

    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timeout = controller ? setTimeout(function () { controller.abort(); }, REQUEST_MS) : null;
    return fetch('/api/snapshot', {
      cache: 'no-store',
      headers: App.apiHeaders(),
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (snapshot) {
        if (!apply(snapshot)) throw new Error('empty snapshot');
        hideStale();
        if (App.boot) App.boot();
        setBoot('ready');
        connectStream();
        return true;
      })
      .catch(function (error) {
        var timedOut = error && error.name === 'AbortError';
        if (D.live) {
          // Keep the last good data and say it is stale, on every screen.
          D.live.source = 'stale';
          D.liveState = 'stale';
          document.documentElement.dataset.live = 'stale';
          App.emit('data');
          showStale();
        } else if (SERVICE) {
          // Never fall back to the demo family. Stay on the no-data screen and keep retrying.
          D.liveState = 'offline';
          document.documentElement.dataset.live = 'off';
          setBoot('error', (timedOut ? 'No answer in 30 seconds. ' : '') +
            'Last try ' + App.fmt.time(App.now()) + '. It will try again every minute.');
        } else {
          D.liveState = 'demo';
          document.documentElement.dataset.live = 'off';
          App.emit('data');
        }
        console.warn('[home] Live data unavailable: ' + error.message);
        return false;
      })
      .finally(function () {
        if (timeout) clearTimeout(timeout);
        busy = false;
        if (staleEl) staleEl.querySelector('button').disabled = false;
        var retry = document.getElementById('bootRetry');
        if (retry && !retry.hidden) retry.disabled = false;
        if (again) { again = false; load(); }
      });
  }

  // Coalesce refresh requests and never drop one that lands during a request.
  function schedule(delay) {
    if (!SERVICE) return;
    var ms = Math.max(0, Number(delay) || 0);
    var at = Date.now() + ms;
    if (refreshTimer && refreshAt <= at) return;
    clearTimeout(refreshTimer);
    refreshAt = at;
    refreshTimer = setTimeout(function () {
      refreshTimer = null;
      refreshAt = 0;
      load();
    }, ms);
  }

  App.refreshLive = schedule;
  App.refreshAfterAction = function (delay) {
    schedule(delay == null ? 400 : delay);
  };
  App.on('wake', function () { schedule(0); });
  App.on('navigate', function (info) {
    if (info && info.name === 'home' && info.prev && info.prev !== 'home') schedule(0);
  });

  // ------------------------------------------------------------ fallback poll
  // Push revisions arrive on the stream. While the stream is open and the server says
  // HA push is healthy, the fallback poll can wait; every other case keeps 60 seconds.
  function pollDelay() {
    if (App.mode === 'day' && !document.hidden && stream && streamPushReady &&
        Date.now() - streamLastChunkAt <= STREAM_STALE_MS) return SLOW_POLL_MS;
    return POLL_MS;
  }

  function syncPoll() {
    if (!SERVICE) return;
    var delay = pollDelay();
    if (pollTimer && delay === pollMs) return;
    armPoll();
  }

  function armPoll() {
    if (!SERVICE) return;
    clearTimeout(pollTimer);
    pollMs = pollDelay();
    pollTimer = setTimeout(function () {
      pollTimer = null;
      schedule(0);
      armPoll();
    }, pollMs);
  }

  function setStreamPushReady(ready) {
    var next = ready === true;
    if (next === streamPushReady) return;
    var was = streamPushReady;
    streamPushReady = next;
    syncPoll();
    // Push dropped while the stream stayed open. Check the snapshot now so the stale
    // bar is not delayed, then keep the 60-second fallback poll.
    if (was && !next) schedule(0);
  }

  // ------------------------------------------------------------ live update stream
  // One-way stream from the server. It announces a new snapshot and whether HA push is
  // healthy. The loader merges notices and falls back to a slow or fast poll.
  function stopStream() {
    streamGen++;
    if (stream && stream.controller) {
      try { stream.controller.abort(); } catch (e) {}
    }
    stream = null;
    streamPushReady = false;
    streamLastChunkAt = 0;
    if (streamTimer) {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
    syncPoll();
  }

  function streamRetry() {
    stream = null;
    streamLastChunkAt = 0;
    setStreamPushReady(false);
    if (!SERVICE) return;
    if (!streamWarned) {
      streamWarned = true;
      console.warn('[home] Live updates stream unavailable; using polling.');
    }
    if (streamTimer) return;
    var delay = STREAM_RETRY[Math.min(streamIndex, STREAM_RETRY.length - 1)];
    streamIndex = Math.min(streamIndex + 1, STREAM_RETRY.length - 1);
    streamTimer = setTimeout(function () {
      streamTimer = null;
      connectStream();
    }, delay);
  }

  // Server pings arrive every 20 seconds. No bytes for a minute means the stream stalled
  // even if the connection still looks open, so reconnect and poll fast again.
  function watchStream() {
    if (!stream || Date.now() - streamLastChunkAt <= STREAM_STALE_MS) return;
    var current = stream;
    if (current.controller) {
      try { current.controller.abort(); } catch (e) {}
    }
    streamRetry();
  }

  function noteStreamRevision(revision) {
    if (typeof revision !== 'number') return;
    if (App.mode === 'ambient' || App.mode === 'night') return;
    if (document.hidden) return;
    if (D.live && D.live.revision === revision) return;
    schedule(0);
  }

  function handleStreamBlock(block) {
    if (!block) return;
    var lines = block.split(/\r?\n/);
    var name = 'message';
    var data = '';
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line || line.charAt(0) === ':') continue;
      var at = line.indexOf(':');
      var field = at < 0 ? line : line.slice(0, at);
      var value = at < 0 ? '' : line.slice(at + 1);
      if (value.charAt(0) === ' ') value = value.slice(1);
      if (field === 'event') name = value;
      else if (field === 'data') data += (data ? '\n' : '') + value;
    }
    if (!data) return;
    var msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    if (name === 'doorbell') {
      if (App.doorbellLive) App.doorbellLive(msg);
      return;
    }
    if (name === 'shopping') {
      // The shared list changed on another screen. Apply it without waiting for the poll.
      if (msg && Array.isArray(msg.items)) {
        var next = mergeShopping(D.shopping, msg);
        if (next) {
          D.shopping = next;
          App.dataChanged(App.mode === 'day' && !!App.current);
        }
      } else schedule(0);
      return;
    }
    if (name === 'chores') {
      // A chore changed on another screen or in Home Assistant. Apply it at once.
      if (msg && Array.isArray(msg.items)) {
        var nextChores = applyChores(D.liveChores, msg);
        if (nextChores) {
          D.liveChores = nextChores;
          App.dataChanged(App.mode === 'day' && !!App.current);
        } else schedule(0);
      } else schedule(0);
      return;
    }
    if (name === 'ready' || name === 'status') {
      if (typeof msg.pushReady === 'boolean') setStreamPushReady(msg.pushReady);
    }
    if (name === 'ready' || name === 'snapshot') noteStreamRevision(msg && msg.revision);
  }

  function connectStream() {
    if (!SERVICE || stream || streamTimer) return;
    if (typeof fetch !== 'function' || typeof TextDecoder !== 'function') return;
    var gen = ++streamGen;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var current = { controller: controller };
    stream = current;
    streamLastChunkAt = Date.now();
    fetch('/api/events', {
      cache: 'no-store',
      headers: App.apiHeaders(),
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      if (gen !== streamGen || stream !== current) return null;
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (!res.body || typeof res.body.getReader !== 'function') throw new Error('No stream body');
      streamIndex = 0;
      streamWarned = false;
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      function readLoop() {
        return reader.read().then(function (part) {
          if (part.done) throw new Error('stream closed');
          if (gen !== streamGen || stream !== current) return;
          streamLastChunkAt = Date.now();
          buffer += decoder.decode(part.value, { stream: true });
          var blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop();
          for (var i = 0; i < blocks.length; i++) handleStreamBlock(blocks[i]);
          return readLoop();
        });
      }
      return readLoop();
    }).catch(function () {
      if (gen !== streamGen || stream !== current) return;
      streamRetry();
    });
  }

  function start() {
    if (SERVICE) {
      clearDemoFamily();
      if (!D.live) {
        D.liveState = 'loading';
        setBoot('loading');
        var retry = document.getElementById('bootRetry');
        if (retry) retry.addEventListener('click', function () { load(); });
      }
    } else {
      hideBoot();
    }
    load();
    armPoll();
    if (SERVICE) {
      clearInterval(streamWatchTimer);
      streamWatchTimer = setInterval(watchStream, STREAM_WATCH_MS);
    }
    App.on('mode', function () { syncPoll(); });
    document.addEventListener('visibilitychange', function () {
      syncPoll();
      if (!document.hidden) {
        schedule(0);
        connectStream();
      }
    });
    window.addEventListener('pagehide', stopStream);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
