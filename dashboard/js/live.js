// Live data from the local Home Assistant service.
// The data-service page waits for the first snapshot, so the frame never shows the demo family.
// The static public demo has no data service and keeps its demo data.
(function () {
  'use strict';
  var D = window.DATA;
  var SERVICE = document.documentElement.getAttribute('data-homehq-service') === '1';
  var REQUEST_MS = 30000;
  var timer = null;
  var busy = false;
  var tried = false;
  var staleEl = null;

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
        status: p.status || (p.home ? 'Home' : 'Away'),
        eta: p.eta || null
      };
    });
    D.ALL = D.people.map(function (p) { return p.id; });

    D.events = (snapshot.events || []).map(function (e, i) {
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
        travel: e.travel || null
      };
    }).filter(function (e) { return !isNaN(+e.start) && !isNaN(+e.end); });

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
    // Pictures of the day and Immich family photos. An empty list must replace the
    // demo photos, or a frame with no sources would show another household's pictures.
    D.photos = Array.isArray(snapshot.photos) ? snapshot.photos : [];
    D.photosLive = D.photos.length > 0;
    D.live = {
      source: snapshot.source || 'live',
      updated: snapshot.updated || null
    };
    D.liveState = D.live.source === 'live' ? 'live' : 'stale';
    document.documentElement.dataset.live = D.live.source;

    App.emit('data');
    if (App.current) App.rerender();
    return true;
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
    D.people = [];
    D.ALL = [];
    D.events = [];
    D.busyExtras = [];
    D.homeStatus = null;
    D.devices = [];
    D.rooms = [];
    D.cameras = [];
    D.media = null;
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
    if (busy) return Promise.resolve(false);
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
      });
  }

  App.refreshLive = load;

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
    clearInterval(timer);
    timer = setInterval(function () { load(); }, 60000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) load();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
