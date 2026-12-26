// Tasks / chores: live shared list with assignments, stars and a weekly view.
// The static demo keeps its time-of-day routine lanes.
import { applyChores, choreEmoji, choresError, createChoresClient } from '../chores-shared.js';

(function () {
  'use strict';
  var D = window.DATA;
  var V = { el: null, routine: null, pending: {}, assigning: {}, fetching: false, triedLoad: false, loadFailed: false, loadErrorText: '' };
  var liveClient = createChoresClient(function (extra) { return App.apiHeaders(extra || {}); }, function (data) { applyLive(data); });

  function isLive() { return !!D.live; }

  // ------------------------------------------------------------ live chores
  var ROTATE_PERSON = { id: 'rotate', name: 'Take turns', special: 'rotate', color: '#7C3AED', rgb: '124 58 237', ink: '#FFFFFF' };
  var ANYONE_PERSON = { id: 'any', name: 'Anyone', special: 'any', color: '#5B6470', rgb: '91 100 112', ink: '#FFFFFF' };

  function liveData() { return D.liveChores && Array.isArray(D.liveChores.items) ? D.liveChores : null; }
  function livePeople() { return Array.isArray(D.people) ? D.people : []; }
  function personById(id) {
    var list = livePeople();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }
  function personName(id) {
    var p = personById(id);
    return p ? p.name : '';
  }
  function liveItemById(id) {
    var data = liveData();
    if (!data) return null;
    for (var i = 0; i < data.items.length; i++) if (data.items[i].id === id) return data.items[i];
    return null;
  }
  function liveAvatar(p, size) {
    if (p && p.special) {
      return '<span class="avatar ch-special-avatar" style="' + App.pstyle(p) + ';width:' + size + 'px;height:' + size + 'px" aria-hidden="true">' +
        App.icon(p.special === 'rotate' ? 'undo' : 'person', Math.round(size * 0.46)) + '</span>';
    }
    return App.avatar(p, size);
  }
  function liveItemsFor(lane) {
    var data = liveData();
    if (!data) return [];
    return data.items.filter(function (item) { return (item.assign || 'any') === lane; })
      .sort(function (a, b) { return (a.done ? 1 : 0) - (b.done ? 1 : 0); });
  }
  function liveWeek(who) {
    var data = liveData();
    var week = data && Array.isArray(data.week) ? data.week : [];
    var today = data && data.today ? data.today : '';
    var labels = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
    return '<div class="ch-week"><div class="label">This week</div><div class="ch-week-row">' + labels.map(function (d, i) {
      var day = week[i] || { date: '', stars: {} };
      var n = day.stars && day.stars[who] ? day.stars[who] : 0;
      var future = !!day.date && !!today && day.date > today;
      var isToday = !!day.date && day.date === today;
      var cls = future ? 'is-future' : (isToday ? (n ? 'is-hit is-today' : 'is-today') : (n ? 'is-hit' : 'is-miss'));
      var title = (day.date || '') + ': ' + n + ' star' + (n === 1 ? '' : 's');
      return '<span class="' + cls + '" title="' + App.esc(title) + '"><i>' + (n ? n : '') + '</i>' + d + '</span>';
    }).join('') + '</div></div>';
  }
  function liveRowSub(item) {
    if (item.done) {
      var by = item.doneBy ? personById(item.doneBy) : null;
      if (by && item.stars) return '<small>' + App.icon('star', 14, 'i--fill') + '+' + item.stars + ' · ' + App.esc(by.name) + '</small>';
      return '<small>Done</small>';
    }
    if (item.assign === 'rotate') {
      var turn = item.turn ? personById(item.turn) : null;
      return '<small>' + (turn ? App.icon('star', 14, 'i--fill') + App.esc(turn.name) + '’s turn' : 'No one to take a turn') + '</small>';
    }
    if (item.assign === 'any') return '<small>' + App.icon('star', 14, 'i--fill') + 'Pick who did it</small>';
    return '';
  }
  function liveRow(item) {
    var pending = !!V.pending[item.id];
    var label = item.done ? 'Mark ' + item.name + ' as not done' : 'Mark ' + item.name + ' as done';
    var cls = 'ch' + (item.done ? ' is-done' : '') + (pending ? ' is-checking' : '');
    return '<div class="ch-item" data-ch-item="' + App.esc(item.id) + '">' +
      '<button type="button" class="' + cls + '" data-ch="' + App.esc(item.id) + '" aria-label="' + App.esc(label) + '"' + (pending ? ' aria-busy="true"' : '') + '>' +
        '<span class="ch-emoji" aria-hidden="true">' + choreEmoji(item.name) + '<span class="ch-check"><svg viewBox="0 0 24 24" width="30" height="30"><path d="M5 12.5l4.5 4.5L19 7"/></svg></span></span>' +
        '<span class="ch-text"><b>' + App.esc(item.name) + '</b>' + liveRowSub(item) + '</span>' +
      '</button>' +
      '<button type="button" class="ch-assign icon-btn" data-assign="' + App.esc(item.id) + '" aria-label="Change who does ' + App.esc(item.name) + '">' + App.icon('person', 22) + '</button>' +
      '</div>';
  }
  function liveLane(who, p) {
    var list = liveItemsFor(who);
    var done = list.filter(function (item) { return item.done; }).length;
    var all = list.length && done === list.length;
    var isPerson = who !== 'rotate' && who !== 'any';
    var data = liveData();
    var stars = data && data.stars ? (data.stars[who] || 0) : 0;
    var sub = isPerson
      ? '<span class="ch-stars">' + App.icon('star', 18, 'i--fill') + '<span class="num">' + stars + '</span></span>'
      : (who === 'rotate' ? '<span class="ch-sub">In family order</span>' : '<span class="ch-sub">Up for grabs</span>');
    return '<section class="ch-lane' + (all ? ' is-complete' : '') + '" data-lane="' + who + '" style="' + App.pstyle(p) + '">' +
      '<header class="ch-head">' + liveAvatar(p, 42) +
      '<div><b>' + App.esc(p.name) + '</b>' + sub + '</div>' +
      '<div class="ch-ring">' + App.ring(done, list.length || 1, 46) + '<span class="num">' + (all ? '✓' : list.length ? done + '/' + list.length : '–') + '</span></div>' +
      '</header>' +
      '<div class="ch-list">' + (list.length ? list.map(liveRow).join('') : '<div class="ch-none serif"><i>Nothing here</i></div>') +
      (all ? '<div class="ch-alldone serif">All done<i>!</i></div>' : '') + '</div>' +
      (isPerson ? liveWeek(who) : '') +
      '</section>';
  }
  function liveLanes() {
    var lanes = livePeople().map(function (p) { return [p.id, p]; });
    lanes.push(['rotate', ROTATE_PERSON], ['any', ANYONE_PERSON]);
    var cols = lanes.length <= 5 ? lanes.length : 4;
    return '<div class="ch-lanes' + (lanes.length > 5 ? ' is-many' : '') + '" style="--cols:' + cols + '">' +
      lanes.map(function (pair) { return liveLane(pair[0], pair[1]); }).join('') + '</div>';
  }
  function liveShell(body) {
    return '<div class="tasks tasks--live">' +
      '<header class="t-head">' +
        '<div class="t-title"><div class="label">Today <span class="live-demo">Live</span></div><h1 class="serif">Chores</h1></div>' +
      '</header>' + body + '</div>';
  }
  function liveState(title, detail, icon) {
    return '<div class="t-state"><div class="t-state-ic">' + App.icon(icon || 'tasks', 44) + '</div>' +
      '<b class="serif">' + App.esc(title) + '</b><span>' + App.esc(detail) + '</span>' +
      '<button type="button" class="btn btn--ghost" data-retry-chores>Try again</button></div>';
  }
  function renderLive() {
    if (!V.el) return;
    var data = liveData();
    if (!data) {
      if (V.loadFailed) {
        V.el.innerHTML = liveShell(liveState('Chores unavailable', V.loadErrorText || 'Could not load the chores. Check the connection and try again.'));
      } else {
        V.el.innerHTML = liveShell('<div class="t-state"><div class="t-state-ic">' + App.icon('tasks', 44) + '</div><b class="serif">Loading chores…</b><span>Waiting for the chore list.</span></div>');
      }
      return;
    }
    if (!data.available) {
      V.el.innerHTML = liveShell(liveState('Chores unavailable', 'Home Assistant did not answer for the chore list. Check that todo.chores exists and try again.'));
      return;
    }
    if (!data.items.length) {
      V.el.innerHTML = liveShell(liveState('No chores on the list', 'Add chores in Home Assistant. They show here when the list changes.'));
      return;
    }
    var now = App.now();
    var dayLabel = App.fmt.day(now) + ' · ' + App.fmt.monthShort(now) + ' ' + now.getDate();
    var done = data.items.filter(function (item) { return item.done; }).length;
    V.el.innerHTML = '<div class="tasks tasks--live">' +
      '<header class="t-head">' +
        '<div class="t-title"><div class="label">Today · ' + App.esc(dayLabel) + ' <span class="live-demo">Live</span></div><h1 class="serif">Chores</h1></div>' +
        '<div class="t-progress"><span class="num">' + done + '<small>/' + data.items.length + '</small></span><div class="t-bar"><i style="width:' + (data.items.length ? done / data.items.length * 100 : 0) + '%"></i></div><span class="label">done</span></div>' +
      '</header>' + liveLanes() + '</div>';
  }
  function applyLive(data) {
    var next = applyChores(D.liveChores, data);
    if (!next) return false;
    D.liveChores = next;
    return true;
  }
  function liveAfterChange() {
    renderView();
    App.emit('data');
  }
  function liveError(error) {
    App.toast(App.esc(choresError(error)), { tone: 'error', icon: 'tasks', ms: 4500 });
  }
  function loadLive() {
    if (V.fetching) return;
    V.fetching = true;
    V.loadFailed = false;
    V.loadErrorText = '';
    if (V.el && isLive() && !liveData()) renderLive();
    liveClient.read().then(function (data) {
      V.fetching = false;
      applyLive(data);
      liveAfterChange();
    }).catch(function (error) {
      V.fetching = false;
      V.loadFailed = true;
      V.loadErrorText = choresError(error);
      if (isLive()) renderLive();
    });
  }
  function liveComplete(item, by) {
    if (!item || V.pending[item.id]) return;
    V.pending[item.id] = true;
    renderLive();
    liveClient.setDone(item.id, true, by).then(function (data) {
      delete V.pending[item.id];
      var after = liveData();
      renderLive();
      App.emit('data');
      var viewItem = data && data.item ? data.item : null;
      var who = viewItem && viewItem.doneBy ? personById(viewItem.doneBy) : null;
      var allDone = after && after.items.length && after.items.every(function (x) { return x.done; });
      if (allDone) {
        App.toast('<b>All chores done!</b> Great work.', { icon: 'star', ms: 5000 });
        return;
      }
      App.toast('<b>' + App.esc(item.name) + '</b> done' + (who && viewItem.stars ? ' · +' + viewItem.stars + '★ ' + App.esc(who.name) : ''), {
        icon: 'check',
        undo: function () { liveUncomplete(item, true); }
      });
    }).catch(function (error) {
      delete V.pending[item.id];
      renderLive();
      liveError(error);
    });
  }
  function liveUncomplete(item, quiet) {
    if (!item || V.pending[item.id]) return;
    V.pending[item.id] = true;
    renderLive();
    liveClient.setDone(item.id, false).then(function () {
      delete V.pending[item.id];
      renderLive();
      App.emit('data');
      if (!quiet) App.toast('<b>' + App.esc(item.name) + '</b> added back', { icon: 'undo', ms: 2400 });
    }).catch(function (error) {
      delete V.pending[item.id];
      renderLive();
      liveError(error);
    });
  }
  function whoDidItLive(item) {
    var people = livePeople();
    App.sheet(
      '<div class="sheet-pad cs-who-sheet">' +
        '<div class="label">' + choreEmoji(item.name) + ' ' + App.esc(item.name) + '</div>' +
        '<h2 class="serif sheet-h">Who did it?</h2>' +
        (people.length
          ? '<div class="add-who add-who--big' + (people.length > 4 ? ' is-many' : '') + '">' + people.map(function (p) {
              return '<button type="button" class="who-btn" data-by="' + App.esc(p.id) + '" style="' + App.pstyle(p) + '">' + App.avatar(p, 72) + '<span>' + App.esc(p.name) + '</span></button>';
            }).join('') + '</div>'
          : '<p class="sheet-p">No family members are set up.</p>') +
        '<button type="button" class="cs-skip" data-skip>Mark done without a star</button>' +
      '</div>', {
      onMount: function (sheet, close) {
        sheet.addEventListener('click', function (ev) {
          var by = ev.target.closest('[data-by]');
          if (by) { close(); liveComplete(item, by.dataset.by); return; }
          if (ev.target.closest('[data-skip]')) { close(); liveComplete(item); }
        });
      }
    });
  }
  function assignSheet(item) {
    var choices = livePeople().map(function (p) { return { id: p.id, name: p.name, person: p }; });
    choices.push({ id: 'rotate', name: 'Take turns', person: ROTATE_PERSON });
    choices.push({ id: 'any', name: 'Anyone', person: ANYONE_PERSON });
    App.sheet(
      '<div class="sheet-pad cs-assign-sheet">' +
        '<div class="label">' + choreEmoji(item.name) + ' ' + App.esc(item.name) + '</div>' +
        '<h2 class="serif sheet-h">Who does this?</h2>' +
        '<p class="sheet-p">Pick one person, or let the family take turns.</p>' +
        '<div class="cs-assign-grid">' + choices.map(function (choice) {
          var on = item.assign === choice.id;
          return '<button type="button" class="who-btn cs-assign-btn' + (on ? ' is-on' : '') + '" data-assign-to="' + App.esc(choice.id) + '" style="' + App.pstyle(choice.person) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
            liveAvatar(choice.person, 56) + '<span>' + App.esc(choice.name) + '</span></button>';
        }).join('') + '</div>' +
        '<p class="cs-assign-hint">Take turns rotates through the family in list order. Each finished chore earns 1 star for the person who did it.</p>' +
      '</div>', {
      cls: 'cs-assign-modal',
      onMount: function (sheet, close) {
        sheet.addEventListener('click', function (ev) {
          var btn = ev.target.closest('[data-assign-to]');
          if (!btn) return;
          var value = btn.getAttribute('data-assign-to');
          close();
          if (value === item.assign) return;
          liveAssign(item, value);
        });
      }
    });
  }
  function liveAssign(item, value) {
    if (!item || V.assigning[item.id]) return;
    V.assigning[item.id] = true;
    liveClient.assign(item.id, value).then(function (data) {
      delete V.assigning[item.id];
      renderLive();
      App.emit('data');
      var viewItem = data && data.item ? data.item : null;
      var assign = viewItem ? viewItem.assign : value;
      var msg = assign === 'rotate' ? '<b>' + App.esc(item.name) + '</b> · take turns'
        : assign === 'any' ? '<b>' + App.esc(item.name) + '</b> · anyone'
        : '<b>' + App.esc(item.name) + '</b> · ' + App.esc(personName(assign) || 'assigned');
      App.toast(msg, { icon: 'tasks', ms: 2600 });
    }).catch(function (error) {
      delete V.assigning[item.id];
      liveError(error);
    });
  }
  function onClickLive(e) {
    var t;
    if ((t = e.target.closest('[data-retry-chores]'))) {
      V.triedLoad = true;
      loadLive();
      return;
    }
    if ((t = e.target.closest('[data-assign]'))) {
      var assignItem = liveItemById(t.dataset.assign);
      if (assignItem) assignSheet(assignItem);
      return;
    }
    if ((t = e.target.closest('[data-ch]'))) {
      var item = liveItemById(t.dataset.ch);
      if (!item || V.pending[item.id]) return;
      if (item.done) { liveUncomplete(item); return; }
      if (item.assign === 'any') { whoDidItLive(item); return; }
      liveComplete(item);
    }
  }

  // ------------------------------------------------------------ demo chores
  function routine() { return V.routine ? D.routines.filter(function (r) { return r.id === V.routine; })[0] : App.currentRoutine(); }
  function listFor(who, r) {
    return D.chores.filter(function (c) { return c.r === r.id && c.who === who; })
      .sort(function (a, b) { return (a.done - b.done) || ((b.overdue ? 1 : 0) - (a.overdue ? 1 : 0)); });
  }

  function row(c, p) {
    var pend = V.pending[c.id];
    return '<button class="ch' + (c.done ? ' is-done' : '') + (pend ? ' is-checking' : '') + (c.overdue && !c.done ? ' is-overdue' : '') + '" data-ch="' + c.id + '">' +
      '<span class="ch-emoji">' + c.emoji + '<span class="ch-check"><svg viewBox="0 0 24 24" width="30" height="30"><path d="M5 12.5l4.5 4.5L19 7"/></svg></span></span>' +
      '<span class="ch-text"><b>' + App.esc(c.title) + '</b>' +
      (c.overdue && !c.done ? '<small class="ch-late">Overdue</small>' : c.stars ? '<small>' + App.icon('star', 14, 'i--fill') + c.stars + (c.doneBy ? ' · ' + App.esc(App.person(c.doneBy).name) : '') + '</small>' : (c.doneBy ? '<small>by ' + App.esc(App.person(c.doneBy).name) + '</small>' : '')) +
      '</span>' +
      '</button>';
  }

  function weekGrid(id) {
    var w = D.week[id];
    if (!w) return '';
    var today = (App.now().getDay() + 6) % 7;
    return '<div class="ch-week"><div class="label">This week</div><div class="ch-week-row">' + ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(function (d, i) {
      var cls = i > today ? 'is-future' : i === today ? 'is-today' : (w[i] ? 'is-hit' : 'is-miss');
      return '<span class="' + cls + '"><i></i>' + d + '</span>';
    }).join('') + '</div></div>';
  }

  function lane(who, r) {
    var p = App.person(who), list = listFor(who, r);
    var done = list.filter(function (c) { return c.done; }).length;
    var all = list.length && done === list.length;
    var kid = D.stars[who] != null;
    return '<section class="ch-lane' + (all ? ' is-complete' : '') + '" data-lane="' + who + '" style="' + App.pstyle(p) + '">' +
      '<header class="ch-head">' + App.avatar(p, 42) +
      '<div><b>' + App.esc(who === 'any' ? 'Anyone' : p.name) + '</b>' +
      (kid ? '<span class="ch-stars">' + App.icon('star', 18, 'i--fill') + '<span class="num">' + D.stars[who] + '</span></span>' : '<span class="ch-sub">' + (who === 'any' ? 'Up for grabs' : (list.length ? done + ' of ' + list.length : 'Nothing')) + '</span>') + '</div>' +
      '<div class="ch-ring">' + App.ring(done, list.length || 1, 46) + '<span class="num">' + (all ? '✓' : list.length ? done + '/' + list.length : '–') + '</span></div>' +
      '</header>' +
      '<div class="ch-list">' + (list.length ? list.map(function (c) { return row(c, p); }).join('') : '<div class="ch-none serif"><i>Nothing this ' + (r.id === 'evening' ? 'evening' : r.id === 'morning' ? 'morning' : 'afternoon') + '</i></div>') +
      (all ? '<div class="ch-alldone serif">All done<i>!</i></div>' : '') + '</div>' +
      weekGrid(who) +
      '</section>';
  }

  function renderDemo() {
    var r = routine(), auto = App.currentRoutine();
    var inR = D.chores.filter(function (c) { return c.r === r.id; });
    var done = inR.filter(function (c) { return c.done; }).length;
    var lanes = D.people.map(function (p) { return p.id; }).concat(['any']);
    V.el.innerHTML = '<div class="tasks">' +
      '<header class="t-head">' +
      '<div class="t-title"><div class="label">' + (r.id === auto.id ? 'Right now · ' : '') + r.range + (D.live ? ' <span class="live-demo">Demo</span>' : '') + '</div><h1 class="serif">' + r.name + '</h1></div>' +
      '<div class="seg">' + D.routines.map(function (x) { return '<button class="' + (x.id === r.id ? 'is-on' : '') + '" data-r="' + x.id + '">' + x.name + '</button>'; }).join('') + '</div>' +
      '<div class="t-progress"><span class="num">' + done + '<small>/' + inR.length + '</small></span><div class="t-bar"><i style="width:' + (inR.length ? done / inR.length * 100 : 0) + '%"></i></div><span class="label">done</span></div>' +
      '</header>' +
      '<div class="ch-lanes' + (lanes.length > 5 ? ' is-many' : '') + '">' + lanes.map(function (w) { return lane(w, r); }).join('') + '</div>' +
      '</div>';
  }

  function complete(c, btn, by) {
    var r = routine();
    V.pending[c.id] = true;
    btn.classList.add('is-checking');
    setTimeout(function () {
      delete V.pending[c.id];
      c.done = true;
      if (by) c.doneBy = by;
      var earner = D.stars[c.who] != null ? c.who : (by && D.stars[by] != null ? by : null);
      if (earner && c.stars) D.stars[earner] += c.stars;
      renderDemo();
      App.emit('data');
      var laneList = listFor(c.who, r);
      var laneDone = laneList.every(function (x) { return x.done; });
      var allDone = D.chores.filter(function (x) { return x.r === r.id; }).every(function (x) { return x.done; });
      if (allDone) {
        App.toast('<b>' + r.name + ' routine complete!</b> Everyone crushed it.', { icon: 'star', ms: 5000 });
        return;
      }
      App.toast('<b>' + App.esc(c.title) + '</b> done' + (earner && c.stars ? ' · +' + c.stars + '★ ' + App.esc(App.person(earner).name) : ''), {
        icon: 'check',
        undo: function () {
          c.done = false;
          delete c.doneBy;
          if (earner && c.stars) D.stars[earner] -= c.stars;
          renderDemo();
          App.emit('data');
        }
      });
    }, 350);
  }

  // "Anyone" chores ask who did it, so stars go to the right kid
  function whoDidIt(c, btn) {
    App.sheet('<div class="sheet-pad"><div class="label">' + c.emoji + ' ' + App.esc(c.title) + '</div><h2 class="serif sheet-h">Who did it?</h2>' +
      '<div class="add-who add-who--big' + (D.people.length > 4 ? ' is-many' : '') + '">' + D.people.map(function (p) {
        return '<button class="who-btn" data-by="' + p.id + '" style="' + App.pstyle(p) + '">' + App.avatar(p, 88) + '<span>' + App.esc(p.name) + '</span></button>';
      }).join('') + '</div></div>', {
      onMount: function (s, close) {
        s.addEventListener('click', function (e) {
          var b = e.target.closest('[data-by]');
          if (!b) return;
          close();
          var fresh = V.el.querySelector('[data-ch="' + c.id + '"]');
          complete(c, fresh || btn, b.dataset.by);
        });
      }
    });
  }

  function onClickDemo(e) {
    var t;
    if ((t = e.target.closest('[data-r]'))) { V.routine = t.dataset.r === App.currentRoutine().id ? null : t.dataset.r; return renderDemo(); }
    if ((t = e.target.closest('[data-ch]'))) {
      var c = D.chores.filter(function (x) { return x.id === t.dataset.ch; })[0];
      if (!c || V.pending[c.id]) return;
      if (c.done) {
        c.done = false;
        var earner = D.stars[c.who] != null ? c.who : (c.doneBy && D.stars[c.doneBy] != null ? c.doneBy : null);
        if (earner && c.stars) D.stars[earner] -= c.stars;
        delete c.doneBy;
        renderDemo();
        App.emit('data');
        return;
      }
      if (c.who === 'any') return whoDidIt(c, t);
      complete(c, t);
    }
  }

  function renderView() {
    if (isLive()) renderLive();
    else renderDemo();
  }
  function onClick(e) {
    if (isLive()) onClickLive(e);
    else onClickDemo(e);
  }

  App.register('tasks', {
    show: function (el) {
      if (!V.el) { V.el = el; el.addEventListener('click', onClick); }
      if (isLive()) {
        if (!liveData() && !V.triedLoad) {
          V.triedLoad = true;
          loadLive();
        }
        renderLive();
      } else {
        renderDemo();
      }
    }
  });
  App.on('time', function () { V.routine = null; });
})();
