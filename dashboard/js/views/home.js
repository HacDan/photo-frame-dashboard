// Home / Today: the glanceable overview. Never scrolls.
import { DEFAULT_STORE, newestOpen } from '../shopping-shared.js';

(function () {
  'use strict';
  var D = window.DATA, V = { musicBusy: false, musicStartedAt: 0 };

  function clock() {
    var n = App.now();
    return '<div class="h-time num">' + App.fmt.time(n, false) + '<span class="h-ampm">' + App.fmt.ampm(n) + '</span></div>' +
      '<div class="h-date"><b>' + App.fmt.day(n) + '</b> ' + App.fmt.month(n) + ' ' + n.getDate() + '</div>';
  }

  function weather() {
    var w = App.weatherNow();
    var hours = App.hourly(7);
    var tmin = Math.min.apply(null, hours.map(function (h) { return h.t; }));
    var tmax = Math.max.apply(null, hours.map(function (h) { return h.t; }));
    return '<div class="h-wx-top">' +
      '<span class="h-wx-icon">' + App.icon(w.cond, 60) + '</span>' +
      '<span class="h-wx-temp num">' + w.temp + '°</span>' +
      '<span class="h-wx-meta"><b>' + w.label + '</b><span>H ' + w.hi + '°  L ' + w.lo + '°</span></span>' +
      '</div>' +
      '<div class="h-wx-say"><b>' + w.summary + '.</b> ' + w.advice + '.</div>' +
      '<div class="h-wx-hours">' + hours.map(function (h) {
        var lift = tmax === tmin ? 0 : Math.round((h.t - tmin) / (tmax - tmin) * 8);
        return '<div class="h-hr' + (h.p >= 50 ? ' is-wet' : '') + '"><span class="h-hr-l">' + h.label + '</span>' +
          '<span class="h-hr-i" style="transform:translateY(' + -lift + 'px)">' + App.icon(h.c, 22) + '</span><b>' + h.t + '°</b></div>';
      }).join('') + '</div>';
  }

  function presencePeople() {
    return D.people.filter(function (p) { return p.presence !== false; });
  }

  function presence() {
    var list = presencePeople();
    var size = list.length > 4 ? 28 : 36;
    return list.map(function (p) {
      var sub = p.home ? 'Home' : (p.eta ? '<b>ETA ' + App.esc(p.eta) + ' min</b>' : App.esc(p.status));
      return '<div class="h-who' + (p.home ? ' is-home' : '') + '" style="' + App.pstyle(p) + '">' +
        App.avatar(p, size, p.home ? '' : 'avatar--away') +
        '<span><b>' + App.esc(p.name) + '</b><small>' + sub + '</small></span></div>';
    }).join('');
  }

  function statusText(p) {
    if (p.home) return 'Home';
    if (p.eta) return 'ETA ' + p.eta + ' min';
    return p.status || 'Away';
  }

  // Home/away state for the tracked people on an event (or the whole family).
  // More than two people collapse to counts so the banner stays readable.
  function presenceChips(ids) {
    var list = presencePeople().filter(function (p) { return ids.indexOf(p.id) > -1; });
    if (!list.length) return '';
    if (list.length > 2) {
      var home = list.filter(function (p) { return p.home; }).length;
      var away = list.length - home;
      var bits = [];
      if (home) bits.push(home + ' home');
      if (away) bits.push(away + ' away');
      return '<span class="h-next-presence"><span class="h-next-p h-next-p--sum">' + bits.join(' · ') + '</span></span>';
    }
    return '<span class="h-next-presence">' + list.map(function (p) {
      return '<span class="h-next-p">' + App.avatar(p, 24) + '<b>' + App.esc(p.name) + '</b><span class="h-next-state">' + App.esc(statusText(p)) + '</span></span>';
    }).join('') + '</span>';
  }

  function byStart(a, b) { return a.start - b.start || a.end - b.end; }
  // Meals have their own card. Keep meal-plan events out of Next up so the same
  // dinner does not appear twice on Today.
  function isMealEvent(e) { return !!(D.live && D.dinner && D.dinner.calendar && e.calendar === D.dinner.calendar); }

  // The next family-calendar event: a timed event later today, then today's all-day
  // events, then the next event in the coming week. Presence comes from live people.
  function nextBanner() {
    var now = App.now(), endToday = App.addDays(App.dayStart(now), 1);
    var horizon = App.addDays(App.dayStart(now), 8);
    var all = App.events().filter(function (e) { return !isMealEvent(e) && e.end > now && e.start < horizon; });
    var timedToday = all.filter(function (e) { return !e.allDay && e.start > now && e.start < endToday; })
      .sort(function (a, b) { return App.leaveBy(a) - App.leaveBy(b) || a.start - b.start; });
    if (timedToday.length) return { event: timedToday[0], kind: 'timed' };
    var allDayToday = all.filter(function (e) { return e.allDay && e.start < endToday; }).sort(byStart);
    if (allDayToday.length) return { event: allDayToday[0], kind: 'allday', count: allDayToday.length };
    var futureTimed = all.filter(function (e) { return !e.allDay && e.start >= endToday; }).sort(byStart);
    if (futureTimed.length) return { event: futureTimed[0], kind: 'future' };
    var futureAllDay = all.filter(function (e) { return e.allDay && e.start >= endToday; }).sort(byStart);
    if (futureAllDay.length) return { event: futureAllDay[0], kind: 'future-allday' };
    return null;
  }

  function hero() {
    var now = App.now();
    var next = nextBanner();
    if (!next) {
      var chips = presenceChips(D.ALL);
      return '<div class="h-hero h-hero--empty" data-go="calendar">' +
        '<div class="label label--light">Next up</div>' +
        '<div class="h-hero-title serif">Nothing in the next 7 days.<br><i>Enjoy the quiet.</i></div>' +
        (chips ? '<div class="h-hero-foot">' + chips + '</div>' : '') +
        '</div>';
    }
    var e = next.event, p = App.evColor(e);
    var who = e.people.map(function (id) { return App.person(id).name; });
    var whoText = App.isFamily(e) ? 'Everyone' : who.join(' + ');
    var chips = presenceChips(e.people);
    var isToday = App.sameDay(e.start, now);
    var dayLabel = isToday ? '' : App.fmt.rel(e.start);
    var title = String(e.title || '').trim();
    var titleCls = 'h-hero-title serif' + (title.length > 16 ? ' is-long' : '');
    if (next.kind === 'allday' || next.kind === 'future-allday') {
      var bits = [];
      if (next.kind === 'future-allday') bits.push(dayLabel);
      if (e.loc) bits.push(e.loc);
      if (next.count > 1) bits.push('+' + (next.count - 1) + ' more');
      var meta = bits.length ? '<div class="h-hero-meta">' + App.esc(bits.join(' · ')) + '</div>' : '';
      return '<button class="h-hero" style="' + App.pstyle(p) + '" data-ev="' + e.id + '">' +
        '<div class="h-hero-main">' +
        '  <div class="label label--on">Next up · ' + App.esc(whoText) + '</div>' +
        '  <div class="' + titleCls + '">' + App.esc(title) + '</div>' + meta +
        (chips ? '<div class="h-hero-foot">' + chips + '</div>' : '') +
        '</div>' +
        '<div class="h-hero-count h-hero-count--allday num">All<small>day</small></div>' +
        '</button>';
    }
    var mins = (e.start - now) / 60000;
    var leave = (App.leaveBy(e) - now) / 60000;
    var big = isToday && mins < 100
      ? '<div class="h-hero-count num">' + Math.round(mins) + '<small>min</small></div>'
      : '<div class="h-hero-count num">' + App.fmt.time(e.start, false) + '<small>' + App.fmt.ampm(e.start) + '</small></div>';
    var leavePill = '';
    if (e.travel) {
      if (isToday) {
        leavePill = leave <= 0
          ? '<span class="pill pill--alert"><i class="pulse"></i>Leave now</span>'
          : '<span class="pill' + (leave <= 15 ? ' pill--soon' : '') + '">' + App.icon('car', 20) + 'Leave in ' + App.fmt.mins(leave) + '</span>';
      } else {
        leavePill = '<span class="pill">' + App.icon('car', 20) + 'Leave by ' + App.fmt.time(App.leaveBy(e)) + '</span>';
      }
    }
    var allDay = isToday ? App.allDayOn(now).filter(function (x) { return App.isFamily(x) && !isMealEvent(x); }) : [];
    var allDayLine = allDay.length ? '<div class="h-hero-allday">All day · ' + allDay.map(function (x) { return App.esc(x.title); }).join(' · ') + '</div>' : '';
    var meta = (isToday ? '' : dayLabel + ' · ') + App.fmt.range(e.start, e.end) + (e.loc ? ' · ' + App.esc(e.loc) : '');
    return '<button class="h-hero" style="' + App.pstyle(p) + '" data-ev="' + e.id + '">' +
      '<div class="h-hero-main">' +
      '  <div class="label label--on">Next up · ' + App.esc(whoText) + '</div>' +
      '  <div class="' + titleCls + '">' + App.esc(title) + '</div>' +
      '  <div class="h-hero-meta">' + meta + '</div>' + allDayLine +
      '  <div class="h-hero-foot">' + chips + leavePill + '</div>' +
      '</div>' + big + '</button>';
  }

  function lanes() {
    var now = App.now();
    return D.people.map(function (p) {
      var list = App.allDayOn(now, p.id).filter(function (e) { return !App.isFamily(e) && !isMealEvent(e); })
        .concat(App.timedOn(now, p.id).filter(function (e) { return e.end > now && !isMealEvent(e); }));
      var shown = list.slice(0, D.people.length > 4 ? 1 : 2), more = list.length - shown.length;
      return '<div class="h-lane" style="' + App.pstyle(p) + '">' +
        '<div class="h-lane-head">' + App.avatar(p, D.people.length > 4 ? 24 : 30) + '<b>' + App.esc(p.name) + '</b></div>' +
        (list.length ? shown.map(function (e) {
          var cur = !e.allDay && e.start <= now;
          return '<button class="h-ev' + (cur ? ' is-now' : '') + '" data-ev="' + e.id + '">' +
            '<span class="h-ev-t">' + (e.allDay ? 'All day' : (cur ? 'Now' : App.fmt.time(e.start, false))) + '</span>' +
            '<span class="h-ev-n">' + App.esc(e.title) + '</span></button>';
        }).join('') : '<div class="h-free serif"><i>Free</i> the rest of the day</div>') +
        (more > 0 ? '<button class="h-more" data-go="calendar">+' + more + ' more</button>' : '') +
        '</div>';
    }).join('');
  }

  function ring(done, total, size) {
    var r = size / 2 - 5, c = 2 * Math.PI * r, f = total ? done / total : 0;
    return '<svg class="ring" width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + ' ' + size + '">' +
      '<circle cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" class="ring-bg"/>' +
      '<circle cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" class="ring-fg" stroke-dasharray="' + (c * f) + ' ' + c + '" transform="rotate(-90 ' + size / 2 + ' ' + size / 2 + ')"/></svg>';
  }
  App.ring = ring;

  // Live pages show the live chore list with who has done each chore.
  // Demo mode keeps the routine rings.
  function chores() {
    if (D.live) {
      var c = D.liveChores;
      if (!c || c.available === false) {
        return '<div class="label">Chores</div><div class="h-chores-empty">Chores unavailable</div>';
      }
      var items = c.items || [];
      if (!items.length) {
        return '<div class="label">Chores</div><div class="h-chores-empty">No chores listed</div>';
      }
      var done = items.filter(function (item) { return item.done; }).length;
      return '<div class="label">Chores · ' + done + '/' + items.length + ' done</div><ul class="h-chores-list' + (items.length > 4 ? ' is-many' : '') + '">' +
        items.map(function (item) {
          return '<li' + (item.done ? ' class="is-done"' : '') + '><i></i><span>' + App.esc(item.name || '') + '</span></li>';
        }).join('') + '</ul>';
    }
    var r = App.currentRoutine();
    var who = D.people.map(function (p) { return p.id; }).concat(['any']);
    return '<div class="label">Chores · ' + r.name + '</div><div class="h-rings">' + who.map(function (id) {
      var list = D.chores.filter(function (c) { return c.r === r.id && c.who === id; });
      if (!list.length) return '';
      var done = list.filter(function (c) { return c.done; }).length;
      var p = App.person(id);
      return '<div class="h-ring' + (done === list.length ? ' is-done' : '') + '" style="' + App.pstyle(p) + '">' + ring(done, list.length, 64) +
        '<b class="num">' + (done === list.length ? '✓' : done + '/' + list.length) + '</b><span>' + App.esc(id === 'any' ? 'Anyone' : p.name) + '</span></div>';
    }).join('') + '</div>';
  }

  // Tonight's meal comes from the meal planner calendar on live pages. Demo mode uses
  // its sample meal. There is no cook field.
  function dinner() {
    var d = D.dinner;
    var meal = d && d.meal ? String(d.meal).trim() : '';
    var empty = D.live && d && d.configured === false ? 'No meal calendar' : 'Not planned yet';
    return '<span class="h-dinner-ic">' + App.icon('utensils', 22) + '</span>' +
      '<span class="h-dinner-copy"><span class="label">Tonight’s dinner' + (D.live ? '' : ' <span class="live-demo">Demo</span>') + '</span>' +
      '<span class="h-dinner-meal serif' + (meal ? '' : ' is-empty') + '">' + (meal ? App.esc(meal) : '<i>' + empty + '</i>') + '</span></span>';
  }

  function shopping() {
    var live = !!D.live;
    var list = live
      ? (D.shopping && Array.isArray(D.shopping.items) ? D.shopping.items : [])
      : D.groceries;
    if (live) {
      var open = list.filter(function (g) { return !g.done; });
      var recentLive = newestOpen(list, 2);
      var stores = D.shopping && Array.isArray(D.shopping.stores) && D.shopping.stores.length ? D.shopping.stores : [];
      var storeLine = stores.length
        ? '<div class="h-shop-stores">' + stores.map(function (st) {
            var n = open.filter(function (g) { return (g.store || DEFAULT_STORE) === st.id; }).length;
            return '<span class="h-shop-store"><i>' + App.esc(st.name) + '</i><b class="num">' + n + '</b></span>';
          }).join('') + '</div>'
        : '<div class="h-stat"><span class="num">' + open.length + '</span><small>item' + (open.length === 1 ? '' : 's') + ' to get</small></div>';
      var recentHTML = recentLive.length
        ? '<ul class="h-recent h-recent--live">' + recentLive.map(function (g) {
            var sid = g.store || DEFAULT_STORE;
            var st = stores.filter(function (s) { return s.id === sid; })[0];
            return '<li><span class="h-recent-n">' + App.esc(g.name) + (g.qty > 1 ? ' ×' + g.qty : '') + '</span>' +
              (st && stores.length > 1 ? '<em>' + App.esc(st.name) + '</em>' : '') + '</li>';
          }).join('') + '</ul>'
        : '<div class="h-shop-empty">List is empty</div>';
      return '<div class="label">Shopping' + (!D.shopping ? ' <span class="live-demo">Off</span>' : '') + '</div>' + storeLine + recentHTML;
    }
    var openCount = list.filter(function (g) { return !g.done; }).length;
    var recent = newestOpen(list, 2);
    return '<div class="label">Shopping</div>' +
      '<div class="h-stat"><span class="num">' + openCount + '</span><small>item' + (openCount === 1 ? '' : 's') + ' to get</small></div>' +
      (recent.length ? '<ul class="h-recent">' + recent.map(function (g) {
        return '<li><i></i>' + App.esc(g.name) + '</li>';
      }).join('') + '</ul>' : '');
  }

  function status() {
    var H = D.homeStatus;
    if (H) {
      var liveLights = H.lightsOn || 0;
      var secure = H.hasLocks ? !!H.locked : null;
      var secText = secure == null ? 'No lock' : secure ? 'All locked' : ((H.unlocked && H.unlocked[0]) ? H.unlocked[0] + ' unlocked' : 'Door unlocked');
      var stale = D.live && D.live.source === 'stale';
      var updatedAt = D.live && D.live.updated ? new Date(D.live.updated) : null;
      var updated = updatedAt && !isNaN(+updatedAt) ? 'Updated ' + App.fmt.time(updatedAt) : '';
      return '<div class="label">Home <span class="live-demo" title="' + App.esc(updated) + '">' + (stale ? 'Stale' : 'Live') + '</span></div>' +
        '<div class="h-st-row">' + App.icon('bulb', 24) + '<b class="num">' + liveLights + '</b><span>lights on</span></div>' +
        '<div class="h-st-row' + (secure === false ? ' is-warn' : '') + '">' + App.icon(secure === false ? 'unlock' : 'lock', 24) + '<span>' + App.esc(secText) + '</span></div>';
    }
    var lights = D.devices.filter(function (d) { return d.type === 'light' && d.on; }).length;
    var unlocked = D.devices.filter(function (d) { return d.type === 'lock' && !d.locked; });
    var garage = D.devices.filter(function (d) { return d.type === 'garage'; })[0];
    var garageOpen = garage && garage.state !== 'closed';
    var secure = !unlocked.length && !garageOpen;
    var secText = secure ? 'All locked' : (garageOpen ? 'Garage open' : unlocked[0].name + ' unlocked');
    return '<div class="label">Home</div>' +
      '<div class="h-st-row">' + App.icon('bulb', 24) + '<b class="num">' + lights + '</b><span>lights on</span></div>' +
      '<div class="h-st-row' + (secure ? '' : ' is-warn') + '">' + App.icon(secure ? 'lock' : 'unlock', 24) + '<span>' + App.esc(secText) + '</span></div>';
  }

  // ------------------------------------------------------------ Dance Mode
  // One big play button. The server picks Spotcast or the Spotify integration.
  function renderMusic() {
    var btn = V.el && V.el.querySelector('.h-music');
    if (!btn) return;
    var m = D.music;
    var home = V.el.querySelector('.home');
    if (home) home.classList.toggle('has-music', !!m);
    btn.hidden = !m;
    if (!m) { btn.innerHTML = ''; return; }
    var busy = !!V.musicBusy;
    // A snapshot can arrive just after a tap, before the speaker reports playback.
    // Keep the success state briefly so the card does not flicker back to Play.
    var optimistic = !!V.musicStartedAt && Date.now() - V.musicStartedAt < 20000;
    var playing = (!!m.playing || optimistic) && !busy;
    var setup = m.configured === false;
    var offline = !setup && m.canPlay === false;
    var offlineText = m.reason === 'offline' ? 'Speaker unavailable'
      : m.reason === 'spotify-offline' ? 'Spotify offline'
      : m.reason === 'source' ? 'Not in Spotify' : 'Speaker not found';
    var sub = busy ? 'Starting…'
      : playing ? 'Playing · ' + (m.speaker || 'Living Room')
      : setup ? 'Spotify not set up'
      : offline ? offlineText
      : (m.artist || 'Bluey') + ' · ' + (m.speaker || 'Living Room');
    btn.className = 'h-music' + (busy ? ' is-busy' : playing ? ' is-playing' : setup || offline ? ' is-off' : '');
    btn.disabled = busy;
    btn.setAttribute('aria-label', (m.label || 'Dance Mode') +
      (playing ? ', playing' : setup ? ', Spotify not set up' : ', play on ' + (m.speaker || 'the speaker')));
    btn.innerHTML = '<span class="h-music-copy"><span class="label">Music</span><b>' + App.esc(m.label || 'Dance Mode') + '</b><small>' + App.esc(sub) + '</small></span>' +
      '<span class="h-music-play">' + (playing
        ? '<span class="h-music-eq"><i></i><i></i><i></i></span>'
        : App.icon(busy ? 'music' : 'play', 26)) + '</span>';
  }

  function startMusic() {
    var m = D.music;
    if (!m || V.musicBusy) return;
    if (m.configured === false) {
      App.toast('Spotify is not set up yet. Ask a grown-up to connect it in Home Assistant.', { tone: 'error', icon: 'music', ms: 6000 });
      return;
    }
    if (m.canPlay === false) {
      var why = m.reason === 'source' ? ' is not in Spotify yet.' : ' is not available.';
      App.toast('<b>' + App.esc(m.speaker || 'The living room speaker') + '</b>' + why, { tone: 'error', icon: 'music', ms: 5000 });
      return;
    }
    V.musicBusy = true;
    renderMusic();
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timeout = controller ? setTimeout(function () { controller.abort(); }, 35000) : null;
    fetch('/api/music/play', {
      method: 'POST',
      headers: App.apiHeaders({ 'Content-Type': 'application/json' }),
      body: '{}',
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) {
          var error = new Error((body && body.error) || 'Could not start Dance Mode.');
          error.configured = body && body.configured;
          throw error;
        }
        return body;
      });
    }).then(function (body) {
      V.musicBusy = false;
      m.playing = true;
      V.musicStartedAt = Date.now();
      if (body && body.configured === false) m.configured = false;
      if (App.refreshAfterAction) App.refreshAfterAction(900);
      renderMusic();
      App.toast('Dance Mode is playing on <b>' + App.esc(m.speaker || 'the speaker') + '</b>', { icon: 'music', ms: 3500 });
    }).catch(function (error) {
      V.musicBusy = false;
      if (error.configured === false) m.configured = false;
      renderMusic();
      App.toast(App.esc(error.name === 'AbortError' ? 'The speaker did not answer in time.' : error.message || 'Could not start Dance Mode.'), { tone: 'error', icon: 'music', ms: 6000 });
    }).finally(function () { if (timeout) clearTimeout(timeout); });
  }

  function paint() {
    var el = V.el;
    var home = el.querySelector('.home');
    if (home) home.classList.toggle('is-live', !!D.live);
    var laneGrid = el.querySelector('.h-lanes');
    if (laneGrid) laneGrid.classList.toggle('is-many', D.people.length > 4);
    var presenceEl = el.querySelector('.h-presence');
    if (presenceEl) presenceEl.classList.toggle('is-many', presencePeople().length > 4);
    el.querySelector('.h-clock').innerHTML = clock();
    el.querySelector('.h-weather').innerHTML = weather();
    el.querySelector('.h-presence').innerHTML = presence();
    el.querySelector('.h-hero-slot').innerHTML = hero();
    el.querySelector('.h-lanes').innerHTML = lanes();
    var choresEl = el.querySelector('.h-chores');
    if (choresEl) {
      choresEl.innerHTML = chores();
      choresEl.disabled = false;
    }
    el.querySelector('.h-dinner').innerHTML = dinner();
    el.querySelector('.h-shop').innerHTML = shopping();
    el.querySelector('.h-status').innerHTML = status();
    renderMusic();
    if (V.slides && V.slides.current) photoCaption(V.slides.current);
  }

  function photoCaption(s) {
    var m = App.photoMeta(s.photos[0]);
    V.el.querySelector('.h-photo-cap').innerHTML = '<b>' + (m.onThisDay ? 'On this day · ' : '') + App.esc(m.kicker) + '</b><span>' + App.esc(m.place) + '</span>' + (D.live && !D.photosLive && D.photos.length ? '<span class="live-demo">Demo</span>' : '');
  }

  App.register('home', {
    show: function (el) {
      V.el = el;
      if (!el.firstChild) {
        el.innerHTML = '<div class="home">' +
          '<div class="h-clock" data-go="calendar"></div>' +
          '<div class="h-weather"></div>' +
          '<div class="h-presence"></div>' +
          '<div class="h-main"><div class="h-hero-slot"></div><button class="h-dinner card" type="button" data-go="calendar"></button><div class="h-lanes"></div></div>' +
          '<div class="h-side">' +
          '  <button class="h-photo" type="button" data-open-photo aria-label="Open today’s photo"><div class="h-photo-stage"></div><div class="h-photo-cap"></div></button>' +
          '  <button class="h-music" type="button" data-music hidden></button>' +
          '  <button class="h-chores card" data-go="tasks"></button>' +
          '  <div class="h-duo"><button class="h-shop card" data-go="shopping"></button><button class="h-status card" data-go="control"></button></div>' +
          '</div></div>';
        el.addEventListener('click', function (e) {
          var photoBtn = e.target.closest('[data-open-photo]');
          if (photoBtn) {
            var cur = V.slides && V.slides.current && V.slides.current.photos[0];
            App.go('photos', cur ? { photo: cur } : {});
            return;
          }
          var ev = e.target.closest('[data-ev]');
          if (ev) { App.eventSheet(App.findEvent(ev.dataset.ev)); return; }
          var musicBtn = e.target.closest('[data-music]');
          if (musicBtn) { startMusic(); return; }
          var g = e.target.closest('[data-go]');
          if (g) App.go(g.dataset.go);
        });
        // The Today tile is small (about 470 x 170 px), so the small photo size is enough.
        V.slides = new App.Slideshow(el.querySelector('.h-photo-stage'), { layout: 'cover', captions: false, interval: 12000, small: true, onChange: photoCaption });
      }
      paint();
      V.slides.start();
    },
    resume: function () { V.slides.start(); },
    hide: function () { if (V.slides) V.slides.stop(); }
  });
  // Every minute: just the clock and next-up countdown (cheap, even while hidden). Weather on the hour.
  App.on('minute', function (n) {
    if (!V.el || !V.el.firstChild) return;
    V.el.querySelector('.h-clock').innerHTML = clock();
    V.el.querySelector('.h-hero-slot').innerHTML = hero();
    renderMusic();
    if (n.getMinutes() === 0) { V.el.querySelector('.h-weather').innerHTML = weather(); V.el.querySelector('.h-lanes').innerHTML = lanes(); }
  });
  App.on('data', function () { if (App.current === 'home' && !App._renderingCurrent) paint(); });
})();
