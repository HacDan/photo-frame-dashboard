// Core shell: router, demo clock, idle/ambient, toasts, sheets, helpers.
(function () {
  'use strict';
  var D = window.DATA;
  var App = window.App = { state: D, views: {}, current: null, mode: 'day', calMode: 'normal' };
  var $ = App.$ = function (s, r) { return (r || document).querySelector(s); };
  App.$$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  // LAN frame access: the saved kiosk URL carries ?key=... . Send it only to this app's API.
  var keyMatch = /[?&]key=([^&]+)/.exec(window.location.search);
  App.apiKey = '';
  if (keyMatch) {
    try { App.apiKey = decodeURIComponent(keyMatch[1]); } catch (e) { App.apiKey = keyMatch[1]; }
  }
  App.apiHeaders = function (headers) {
    var h = headers || {};
    if (App.apiKey) h['X-HomeHQ-Key'] = App.apiKey;
    return h;
  };
  // An image tag cannot send the key as a header, so put it in the query string.
  App.keyed = function (url) {
    url = String(url || '');
    if (!App.apiKey || url.slice(0, 5) !== '/api/') return url;
    return url + (url.indexOf('?') < 0 ? '?' : '&') + 'key=' + encodeURIComponent(App.apiKey);
  };

  // ------------------------------------------------------------ events
  var handlers = {};
  App.on = function (e, fn) { (handlers[e] = handlers[e] || []).push(fn); };
  App.emit = function (e, a) { (handlers[e] || []).forEach(function (fn) { fn(a); }); };

  // ------------------------------------------------------------ time (demo clock)
  var offset = 0;
  App.now = function () { return new Date(Date.now() + offset); };
  App.setTime = function (h, m) {
    if (h == null) offset = 0;
    else { var d = new Date(); d.setHours(h, m, 0, 0); offset = d - Date.now(); }
    lastMin = -1;
    App.emit('time');
    App.rerender();
  };
  App.demoTime = function () { return offset !== 0; };
  App.dayStart = function (d) { var x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
  App.addDays = function (d, n) { var x = new Date(d); x.setDate(x.getDate() + n); return x; };
  App.sameDay = function (a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); };
  App.isNight = function () { var h = App.now().getHours(); return h >= 22 || h < 6; };

  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var MON_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'June', 'July', 'Aug', 'Sept', 'Oct', 'Nov', 'Dec'];
  App.fmt = {
    time: function (d, ampm) {
      var h = d.getHours(), m = d.getMinutes();
      var s = (h % 12 || 12) + ':' + (m < 10 ? '0' : '') + m;
      return ampm === false ? s : s + ' ' + (h >= 12 ? 'PM' : 'AM');
    },
    // "4 PM", "3:45 PM"
    hour: function (d) {
      var h = d.getHours(), m = d.getMinutes();
      return (h % 12 || 12) + (m ? ':' + (m < 10 ? '0' : '') + m : '') + ' ' + (h >= 12 ? 'PM' : 'AM');
    },
    ampm: function (d) { return d.getHours() >= 12 ? 'PM' : 'AM'; },
    range: function (a, b) {
      var same = App.fmt.ampm(a) === App.fmt.ampm(b);
      return (same ? App.fmt.time(a, false) : App.fmt.time(a)) + ' – ' + App.fmt.time(b);
    },
    day: function (d) { return DAYS[d.getDay()]; },
    dayShort: function (d) { return DAYS[d.getDay()].slice(0, 3); },
    month: function (d) { return MONTHS[d.getMonth()]; },
    monthShort: function (d) { return MON_SHORT[d.getMonth()]; },
    mins: function (m) {
      m = Math.max(0, Math.round(m));
      if (m < 60) return m + ' min';
      var h = Math.floor(m / 60), r = m % 60;
      return h + ' hr' + (r ? ' ' + r + ' min' : '');
    },
    rel: function (d) {
      var t = App.dayStart(App.now()), x = App.dayStart(d), diff = Math.round((x - t) / 864e5);
      if (diff === 0) return 'Today';
      if (diff === 1) return 'Tomorrow';
      if (diff === -1) return 'Yesterday';
      return DAYS[d.getDay()];
    }
  };
  App.esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };

  // ------------------------------------------------------------ icons + people
  App.icon = function (name, size, cls) {
    size = size || 24;
    return '<svg class="i ' + (cls || '') + '" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (window.ICONS[name] || '') + '</svg>';
  };
  App.person = function (id) {
    if (id === 'family' || id === 'any') return D.family;
    for (var i = 0; i < D.people.length; i++) if (D.people[i].id === id) return D.people[i];
    return D.family;
  };
  App.pstyle = function (p) {
    if (typeof p === 'string') p = App.person(p);
    return '--c:' + p.color + ';--c-rgb:' + p.rgb + ';--c-ink:' + p.ink;
  };
  App.avatar = function (p, size, cls) {
    if (typeof p === 'string') p = App.person(p);
    size = size || 48;
    return '<span class="avatar ' + (cls || '') + '" style="' + App.pstyle(p) + ';width:' + size + 'px;height:' + size + 'px;font-size:' + Math.round(size * 0.46) + 'px">' + (p.id === 'family' ? '★' : App.esc(String(p.name || '?').charAt(0))) + '</span>';
  };
  App.dots = function (ids, size) {
    return '<span class="dots">' + ids.map(function (id) { return '<i style="' + App.pstyle(id) + (size ? ';width:' + size + 'px;height:' + size + 'px' : '') + '"></i>'; }).join('') + '</span>';
  };

  // ------------------------------------------------------------ calendar helpers
  App.events = function () {
    var list = D.events.slice();
    var today = App.dayStart(App.now());
    if (App.calMode === 'busy') list = list.concat(D.busyExtras);
    if (App.calMode === 'empty') list = list.filter(function (e) { return e.allDay || !App.sameDay(e.start, today); });
    return list;
  };
  App.isFamily = function (e) { return e.people.length >= D.people.length; };
  App.evColor = function (e) { return App.isFamily(e) ? D.family : App.person(e.people[0]); };
  App.timedOn = function (day, pid) {
    var s = App.dayStart(day), e = App.addDays(s, 1);
    return App.events().filter(function (ev) {
      return !ev.allDay && ev.start < e && ev.end > s && (!pid || ev.people.indexOf(pid) > -1);
    }).sort(function (a, b) { return a.start - b.start || b.end - a.end; });
  };
  App.allDayOn = function (day, pid) {
    var s = App.dayStart(day), e = App.addDays(s, 1);
    return App.events().filter(function (ev) {
      return ev.allDay && ev.start < e && ev.end > s && (!pid || ev.people.indexOf(pid) > -1);
    });
  };
  App.leaveBy = function (e) { return e.travel ? new Date(+e.start - e.travel * 60000) : e.start; };
  // The next thing someone needs to act on: earliest upcoming "leave by" today.
  App.nextEvent = function () {
    var now = App.now();
    var list = App.timedOn(now).filter(function (e) { return e.start > now; });
    list.sort(function (a, b) { return App.leaveBy(a) - App.leaveBy(b); });
    return list[0] || null;
  };
  App.findEvent = function (id) {
    return App.events().filter(function (e) { return e.id === id; })[0];
  };

  // ------------------------------------------------------------ chores + weather helpers
  App.currentRoutine = function () {
    var h = App.now().getHours();
    for (var i = 0; i < D.routines.length; i++) if (h >= D.routines[i].from && h < D.routines[i].to) return D.routines[i];
    return D.routines[2];
  };
  // Temperatures are Fahrenheit. Advice thresholds match a Vermont winter.
  App.weatherNow = function () {
    var W = D.weather, h = App.now().getHours();
    var labels = { sun: 'Sunny', moon: 'Clear', partly: 'Partly cloudy', cloud: 'Overcast', rain: 'Rain', snow: 'Snow' };
    var rainAt = -1;
    for (var i = h; i < 24; i++) if (W.p[i] >= 50) { rainAt = i; break; }
    var summary, advice;
    if (rainAt === h) {
      var stop = h; while (stop < 24 && W.p[stop] >= 50) stop++;
      var wet = W.c[h] === 'snow' ? 'Snow' : 'Rain';
      summary = wet + ' until ' + App.fmt.hour(new Date(2000, 0, 1, stop));
      advice = wet === 'Snow' ? 'Boots and gloves' : 'Umbrella weather';
    } else if (rainAt > -1) {
      var wetLater = W.c[rainAt] === 'snow' ? 'Snow' : 'Rain';
      summary = wetLater + ' from ' + App.fmt.hour(new Date(2000, 0, 1, rainAt));
      var soccer = App.timedOn(App.now()).filter(function (e) { return /soccer/i.test(e.title) && e.start > App.now(); })[0];
      advice = wetLater === 'Snow' ? 'Boots and gloves' : (soccer ? 'Pack a rain jacket for soccer' : 'Grab a rain jacket');
    } else {
      var cond = labels[W.c[h]] || 'Cloudy', t = W.t[h];
      if (t <= 32) { summary = cond + ' and cold'; advice = 'Winter coat weather'; }
      else if (t < 50) { summary = cond + ' and cool'; advice = 'Jacket weather'; }
      else if (t < 70) { summary = cond + ' and mild'; advice = 'Light layers'; }
      else { summary = cond + ' and warm'; advice = 'T-shirt weather'; }
    }
    return { temp: W.t[h], cond: W.c[h], label: labels[W.c[h]], hi: W.hi, lo: W.lo, summary: summary, advice: advice, hour: h };
  };
  App.hourly = function (count) {
    var W = D.weather, h = App.now().getHours(), out = [];
    for (var i = 0; i < count; i++) {
      var x = (h + i) % 24;
      out.push({ h: x, t: W.t[x], c: W.c[x], p: W.p[x], label: i === 0 ? 'Now' : ((x % 12 || 12) + (x >= 12 ? 'p' : 'a')) });
    }
    return out;
  };

  // ------------------------------------------------------------ router
  App.register = function (name, view) { App.views[name] = view; };
  // Views are built once and kept laid out (hidden with content-visibility), so switching tabs
  // only has to paint. A view is rebuilt when its data changed ('data'/'time' events) or, for
  // time-sensitive views (minutely: true), when the minute has rolled over since it was built.
  function minuteKey() { return Math.floor(App.now().getTime() / 60000); }
  function build(name, opts) {
    var view = App.views[name];
    view.show($('#view-' + name), opts || {});
    view._built = true; view._dirty = false; view._min = minuteKey();
  }
  App.go = function (name, opts) {
    opts = opts || {};
    // A live page must not build a view before its first snapshot.
    if (!started && document.documentElement.getAttribute('data-homehq-service') === '1') return;
    var prev = App.current;
    if (!App.views[name]) name = 'home';
    if (prev && prev !== name && App.views[prev].hide) App.views[prev].hide();
    App.$$('.view').forEach(function (v) { v.classList.toggle('is-active', v.dataset.view === name); });
    App.$$('.rail-item').forEach(function (b) { b.classList.toggle('is-active', b.dataset.go === name); });
    App.current = name;
    var view = App.views[name];
    if (!view._built || view._dirty || opts.rerender || (view.minutely && view._min !== minuteKey())) build(name, opts);
    else if (view.resume) view.resume($('#view-' + name), opts);
    if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
    App.emit('navigate', { name: name, prev: prev });
  };
  // Build a hidden view and lay it out now (cached by content-visibility; no paint happens).
  function prebuild(name) {
    var el = $('#view-' + name), view = App.views[name];
    build(name);
    if (view.hide) view.hide();
    el.classList.add('is-warming');
    el.offsetHeight;
    el.classList.remove('is-warming');
  }
  // Pre-build (startup) and re-build (after data changes) hidden views in the background, one per
  // slot, so navigating to them never pays the rebuild cost.
  var refreshTimer = null;
  function refreshStale(delay) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function next() {
      var name = Object.keys(App.views).filter(function (k) {
        var v = App.views[k];
        return k !== App.current && (!v._built || v._dirty);
      })[0];
      if (!name) return;
      prebuild(name);
      refreshTimer = setTimeout(next, 400);
    }, delay);
  }
  function markStale() {
    Object.keys(App.views).forEach(function (k) { if (k !== App.current) App.views[k]._dirty = true; });
    refreshStale(1500);
  }
  App.on('data', markStale);
  App.on('time', markStale);
  App.rerender = function () {
    if (App.current) App.views[App.current].show($('#view-' + App.current), { rerender: true });
  };
  // Tell views data changed. When `rerender` is true the current view is rebuilt below,
  // so its own data listener must not paint the same screen a second time.
  App.dataChanged = function (rerender) {
    App._renderingCurrent = !!rerender;
    try { App.emit('data'); } finally { App._renderingCurrent = false; }
    if (rerender) App.rerender();
  };

  // ------------------------------------------------------------ toasts (single, with undo)
  var toastTimer;
  App.toast = function (html, opts) {
    opts = opts || {};
    var box = $('#toasts');
    box.innerHTML = '';
    clearTimeout(toastTimer);
    var ms = opts.ms || 5000;
    var t = document.createElement('div');
    t.className = 'toast' + (opts.tone ? ' toast--' + opts.tone : '');
    t.style.setProperty('--ms', ms + 'ms');
    t.innerHTML = (opts.icon ? App.icon(opts.icon, 26) : '') + '<span class="toast-msg">' + html + '</span>' +
      (opts.undo ? '<button class="toast-undo">' + App.icon('undo', 22) + 'Undo</button>' : '');
    box.appendChild(t);
    t.classList.add('is-in');
    function kill() { t.remove(); }
    toastTimer = setTimeout(kill, ms);
    if (opts.undo) t.querySelector('.toast-undo').addEventListener('click', function () { clearTimeout(toastTimer); opts.undo(); kill(); });
  };

  // ------------------------------------------------------------ sheets (modal cards)
  App.sheet = function (html, opts) {
    opts = opts || {};
    var layer = $('#sheetLayer');
    layer.innerHTML = '<div class="sheet-scrim"></div><div class="sheet ' + (opts.cls || '') + '">' +
      '<button class="sheet-x" data-close aria-label="Close">' + App.icon('x', 28) + '</button>' + html + '</div>';
    layer.classList.add('is-open');
    function close() {
      if (!layer.classList.contains('is-open')) return;
      layer.classList.remove('is-open');
      if (opts.onClose) opts.onClose();
      layer.innerHTML = '';
    }
    App.closeSheet = close;
    layer.querySelector('.sheet-scrim').addEventListener('click', close);
    App.$$('[data-close]', layer).forEach(function (b) { b.addEventListener('click', close); });
    if (opts.onMount) opts.onMount(layer.querySelector('.sheet'), close);
    return close;
  };
  App.closeSheet = function () {};

  // Stage-local coordinates for an element's center (stage may be scaled on desktop)
  App.centerOf = function (el) {
    var stage = $('#stage').getBoundingClientRect(), r = el.getBoundingClientRect(), k = stage.height / 800;
    return { x: (r.left + r.width / 2 - stage.left) / k, y: (r.top + r.height / 2 - stage.top) / k };
  };

  // ------------------------------------------------------------ swipe
  // Horizontal drag for touch, mouse and pen. Touch Events drive fingers so a canceled
  // pointer stream does not lose the swipe; Pointer Events drive mouse and pen. Track
  // one contact only: an extra finger (or a noisy touch panel) must not cancel the first
  // finger. Call consumedClick() at the start of the element's click handler so the
  // click after a drag does not count as a tap.
  App.swipe = function (el, onSwipe) {
    var drag = null, swipeClick = false;
    function start(id, x, y) { drag = { id: id, x: x, y: y, lx: x, ly: y }; }
    function move(id, x, y) {
      if (!drag || drag.id !== id) return;
      drag.lx = x; drag.ly = y;
    }
    function finish(cancelled) {
      var d = drag;
      drag = null;
      if (!d) return;
      var dx = d.lx - d.x, dy = d.ly - d.y;
      // A browser cancel after a clear horizontal move still counts. A normal lift
      // needs a longer drag so a tap with a little finger movement is still a tap.
      var min = cancelled ? 12 : 45;
      if (Math.abs(dx) < min || Math.abs(dx) < Math.abs(dy) * 1.2) return;
      swipeClick = true;
      onSwipe(dx < 0 ? 1 : -1);
    }
    function findTouch(list, id) {
      for (var i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
      return null;
    }
    el.addEventListener('touchstart', function (e) {
      swipeClick = false;
      if (e.touches.length > 1) return; // an extra finger: keep the first drag
      var t = e.changedTouches[0];
      if (t) start(t.identifier, t.clientX, t.clientY);
    }, { passive: true });
    el.addEventListener('touchmove', function (e) {
      if (!drag) return;
      var t = findTouch(e.touches, drag.id);
      if (!t) return;
      move(drag.id, t.clientX, t.clientY);
      var dx = drag.lx - drag.x, dy = drag.ly - drag.y;
      if (Math.abs(dx) > 12 && Math.abs(dx) >= Math.abs(dy) && e.cancelable) e.preventDefault();
    }, { passive: false });
    function touchEnd(e) {
      if (!drag) return;
      if (e.type === 'touchcancel') { finish(true); return; }
      var t = findTouch(e.changedTouches, drag.id);
      if (!t) return;
      move(drag.id, t.clientX, t.clientY);
      finish(false);
    }
    el.addEventListener('touchend', touchEnd, { passive: true });
    el.addEventListener('touchcancel', touchEnd, { passive: true });

    // Mouse and pen use Pointer Events. Touch is skipped here so a gesture runs once.
    el.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'touch' || e.isPrimary === false) return;
      swipeClick = false;
      start(e.pointerId, e.clientX, e.clientY);
    });
    el.addEventListener('pointermove', function (e) {
      if (e.pointerType === 'touch') return;
      move(e.pointerId, e.clientX, e.clientY);
    });
    function pointerEnd(e) {
      if (e.pointerType === 'touch' || !drag || e.pointerId !== drag.id) return;
      if (e.type === 'pointerup') move(e.pointerId, e.clientX, e.clientY);
      finish(e.type === 'pointercancel');
    }
    // Listen on window so a mouse drag that ends outside the element still completes.
    window.addEventListener('pointerup', pointerEnd);
    window.addEventListener('pointercancel', pointerEnd);
    return {
      consumedClick: function () { var s = swipeClick; swipeClick = false; return s; },
      reset: function () { drag = null; swipeClick = false; }
    };
  };

  // ------------------------------------------------------------ press-and-hold
  App.hold = function (el, ms, cb) {
    var t = null;
    el.style.setProperty('--hold', ms + 'ms');
    el.addEventListener('pointerdown', function () {
      if (cb.enabled && !cb.enabled()) return;
      el.classList.add('is-holding');
      t = setTimeout(function () { t = null; el.classList.remove('is-holding'); cb.done(); }, ms);
    });
    function cancel(e) {
      if (!t) return;
      clearTimeout(t); t = null;
      el.classList.remove('is-holding');
      if (cb.cancel && e.type === 'pointerup') cb.cancel();
    }
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointerleave', cancel);
    el.addEventListener('pointercancel', cancel);
  };

  // ------------------------------------------------------------ modes: day / ambient / night
  App.setMode = function (m) {
    var prev = App.mode;
    var stage = $('#stage');
    App.mode = m;
    stage.dataset.mode = m;
    App.emit('mode', m);
    // Waking from the screensaver or night screen is a good time to refresh live data.
    if ((m === 'day' || m === 'nightdash') && (prev === 'ambient' || prev === 'night' || prev === 'nightdash')) App.emit('wake');
  };

  // ------------------------------------------------------------ idle
  App.idle = { home: 60, ambient: 120 };
  var idleSec = 0;
  function settle(mode) {
    App.closeSheet();
    App.go('home');
    App.setMode(mode);
  }
  function onIdleTick() {
    if (!started) return; // Do not let the boot screen drift into ambient mode.
    idleSec++;
    var blocked = $('#takeover').classList.contains('is-open');
    var night = App.isNight();
    // On live pages the clock starts and ends the night screen, even when the
    // photo screensaver is already up. The static demo keeps its manual buttons.
    if (D.live) {
      if (night && App.mode === 'ambient') { App.setMode('night'); return; }
      if (!night && (App.mode === 'night' || App.mode === 'nightdash')) {
        settle('day');
        return;
      }
    }
    if (App.mode === 'nightdash' && idleSec >= 20) { App.setMode('night'); return; }
    if (App.mode !== 'day' || blocked) return;
    if (idleSec === App.idle.home && App.current !== 'home') { App.closeSheet(); App.go('home'); }
    if (idleSec >= App.idle.ambient) settle(night ? 'night' : 'ambient');
  }
  App.resetIdle = function () { idleSec = 0; };

  // ------------------------------------------------------------ stage scaling
  // Designed at 1280×800. Screens wider than 16:10 (e.g. 1920×1080 frames) widen the stage to their
  // aspect instead of pillarboxing; narrower screens letterbox as before.
  var STAGE_H = 800, STAGE_MIN_W = 1280;
  function fit() {
    var stage = $('#stage');
    var w = Math.max(STAGE_MIN_W, Math.round(STAGE_H * window.innerWidth / window.innerHeight));
    stage.style.setProperty('--stage-w', w + 'px');
    var s = Math.min(window.innerWidth / w, window.innerHeight / STAGE_H);
    stage.style.transform = Math.abs(s - 1) < 0.01 ? '' : 'scale(' + s + ')';
  }

  // ------------------------------------------------------------ clock tick
  var lastMin = -1;
  function tick() {
    var n = App.now();
    App.emit('second', n);
    var bootClock = document.getElementById('bootClock');
    if (bootClock) bootClock.textContent = App.fmt.time(n) + ' · ' + App.fmt.day(n) + ' ' + n.getDate();
    if (n.getMinutes() !== lastMin) {
      lastMin = n.getMinutes();
      $('#railClock').innerHTML = '<b>' + App.fmt.time(n, false) + '</b><span>' + App.fmt.ampm(n) + '</span>';
      App.emit('minute', n);
    }
    onIdleTick();
  }

  // ------------------------------------------------------------ boot
  // A live page waits for its first snapshot (see live.js) before it builds any view.
  // The static demo has no data service, so it starts at once with the demo data.
  var started = false;
  App.boot = function () {
    if (started) return;
    started = true;
    // A live page starts in the clock's current mode; the static demo stays in day.
    App.setMode(D.live && App.isNight() ? 'night' : 'day');
    App.resetIdle();
    App.go(location.hash.slice(1) || 'home');
    refreshStale(1500);
    // The prototype drawer is for the static demo only.
    if (!D.live && document.documentElement.getAttribute('data-homehq-service') !== '1') {
      setTimeout(function () { App.toast('Tip: press and hold the <b>clock</b> in the sidebar for demo controls', { ms: 6000, icon: 'bolt' }); }, 1200);
    }
  };

  App.start = function () {
    App.setTime(null); // real clock by default; the static demo drawer can still set a fake time
    fit();
    window.addEventListener('resize', fit);
    // Switch tabs the instant a finger lands (pointerdown), not on release. Keyboard "clicks"
    // (detail === 0) still work.
    $('#rail').addEventListener('pointerdown', function (e) {
      var b = e.target.closest('[data-go]');
      if (b && e.button === 0) App.go(b.dataset.go);
    });
    $('#rail').addEventListener('click', function (e) {
      var b = e.target.closest('[data-go]');
      if (b && e.detail === 0) App.go(b.dataset.go);
    });
    document.addEventListener('pointerdown', App.resetIdle, true);
    window.addEventListener('hashchange', function () { App.go(location.hash.slice(1)); });
    tick();
    setInterval(tick, 1000);
    App.emit('ready');
    if (document.documentElement.getAttribute('data-homehq-service') !== '1') App.boot();
  };
  document.addEventListener('DOMContentLoaded', function () { App.start(); });
})();
