// Ambient (idle photo frame) and Night (dim red clock) overlays.
(function () {
  'use strict';
  var D = window.DATA, $ = App.$;
  var amb = { show: null, swipe: null }, shiftTimer = null;

  // Live screens keep the real calendar, not the demo "busy" and "empty" day filters.
  function screenEvents() { return D.live ? D.events : App.events(); }
  function firstTimedOn(day) {
    var s = App.dayStart(day), e = App.addDays(s, 1);
    return screenEvents().filter(function (ev) { return !ev.allDay && ev.start < e && ev.end > s; })
      .sort(function (a, b) { return a.start - b.start || b.end - a.end; })[0] || null;
  }

  function byStart(a, b) { return a.start - b.start || b.end - a.end; }
  // The next real event, including tomorrow and later. App.nextEvent() only looks at today,
  // which leaves the screensaver empty on quiet days. A timed event later today beats an
  // all-day event that started at midnight.
  function nextUp() {
    var now = App.now(), endOfDay = App.addDays(App.dayStart(now), 1);
    var list = screenEvents().filter(function (e) { return e.end > now; });
    var timedToday = list.filter(function (e) { return !e.allDay && e.start < endOfDay; }).sort(byStart)[0];
    if (timedToday) return timedToday;
    var allDayToday = list.filter(function (e) { return e.allDay && e.start <= now; }).sort(byStart)[0];
    if (allDayToday) return allDayToday;
    return list.sort(byStart)[0] || null;
  }
  function dayLabel(d, now) {
    if (App.sameDay(d, now)) return 'Today';
    if (App.sameDay(d, App.addDays(now, 1))) return 'Tomorrow';
    if (d.getFullYear() !== now.getFullYear()) return App.fmt.monthShort(d) + ' ' + d.getDate() + ', ' + d.getFullYear();
    var days = Math.round((App.dayStart(d) - App.dayStart(now)) / 864e5);
    return days > 6 ? App.fmt.monthShort(d) + ' ' + d.getDate() : App.fmt.dayShort(d);
  }
  function eventWhen(e, now) {
    if (e.allDay) return e.start <= now ? 'All day' : dayLabel(e.start, now) + ' · all day';
    if (e.start <= now) return 'Now';
    var t = App.fmt.time(e.start);
    return App.sameDay(e.start, now) ? t : dayLabel(e.start, now) + ' · ' + t;
  }

  // Say it when the screensaver is not showing live data or the clock is faked.
  // Silence means live data and the real clock.
  function sourceNote(cls) {
    var state = D.live ? D.live.source : (D.liveState || 'loading');
    var notes = [];
    if (state === 'loading') notes.push('Loading live data…');
    else if (state === 'stale') notes.push('Offline · last update ' + (D.live && D.live.updated ? App.fmt.time(new Date(D.live.updated)) : 'unknown'));
    else if (state !== 'live') notes.push('Demo data · live data unavailable');
    if (App.demoTime && App.demoTime()) notes.push('Demo time');
    return notes.length ? '<div class="' + cls + '">' + notes.join(' · ') + '</div>' : '';
  }

  function lockLine() {
    if (!D.live) return '';
    var locks = D.devices.filter(function (d) { return d.type === 'lock'; });
    if (!locks.length) return '';
    var known = locks.filter(function (d) { return d.available !== false; });
    var unknown = locks.length - known.length;
    if (!known.length) return '<div class="nt-lock">' + App.icon('lock', 20) + ' Lock state unavailable</div>';
    var unlocked = known.filter(function (d) { return !d.locked; });
    var text = unlocked.length > 1 ? unlocked.length + ' doors unlocked' : unlocked.length ? App.esc(unlocked[0].name) + ' unlocked' : 'House locked';
    if (unknown) text += ' · ' + unknown + ' unknown';
    return '<div class="nt-lock">' + App.icon(unlocked.length ? 'unlock' : 'lock', 20) + ' ' + text + '</div>';
  }

  function ambientInfo() {
    var n = App.now(), w = App.weatherNow(), next = nextUp();
    var noWeather = !!(D.live && !D.weatherLive);
    var wx = noWeather
      ? '<div class="amb-wx amb-wx--missing">' + App.icon('cloud', 44) + '<small>Weather unavailable</small></div>'
      : '<div class="amb-wx">' + App.icon(w.cond, 44) + '<span class="num">' + w.temp + '°</span><small>' + w.summary + '</small></div>';
    return '<div class="amb-clock"><div class="amb-time num">' + App.fmt.time(n, false) + '</div>' +
      '<div class="amb-date">' + App.fmt.day(n) + ', ' + App.fmt.month(n) + ' ' + n.getDate() + '</div></div>' +
      '<div class="amb-right">' + wx +
      (next ? '<div class="amb-next" style="' + App.pstyle(App.evColor(next)) + '"><i></i><span class="amb-next-t">' + App.esc(next.title) + ' · ' + eventWhen(next, n) + '</span></div>' : '') +
      sourceNote('amb-src') +
      '</div>';
  }
  function nightInfo() {
    var n = App.now(), tomorrow = App.addDays(n, n.getHours() < 6 ? 0 : 1);
    var first = firstTimedOn(tomorrow), w = App.weatherNow();
    var wx = D.live && !D.weatherLive ? '' : App.icon(w.cond, 26) + ' ' + w.temp + '° · ';
    return '<div class="nt-time num">' + App.fmt.time(n, false) + '</div>' +
      '<div class="nt-line">' + wx + (first ? 'First up ' + App.fmt.rel(first.start).toLowerCase() + ': <b>' + App.esc(first.title) + '</b> ' + App.fmt.time(first.start) + ' · ' + App.person(first.people[0]).name : 'Nothing early tomorrow') + '</div>' +
      lockLine() +
      sourceNote('nt-src');
  }

  function paint() {
    if (App.mode === 'ambient') $('#ambient .amb-info').innerHTML = ambientInfo();
    if (App.mode === 'night') $('#night .nt-inner').innerHTML = nightInfo();
  }

  // Nudge static content a few px every minute so nothing sits still for hours (image retention)
  function pixelShift() {
    var x = Math.round(Math.random() * 8 - 4), y = Math.round(Math.random() * 8 - 4);
    App.$$('.amb-info, .nt-inner').forEach(function (el) { el.style.transform = 'translate(' + x + 'px,' + y + 'px)'; });
  }

  App.on('ready', function () {
    var el = $('#ambient');
    el.innerHTML = '<div class="amb-stage"></div><div class="amb-scrim"></div><div class="amb-info"></div>';
    $('#night').innerHTML = '<div class="nt-inner"></div>';
    amb.show = new App.Slideshow($('#ambient .amb-stage'), { layout: 'cover', captions: false, interval: 14000, nav: true });
    // Swipe moves through shown photos. The click after a swipe is ignored; a real tap wakes.
    amb.swipe = App.swipe(el, function (dir) {
      if (dir > 0) amb.show.next(); else amb.show.prev();
    });
    el.addEventListener('click', function () {
      if (amb.swipe.consumedClick()) return;
      App.setMode('day');
      App.go('home');
    });
    $('#night').addEventListener('click', function () { App.setMode('nightdash'); });
  });

  App.on('mode', function (m) {
    clearInterval(shiftTimer);
    if (m === 'ambient') { amb.show.start(); paint(); shiftTimer = setInterval(pixelShift, 60000); }
    else { amb.show.stop(); if (amb.swipe) amb.swipe.reset(); }
    if (m === 'night') { paint(); shiftTimer = setInterval(pixelShift, 60000); }
    // Opening the screensaver is a good moment to replace demo or stale data.
    if ((m === 'ambient' || m === 'night') && App.refreshLive && (!D.live || D.live.source !== 'live')) App.refreshLive();
    App.resetIdle();
  });
  App.on('minute', paint);
  App.on('data', paint);
  App.on('time', paint);
})();
