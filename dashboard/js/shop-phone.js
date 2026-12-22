// Phone shopping list. Uses the same /api/shopping list as the frame and listens to the
// live stream so a change on one phone shows on the frame and the other phones.
import {
  AREAS, catalogEntry, catalogMatches, categorize, createShoppingClient, escapeHTML as esc, groupByArea, MAX_QTY, mergeShopping,
  shoppingError, sortActive, sortChecked, stepQty, USUALS
} from './shopping-shared.js';

(function () {
  'use strict';

  var KEY = (function () {
    var m = /[?&]key=([^&]+)/.exec(window.location.search);
    if (!m) return '';
    try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
  })();
  function checkIcon(size) {
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7"/></svg>';
  }
  var CHECK = checkIcon(20);
  var CHECK_SM = checkIcon(14);
  function arrowIcon(up) {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (up ? '<path d="M12 19V5M6 11l6-6 6 6"/>' : '<path d="M12 5v14M6 13l6 6 6-6"/>') + '</svg>';
  }
  var UP = arrowIcon(true);
  var DOWN = arrowIcon(false);

  var el = {
    live: document.getElementById('spLive'),
    liveText: document.getElementById('spLiveText'),
    form: document.getElementById('spAdd'),
    input: document.getElementById('spInput'),
    addBtn: document.getElementById('spAddBtn'),
    count: document.getElementById('spCount'),
    list: document.getElementById('spList'),
    empty: document.getElementById('spEmpty'),
    doneWrap: document.getElementById('spDoneWrap'),
    doneToggle: document.getElementById('spDoneToggle'),
    doneCount: document.getElementById('spDoneCount'),
    doneLabel: document.getElementById('spDoneLabel'),
    doneBody: document.getElementById('spDoneBody'),
    doneList: document.getElementById('spDoneList'),
    clear: document.getElementById('spClear'),
    toast: document.getElementById('spToast'),
    state: document.getElementById('spState'),
    suggest: document.getElementById('spSuggest'),
    usuals: document.getElementById('spUsuals'),
    usualsGrid: document.getElementById('spUsualsGrid'),
    orderOpen: document.getElementById('spOrderOpen'),
    orderDlg: document.getElementById('spOrderDlg'),
    orderList: document.getElementById('spOrderList'),
    orderReset: document.getElementById('spOrderReset'),
    orderError: document.getElementById('spOrderError'),
    orderClose: document.getElementById('spOrderClose'),
    orderCancel: document.getElementById('spOrderCancel'),
    orderSave: document.getElementById('spOrderSave')
  };

  var S = {
    items: [], updated: null, areas: AREAS.slice(), defaultAreas: AREAS.slice(), doneOpen: false, query: '',
    busy: {}, qtyBusy: {}, flashId: '', flashScroll: true,
    loading: false, again: false,
    loaded: false, loadFailed: false, loadError: 0,
    stream: null, adding: false
  };
  var toastTimer = null;
  var orderDraft = [];
  var orderDefault = [];
  var orderBusy = false;
  var client = createShoppingClient(function (extra) {
    if (KEY) extra['X-HomeHQ-Key'] = KEY;
    return extra;
  }, function (data) {
    setNet(true);
    apply(data);
  });

  function setNet(on, label) {
    el.live.className = 'sp-live ' + (on ? 'is-live' : 'is-off');
    el.liveText.textContent = label || (on ? 'Live' : 'Offline');
  }

  function hideToast() {
    el.toast.classList.remove('is-on');
  }
  function showToast(message, undoLabel, undo, ms) {
    el.toast.innerHTML = '';
    var span = document.createElement('span');
    span.textContent = message;
    el.toast.appendChild(span);
    if (undo) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = undoLabel || 'Undo';
      btn.addEventListener('click', function () {
        clearTimeout(toastTimer);
        hideToast();
        undo();
      });
      el.toast.appendChild(btn);
    }
    el.toast.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, ms || 4500);
  }
  function showError(error) {
    showToast(shoppingError(error, 'shopping'), null, null, 5000);
  }

  function byId(id) {
    for (var i = 0; i < S.items.length; i++) if (S.items[i].id === id) return S.items[i];
    return null;
  }

  function activeByName(name) {
    var key = String(name || '').toLowerCase();
    for (var i = 0; i < S.items.length; i++) {
      var g = S.items[i];
      if (!g.done && g.name.toLowerCase() === key) return g;
    }
    return null;
  }

  function onListText(on) {
    return 'On list' + (on.qty > 1 ? ' ×' + on.qty : '');
  }

  function addLabel(name, on) {
    if (!on) return 'Add ' + name;
    return 'Add another ' + name + (on.qty > 1 ? ', qty ' + on.qty : ', on list');
  }

  function sugRowHTML(name, shown, meta, on, isNew) {
    return '<button type="button" class="sp-sug' + (on ? ' is-on' : '') + (isNew ? ' sp-sug--new' : '') + '" data-add="' + esc(name) + '" aria-label="' + esc(addLabel(name, on)) + '">' +
      '<b>' + (isNew ? 'Add “' + esc(shown) + '”' : esc(shown)) + '</b>' +
      '<span class="sp-sug-meta">' + esc(on ? onListText(on) : meta) + '</span>' +
      '<span class="sp-sug-plus" aria-hidden="true">+</span></button>';
  }

  function usualTileHTML(name) {
    var on = activeByName(name);
    return '<button type="button" class="sp-tile' + (on ? ' is-on' : '') + '" data-add="' + esc(name) + '" aria-label="' + esc(addLabel(name, on)) + '">' +
      '<b>' + esc(name) + '</b>' +
      (on ? '<span>' + CHECK_SM + onListText(on) + '</span>' : '') + '</button>';
  }

  // Rebuild the usuals or suggestions only when their content changes, so a poll or
  // another phone's change does not replace a tile under a finger or drop focus.
  var lastQuick = '';
  function focusedQuickAdd() {
    var a = document.activeElement;
    if (!a || a === el.input || !a.getAttribute) return '';
    if (!el.usualsGrid.contains(a) && !el.suggest.contains(a)) return '';
    return a.getAttribute('data-add') || '';
  }
  function restoreQuickFocus(name) {
    if (!name) return;
    var lists = [el.suggest, el.usualsGrid];
    for (var i = 0; i < lists.length; i++) {
      var buttons = lists[i].querySelectorAll('[data-add]');
      for (var j = 0; j < buttons.length; j++) {
        if (buttons[j].getAttribute('data-add') === name) { buttons[j].focus(); return; }
      }
    }
  }
  function paintQuick() {
    var q = S.query.trim();
    var mode = q ? 'suggest' : 'usuals';
    var html;
    if (q) {
      var matches = catalogMatches(q, 5);
      html = matches.map(function (m) {
        return sugRowHTML(m[0], m[0], m[1], activeByName(m[0]), false);
      }).join('');
      if (!catalogEntry(q)) html += sugRowHTML(q, q, categorize(q), null, true);
    } else {
      html = USUALS.map(usualTileHTML).join('');
    }
    var key = mode + '|' + q + '|' + html;
    if (key === lastQuick) return;
    lastQuick = key;
    var focused = focusedQuickAdd();
    if (mode === 'suggest') {
      el.suggest.innerHTML = '<div class="sp-quick-head"><span class="sp-label">Suggestions</span><span class="sp-quick-hint">Tap to add</span></div>' + html;
      el.suggest.hidden = false;
      el.usuals.hidden = true;
    } else {
      el.suggest.hidden = true;
      el.suggest.innerHTML = '';
      el.usuals.hidden = false;
      el.usualsGrid.innerHTML = html;
    }
    if (focused) restoreQuickFocus(focused);
  }

  function rowHTML(g) {
    var busy = !!S.busy[g.id];
    var qtyBusy = !!S.qtyBusy[g.id];
    return '<li class="sp-row' + (busy || qtyBusy ? ' is-busy' : '') + (S.flashId === g.id ? ' is-flash' : '') + '" data-id="' + esc(g.id) + '">' +
      '<button type="button" class="sp-check" data-check="' + esc(g.id) + '" aria-label="Mark ' + esc(g.name) + ' as got"' + (busy ? ' disabled' : '') + '>' +
        '<span class="sp-box">' + CHECK + '</span></button>' +
      '<span class="sp-name"><b>' + esc(g.name) + '</b></span>' +
      '<div class="sp-qty">' +
        '<button type="button" data-qty="-1" data-id="' + esc(g.id) + '" aria-label="Less ' + esc(g.name) + '"' + (g.qty <= 1 || qtyBusy ? ' disabled' : '') + '>−</button>' +
        '<span class="sp-num">' + g.qty + '</span>' +
        '<button type="button" data-qty="1" data-id="' + esc(g.id) + '" aria-label="More ' + esc(g.name) + '"' + (g.qty >= MAX_QTY || qtyBusy ? ' disabled' : '') + '>+</button>' +
      '</div></li>';
  }

  function doneRowHTML(g) {
    return '<li class="sp-row sp-row--done" data-id="' + esc(g.id) + '">' +
      '<span class="sp-done-name">' + esc(g.name) + (g.qty > 1 ? ' ×' + g.qty : '') + '</span>' +
      '<button type="button" class="sp-back" data-revive="' + esc(g.id) + '">Add back</button></li>';
  }

  function areaHTML(group) {
    return '<li class="sp-area" data-area="' + esc(group.cat) + '">' +
      '<div class="sp-area-head"><h2 class="sp-label">' + esc(group.cat) + '</h2><span class="sp-num">' + group.items.length + '</span></div>' +
      '<ul class="sp-area-list">' + group.items.map(rowHTML).join('') + '</ul></li>';
  }

  function paint() {
    var active = sortActive(S.items);
    var checked = sortChecked(S.items);
    var flash = S.flashId;
    S.flashId = '';

    el.count.textContent = S.loaded ? active.length : '–';
    el.list.innerHTML = S.loaded ? groupByArea(active, S.areas).map(areaHTML).join('') : '';
    el.empty.hidden = !(S.loaded && active.length === 0);
    paintState();

    el.doneWrap.hidden = checked.length === 0;
    el.doneCount.textContent = checked.length;
    el.doneToggle.setAttribute('aria-expanded', S.doneOpen ? 'true' : 'false');
    el.doneLabel.textContent = S.doneOpen ? 'Hide' : 'Show';
    el.doneBody.hidden = !S.doneOpen;
    el.doneList.innerHTML = S.doneOpen ? checked.map(doneRowHTML).join('') : '';
    el.clear.textContent = 'Clear ' + checked.length + ' checked item' + (checked.length === 1 ? '' : 's');
    paintQuick();

    if (flash) {
      var row = el.list.querySelector('[data-id="' + flash + '"]');
      if (row) {
        row.classList.add('is-flash');
        if (S.flashScroll && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function paintState() {
    if (S.loaded) {
      el.state.hidden = true;
      el.state.innerHTML = '';
      return;
    }
    el.state.hidden = false;
    el.state.innerHTML = '';
    var b = document.createElement('b');
    b.textContent = S.loadFailed ? 'Could not load the list' : 'Loading the list…';
    el.state.appendChild(b);
    if (!S.loadFailed) return;
    var p = document.createElement('span');
    p.textContent = S.loadError === 401
      ? shoppingError({ status: 401 }, 'shopping')
      : 'Check your connection and try again.';
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Try again';
    retry.addEventListener('click', function () {
      S.loadFailed = false;
      S.loadError = 0;
      paint();
      load();
    });
    el.state.appendChild(p);
    el.state.appendChild(retry);
  }

  function movableAreas(list) {
    return (Array.isArray(list) && list.length ? list : AREAS).filter(function (a) { return a !== 'Other'; });
  }
  function sameAreas(a, b) { return a.join('|') === b.join('|'); }
  function currentOrderAreas() { return movableAreas(S.areas); }
  function defaultOrderAreas() { return movableAreas(S.defaultAreas); }

  function drawOrder() {
    if (!el.orderList) return;
    var current = currentOrderAreas();
    el.orderList.innerHTML = orderDraft.map(function (area, i) {
      return '<li class="sp-order-row" data-area="' + esc(area) + '">' +
        '<span class="sp-order-num sp-num">' + (i + 1) + '</span>' +
        '<b class="sp-order-name">' + esc(area) + '</b>' +
        '<button type="button" class="sp-order-move" data-move="-1" aria-label="Move ' + esc(area) + ' up"' + (i === 0 || orderBusy ? ' disabled' : '') + '>' + UP + '</button>' +
        '<button type="button" class="sp-order-move" data-move="1" aria-label="Move ' + esc(area) + ' down"' + (i === orderDraft.length - 1 || orderBusy ? ' disabled' : '') + '>' + DOWN + '</button>' +
        '</li>';
    }).join('') +
      '<li class="sp-order-row sp-order-row--fixed"><span class="sp-order-num sp-num">' + (orderDraft.length + 1) + '</span><b class="sp-order-name">Other</b><span class="sp-order-fixed">Always last</span></li>';
    el.orderReset.disabled = orderBusy || sameAreas(orderDraft, orderDefault);
    el.orderSave.disabled = orderBusy || sameAreas(orderDraft, current);
    el.orderSave.textContent = orderBusy ? 'Saving…' : 'Save order';
    el.orderClose.disabled = orderBusy;
    el.orderCancel.disabled = orderBusy;
  }

  function setOrderError(message) {
    if (!el.orderError) return;
    el.orderError.textContent = message || '';
    el.orderError.hidden = !message;
  }

  function openOrder() {
    if (!el.orderDlg || !S.loaded) return;
    orderDraft = currentOrderAreas().slice();
    orderDefault = defaultOrderAreas().slice();
    orderBusy = false;
    setOrderError('');
    drawOrder();
    if (el.orderDlg.showModal) el.orderDlg.showModal();
    else el.orderDlg.setAttribute('open', '');
  }

  function closeOrder() {
    if (!el.orderDlg) return;
    if (el.orderDlg.open && el.orderDlg.close) el.orderDlg.close();
    else el.orderDlg.removeAttribute('open');
  }

  function moveOrder(area, dir) {
    if (orderBusy) return;
    var i = orderDraft.indexOf(area);
    var j = i + dir;
    if (i < 0 || j < 0 || j >= orderDraft.length) return;
    orderDraft[i] = orderDraft[j];
    orderDraft[j] = area;
    setOrderError('');
    drawOrder();
    var rows = el.orderList.querySelectorAll('.sp-order-row');
    var row = null;
    for (var k = 0; k < rows.length; k++) if (rows[k].dataset.area === area) { row = rows[k]; break; }
    if (!row) return;
    var same = row.querySelector('[data-move="' + dir + '"]:not(:disabled)');
    var any = row.querySelector('[data-move]:not(:disabled)');
    if (same) same.focus();
    else if (any) any.focus();
  }

  function saveOrder() {
    if (orderBusy || sameAreas(orderDraft, currentOrderAreas())) return;
    orderBusy = true;
    setOrderError('');
    drawOrder();
    client.setAreas(orderDraft.slice()).then(function () {
      orderBusy = false;
      closeOrder();
      paint();
      showToast('Store order saved', null, null, 2600);
    }).catch(function (error) {
      orderBusy = false;
      drawOrder();
      setOrderError(shoppingError(error, 'shopping'));
    });
  }

  function apply(data) {
    var next = mergeShopping({ items: S.items, updated: S.updated, areas: S.areas, defaultAreas: S.defaultAreas }, data);
    if (!next) return false;
    // The server changes the time on every real change. Same time and same area order
    // means the same list.
    var areasChanged = S.areas.join('|') !== next.areas.join('|');
    var defaultsChanged = S.defaultAreas.join('|') !== next.defaultAreas.join('|');
    if (S.loaded && next.updated === S.updated && !areasChanged && !defaultsChanged) return false;
    S.loaded = true;
    S.loadFailed = false;
    S.loadError = 0;
    S.items = next.items;
    S.updated = next.updated;
    S.areas = next.areas;
    S.defaultAreas = next.defaultAreas;
    if (el.orderOpen) el.orderOpen.disabled = false;
    paint();
    return true;
  }

  function load() {
    if (S.loading) { S.again = true; return Promise.resolve(); }
    S.loading = true;
    return client.read().then(function (data) {
      setNet(true);
      apply(data);
    }).catch(function (error) {
      var keyNeeded = error && error.status === 401;
      S.loadFailed = true;
      S.loadError = keyNeeded ? 401 : 0;
      if (!S.loaded) paint();
      setNet(false, keyNeeded ? 'Key needed' : 'Offline');
    }).finally(function () {
      S.loading = false;
      if (S.again) { S.again = false; load(); }
    });
  }

  // Add from the form or from a one-tap usual or suggestion.
  function addByName(raw, fromForm) {
    var name = String(raw || '').trim();
    if (!name) return;
    if (fromForm) {
      if (S.adding) return;
      S.adding = true;
      el.addBtn.disabled = true;
      el.input.value = '';
      S.query = '';
      paintQuick();
      el.input.focus();
    } else if (S.query.trim()) {
      el.input.value = '';
      S.query = '';
      paintQuick();
      el.input.blur();
    }
    client.add(name).then(function (data) {
      var item = data.item;
      if (item) {
        S.flashId = item.id;
        S.flashScroll = !!fromForm;
      }
      paint();
      var msg = item && item.qty > 1
        ? item.name + ' is already on the list (×' + item.qty + ')'
        : 'Added ' + (item ? item.name : name);
      showToast(msg, null, null, 2600);
    }).catch(function (error) {
      if (fromForm) {
        el.input.value = name;
        S.query = name;
        paintQuick();
        el.input.focus();
      }
      showError(error);
    }).finally(function () {
      if (fromForm) {
        S.adding = false;
        el.addBtn.disabled = false;
      }
    });
  }

  function onQuickClick(e) {
    var t = e.target.closest('[data-add]');
    if (t) addByName(t.getAttribute('data-add'), false);
  }

  function checkOff(id) {
    var g = byId(id);
    if (!g || S.busy[id]) return;
    S.busy[id] = true;
    paint();
    client.setDone(id, true).then(function () {
      delete S.busy[id];
      paint();
      showToast(g.name + ' checked off', 'Undo', function () { revive(id, true); }, 4500);
    }).catch(function (error) {
      delete S.busy[id];
      paint();
      showError(error);
    });
  }

  function revive(id, quiet) {
    var g = byId(id);
    if (!g || S.busy[id]) return;
    var name = g.name;
    S.busy[id] = true;
    if (!quiet) paint();
    client.setDone(id, false).then(function (data) {
      delete S.busy[id];
      if (data.item) {
        S.flashId = data.item.id;
        S.flashScroll = true;
      }
      paint();
      if (!quiet) showToast('Added back ' + name, null, null, 2400);
    }).catch(function (error) {
      delete S.busy[id];
      paint();
      showError(error);
    });
  }

  function changeQty(id, delta) {
    var g = byId(id);
    if (!g || S.qtyBusy[id]) return;
    var prev = g.qty;
    var next = stepQty(prev, delta);
    if (next === prev) return;
    S.qtyBusy[id] = true;
    g.qty = next;
    paint();
    client.changeQty(id, delta).then(function () {
      delete S.qtyBusy[id];
      paint();
    }).catch(function (error) {
      delete S.qtyBusy[id];
      var cur = byId(id);
      if (cur && cur.qty === next) cur.qty = prev;
      paint();
      load();
      showError(error);
    });
  }

  function clearDone() {
    var checked = S.items.filter(function (g) { return g.done; });
    if (!checked.length) return;
    client.clearDone().then(function (data) {
      var cleared = Array.isArray(data.cleared) ? data.cleared : [];
      S.doneOpen = false;
      paint();
      if (!cleared.length) return;
      showToast('Cleared ' + cleared.length + ' item' + (cleared.length === 1 ? '' : 's'), 'Undo', function () {
        client.restore(cleared).then(function () {
          paint();
          showToast('Items restored', null, null, 2200);
        }).catch(showError);
      }, 5000);
    }).catch(showError);
  }

  function onListClick(e) {
    var t = e.target.closest('[data-check]');
    if (t) { checkOff(t.getAttribute('data-check')); return; }
    t = e.target.closest('[data-qty]');
    if (t) { changeQty(t.getAttribute('data-id'), Number(t.getAttribute('data-qty'))); return; }
    t = e.target.closest('[data-revive]');
    if (t) revive(t.getAttribute('data-revive'));
  }

  function connectStream() {
    if (!window.EventSource || S.stream) return;
    var url = '/api/events' + (KEY ? '?key=' + encodeURIComponent(KEY) : '');
    var stream;
    try { stream = new EventSource(url); } catch (e) { return; }
    S.stream = stream;
    stream.onopen = function () {
      setNet(true);
      load();
    };
    stream.addEventListener('shopping', function (event) {
      var data;
      try { data = JSON.parse(event.data); } catch (e) { return; }
      if (data && Array.isArray(data.items)) {
        setNet(true);
        apply(data);
      }
    });
    stream.onerror = function () {
      // EventSource reconnects by itself. Keep the list usable while it does.
      setNet(false);
    };
  }

  el.form.addEventListener('submit', function (event) {
    event.preventDefault();
    addByName(el.input.value, true);
  });
  el.input.addEventListener('input', function () {
    S.query = el.input.value;
    paintQuick();
  });
  el.suggest.addEventListener('click', onQuickClick);
  el.usualsGrid.addEventListener('click', onQuickClick);
  el.list.addEventListener('click', onListClick);
  el.doneList.addEventListener('click', onListClick);
  el.doneToggle.addEventListener('click', function () {
    S.doneOpen = !S.doneOpen;
    paint();
  });
  el.clear.addEventListener('click', clearDone);

  if (el.orderOpen) el.orderOpen.addEventListener('click', openOrder);
  if (el.orderDlg) {
    el.orderDlg.addEventListener('click', function (event) {
      var move = event.target.closest ? event.target.closest('[data-move]') : null;
      if (move) {
        var row = move.closest('.sp-order-row');
        if (row) moveOrder(row.dataset.area, Number(move.getAttribute('data-move')));
        return;
      }
      if (event.target === el.orderDlg) {
        var r = el.orderDlg.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) {
          if (!orderBusy) closeOrder();
        }
      }
    });
    el.orderDlg.addEventListener('cancel', function (event) {
      if (orderBusy) event.preventDefault();
    });
    el.orderClose.addEventListener('click', function () { if (!orderBusy) closeOrder(); });
    el.orderCancel.addEventListener('click', function () { if (!orderBusy) closeOrder(); });
    el.orderReset.addEventListener('click', function () {
      if (orderBusy) return;
      orderDraft = orderDefault.slice();
      setOrderError('');
      drawOrder();
      if (!el.orderSave.disabled) el.orderSave.focus();
    });
    el.orderSave.addEventListener('click', saveOrder);
  }

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) { load(); connectStream(); }
  });
  window.addEventListener('online', function () { load(); connectStream(); });
  window.addEventListener('offline', function () { setNet(false); });
  window.addEventListener('pagehide', function () {
    if (S.stream) { S.stream.close(); S.stream = null; }
  });
  window.addEventListener('pageshow', function () {
    S.query = el.input.value || '';
    paintQuick();
    load();
    connectStream();
  });

  S.query = el.input.value || '';
  paint();
  load();
  connectStream();
  setInterval(function () { if (!document.hidden) load(); }, 15000);
})();
