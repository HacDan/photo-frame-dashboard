// Shopping: shared live list (frame) or demo list, with quick-add and usuals.
import { AREAS, DEFAULT_STORE, STORES, catalogEntry, catalogMatches, categorize, createShoppingClient, groupByArea, mergeShopping, shoppingError, stepQty, USUALS } from '../shopping-shared.js';

(function () {
  'use strict';
  var D = window.DATA;
  var V = { el: null, store: 'all', query: '', drawer: false, pending: {}, flash: null, qtyBusy: {}, moving: {} };
  var liveClient = createShoppingClient(function (extra) { return App.apiHeaders(extra || {}); }, function (data) { applyLive(data); });

  function isLive() { return !!D.live; }
  function liveList() { return D.shopping && Array.isArray(D.shopping.items) ? D.shopping.items : []; }
  function allItems() { return isLive() ? liveList() : D.groceries; }
  function liveStores() {
    var list = D.shopping && D.shopping.stores;
    return Array.isArray(list) && list.length ? list : STORES;
  }
  function activeStore() {
    var stores = liveStores();
    for (var i = 0; i < stores.length; i++) if (stores[i].id === V.store) return stores[i];
    return stores[0] || { id: DEFAULT_STORE, name: 'Grocery', place: '', areas: AREAS.slice(), defaultAreas: AREAS.slice() };
  }
  function activeStoreId() { return activeStore().id; }
  function inStore(g) {
    if (isLive()) return (g.store || DEFAULT_STORE) === activeStoreId();
    return V.store === 'all' || g.store === V.store;
  }
  function byId(id) { return allItems().filter(function (x) { return x.id === id; })[0]; }
  function open() { return allItems().filter(function (g) { return !g.done && inStore(g); }); }
  function done() { return allItems().filter(function (g) { return g.done && inStore(g); }); }

  function catOf(g) { return g.cat || categorize(g.name); }
  function find(name, isDone) {
    return allItems().filter(function (g) { return (!isLive() || inStore(g)) && !!g.done === isDone && g.name.toLowerCase() === name.toLowerCase(); })[0];
  }
  function otherStore(g) {
    if (!isLive()) return null;
    var cur = g.store || DEFAULT_STORE;
    var stores = liveStores();
    for (var i = 0; i < stores.length; i++) if (stores[i].id !== cur) return stores[i];
    return null;
  }

  function row(g) {
    var busy = isLive() && V.qtyBusy[g.id];
    var target = otherStore(g);
    return '<div class="s-row' + (V.pending[g.id] ? ' is-checking' : '') + (V.moving[g.id] ? ' is-moving' : '') + '" data-id="' + g.id + '">' +
      '<button class="s-hit" data-check="' + g.id + '">' +
      '<span class="s-box">' + App.icon('check', 22) + '</span>' +
      '<span class="s-name"><b>' + App.esc(g.name) + '</b>' + (g.note ? '<small>' + App.esc(g.note) + '</small>' : '') + '</span>' +
      (!isLive() && V.store === 'all' && g.store === 'costco' ? '<span class="s-store">Costco</span>' : '') +
      '</button>' +
      (target ? '<button type="button" class="s-move" data-move-store="' + App.esc(g.id) + '" data-store="' + App.esc(target.id) + '" aria-label="Move ' + App.esc(g.name) + ' to ' + App.esc(target.name) + '"' + (V.moving[g.id] ? ' disabled' : '') + '>→ ' + App.esc(target.name) + '</button>' : '') +
      '<div class="s-qty"><button data-qty="-1" data-id="' + g.id + '" aria-label="Less"' + (busy ? ' disabled' : '') + '>' + App.icon('minus', 22) + '</button><span class="num">' + g.qty + '</span><button data-qty="1" data-id="' + g.id + '" aria-label="More"' + (busy ? ' disabled' : '') + '>' + App.icon('plus', 22) + '</button></div>' +
      '</div>';
  }

  function listHTML() {
    var items = open();
    var groups = groupByArea(items, isLive() ? activeStore().areas : (D.catOrder[V.store] || D.catOrder.all));
    var d = done();
    return (items.length ? groups.map(function (gr) {
      return '<div class="s-cat" data-cat="' + gr.cat + '"><div class="s-cat-h"><span class="label">' + gr.cat + '</span><span class="label" data-cat-count>' + gr.items.length + '</span></div>' + gr.items.map(row).join('') + '</div>';
    }).join('') : '<div class="s-empty serif">All stocked up.<br><i>Nothing left to buy.</i></div>') +
      (d.length ? '<div class="s-drawer' + (V.drawer ? ' is-open' : '') + '">' +
        '<button class="s-drawer-h" data-drawer><span>' + App.icon('check', 22) + ' Got it <b class="num">(' + d.length + ')</b></span><span class="label">' + (V.drawer ? 'Hide' : 'Show') + '</span></button>' +
        (V.drawer ? '<div class="s-drawer-list">' + d.map(function (g) {
          return '<button class="s-got" data-revive="' + g.id + '">' + App.esc(g.name) + '<span class="label">Add back</span></button>';
        }).join('') + '<button class="btn btn--ghost s-clear" data-clear>Clear ' + d.length + ' checked items</button></div>' : '') +
        '</div>' : '');
  }

  function suggestHTML() {
    var q = V.query.trim().toLowerCase();
    if (q) {
      var matches = catalogMatches(V.query, 5);
      var exact = !!catalogEntry(V.query);
      return '<div class="label">Suggestions</div><div class="s-ac">' + matches.map(function (m) {
        var on = find(m[0], false);
        return '<button class="s-ac-row" data-add="' + App.esc(m[0]) + '"><b>' + App.esc(m[0]) + '</b><span class="label">' + (on ? 'On list · ×' + on.qty : m[1]) + '</span>' + App.icon('plus', 26) + '</button>';
      }).join('') + (exact ? '' : '<button class="s-ac-row s-ac-row--new" data-add="' + App.esc(V.query.trim()) + '"><b>Add “' + App.esc(V.query.trim()) + '”</b><span class="label">' + categorize(V.query) + '</span>' + App.icon('plus', 26) + '</button>') + '</div>';
    }
    return '<div class="label">Usuals · tap to add</div><div class="s-usuals">' + USUALS.map(usualTile).join('') + '</div>';
  }
  function usualTile(name) {
    var on = find(name, false);
    return '<button class="s-tile' + (on ? ' is-on' : '') + '" data-add="' + App.esc(name) + '">' +
      '<b>' + App.esc(name) + '</b><span>' + (on ? App.icon('check', 16) + 'On list' + (on.qty > 1 ? ' ×' + on.qty : '') : categorize(name)) + '</span></button>';
  }

  // ---- granular updates for the demo list (full list + usuals rebuild costs ~500ms on the wall tablet)
  function swap(old, html) {
    var tmp = document.createElement('div');
    tmp.innerHTML = html;
    old.parentNode.replaceChild(tmp.firstChild, old);
  }
  function refreshSuggestFor(g) {
    if (V.query.trim()) return paintSuggest();
    var t = V.el.querySelector('.s-usuals [data-add="' + App.esc(g.name) + '"]');
    if (t) swap(t, usualTile(g.name));
  }
  function catCount(cat) {
    var c = V.el.querySelector('.s-cat[data-cat="' + cat + '"]');
    if (!c) return;
    var n = c.querySelectorAll('.s-row').length;
    if (!n) c.parentNode.removeChild(c);
    else c.querySelector('[data-cat-count]').textContent = n;
  }
  function inView(g) { return !g.done && (isLive() || V.store === 'all' || g.store === V.store); }
  function insertRow(g) {
    var cat = V.el.querySelector('.s-cat[data-cat="' + catOf(g) + '"]');
    if (!inView(g)) return paintHead();
    if (!cat) return paintList();
    var tmp = document.createElement('div');
    tmp.innerHTML = row(g);
    cat.appendChild(tmp.firstChild);
    catCount(catOf(g));
    paintHead();
  }
  function removeRow(g) {
    var r = V.el.querySelector('.s-list [data-id="' + g.id + '"]');
    var drawer = V.el.querySelector('.s-drawer');
    if (!r || !drawer || V.drawer || !open().length) return paintList();
    r.parentNode.removeChild(r);
    catCount(catOf(g));
    drawer.querySelector('.num').textContent = '(' + done().length + ')';
    paintHead();
  }
  function flash(g) {
    var r = V.el.querySelector('.s-list [data-id="' + g.id + '"]');
    if (!r) return;
    r.classList.add('is-flash');
    if (r.scrollIntoView) r.scrollIntoView({ block: 'nearest' });
    setTimeout(function () { r.classList.remove('is-flash'); }, 1200);
  }

  function paintList() { var l = V.el.querySelector('.s-list'); var st = l.scrollTop; l.innerHTML = listHTML(); l.scrollTop = st; paintHead(); }
  function paintSuggest() { V.el.querySelector('.s-suggest').innerHTML = suggestHTML(); }
  function storeTab(s) {
    return '<span class="s-store-lab">' + App.esc(s.name) + (s.place ? '<small>' + App.esc(s.place) + '</small>' : '') + '</span>';
  }
  function paintHead() {
    var all = allItems().filter(function (g) { return !g.done; });
    V.el.querySelector('.s-count').innerHTML = '<span class="num">' + open().length + '</span> to get';
    var orderBtn = V.el.querySelector('[data-order-open]');
    if (orderBtn) orderBtn.hidden = !isLive();
    var storesEl = V.el.querySelector('.s-stores');
    if (isLive()) {
      storesEl.hidden = false;
      var active = activeStoreId();
      storesEl.innerHTML = liveStores().map(function (s) {
        var n = all.filter(function (g) { return (g.store || DEFAULT_STORE) === s.id; }).length;
        return '<button class="' + (active === s.id ? 'is-on' : '') + '" data-store="' + App.esc(s.id) + '">' + storeTab(s) + ' <span class="num">' + n + '</span></button>';
      }).join('');
      return;
    }
    storesEl.hidden = false;
    storesEl.innerHTML = [['all', 'All']].concat(D.stores.map(function (s) { return [s.id, s.name]; })).map(function (s) {
      var n = s[0] === 'all' ? all.length : all.filter(function (g) { return g.store === s[0]; }).length;
      return '<button class="' + (V.store === s[0] ? 'is-on' : '') + '" data-store="' + s[0] + '">' + s[1] + ' <span class="num">' + n + '</span></button>';
    }).join('');
  }
  function render() {
    V.el.innerHTML = '<div class="shop">' +
      '<header class="s-head"><div><div class="label">Shared list' + (isLive() ? ' <span class="live-demo">Live</span>' : '') + '</div><h1 class="serif">Groceries</h1></div><div class="s-count"></div><button type="button" class="s-order-btn" data-order-open' + (isLive() ? '' : ' hidden') + '>' + App.icon('sliders', 20) + '<span>Store order</span></button><div class="seg s-stores"></div></header>' +
      '<div class="s-list"></div>' +
      '<aside class="s-side">' +
      '  <div class="s-add">' +
      '    <label class="s-input-wrap">' + App.icon('plus', 30) + '<input class="s-input" placeholder="Add an item…" autocomplete="off" enterkeyhint="done" maxlength="80"></label>' +
      '  </div>' +
      '  <div class="s-suggest"></div>' +
      '</aside></div>';
    var input = V.el.querySelector('.s-input');
    input.value = V.query;
    input.addEventListener('input', function () { V.query = input.value; paintSuggest(); });
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && input.value.trim()) { add(input.value); } });
    paintList(); paintSuggest();
  }

  // ---- live list: every change goes to /api/shopping, and the server tells other screens
  function applyLive(data) {
    var next = mergeShopping(D.shopping, data);
    if (!next) return false;
    D.shopping = next;
    return true;
  }
  function liveChanged() {
    render();
    App.emit('data');
  }
  function liveError(error) {
    App.toast(App.esc(shoppingError(error, 'dashboard')), { tone: 'error', icon: 'cart', ms: 4500 });
  }

  function liveRefresh() {
    liveClient.read().then(function (data) {
      if (!applyLive(data)) return;
      liveChanged();
    }).catch(function () {});
  }

  function liveAdd(raw) {
    var name = String(raw || '').trim();
    if (!name) return;
    var storeId = activeStoreId();
    var store = activeStore();
    var input = V.el.querySelector('.s-input');
    V.query = '';
    if (input) input.value = '';
    paintSuggest();
    liveClient.add(name, storeId).then(function (data) {
      var item = data.item || null;
      liveChanged();
      if (item) flash(item);
      var to = storeId === DEFAULT_STORE ? '' : ' to ' + App.esc(store.name);
      var msg = item && item.qty > 1
        ? 'Already on ' + App.esc(store.name) + ' list · now <b>×' + item.qty + '</b> ' + App.esc(item.name)
        : 'Added <b>' + App.esc(item ? item.name : name) + '</b>' + to;
      App.toast(msg, { icon: 'cart', ms: 3000 });
    }).catch(function (error) {
      V.query = name;
      if (input) input.value = name;
      paintSuggest();
      liveError(error);
    });
  }

  function liveCheck(g, rowEl) {
    if (V.pending[g.id]) return;
    var want = !g.done;
    V.pending[g.id] = true;
    if (rowEl) rowEl.classList.add('is-checking');
    liveClient.setDone(g.id, want).then(function () {
      delete V.pending[g.id];
      liveChanged();
      if (!want) return;
      var id = g.id, label = g.name;
      App.toast('<b>' + App.esc(label) + '</b> checked off', {
        icon: 'check',
        undo: function () {
          liveClient.setDone(id, false).then(function () {
            liveChanged();
            App.toast('Added back <b>' + App.esc(label) + '</b>', { icon: 'cart', ms: 2200 });
          }).catch(liveError);
        }
      });
    }).catch(function (error) {
      delete V.pending[g.id];
      liveChanged();
      liveError(error);
    });
  }

  function liveRevive(g) {
    liveClient.setDone(g.id, false).then(function () {
      liveChanged();
      App.toast('Added back <b>' + App.esc(g.name) + '</b>', { icon: 'cart', ms: 2500 });
    }).catch(liveError);
  }

  function liveMoveStore(g, targetId) {
    if (!g || V.moving[g.id]) return;
    var from = g.store || DEFAULT_STORE;
    if (from === targetId) return;
    var target = null;
    liveStores().forEach(function (s) { if (s.id === targetId) target = s; });
    if (!target) return;
    V.moving[g.id] = true;
    var rowEl = V.el.querySelector('.s-list [data-id="' + g.id + '"]');
    if (rowEl) rowEl.classList.add('is-moving');
    liveClient.setStore(g.id, targetId).then(function () {
      delete V.moving[g.id];
      liveChanged();
      App.toast('<b>' + App.esc(g.name) + '</b> moved to ' + App.esc(target.name), {
        icon: 'cart',
        undo: function () {
          liveClient.setStore(g.id, from).then(function () {
            liveChanged();
            App.toast('<b>' + App.esc(g.name) + '</b> moved back', { icon: 'cart', ms: 2200 });
          }).catch(liveError);
        }
      });
    }).catch(function (error) {
      delete V.moving[g.id];
      liveChanged();
      liveError(error);
    });
  }

  function liveQty(g, delta) {
    if (V.qtyBusy[g.id]) return;
    var prev = g.qty;
    var next = stepQty(prev, delta);
    if (next === prev) return;
    V.qtyBusy[g.id] = true;
    g.qty = next;
    var num = V.el.querySelector('.s-list [data-id="' + g.id + '"] .s-qty .num');
    if (num) num.textContent = next;
    refreshSuggestFor(g);
    liveClient.changeQty(g.id, delta).then(function () {
      delete V.qtyBusy[g.id];
      liveChanged();
    }).catch(function (error) {
      delete V.qtyBusy[g.id];
      var cur = byId(g.id);
      if (cur && cur.qty === next) cur.qty = prev;
      liveChanged();
      liveError(error);
      liveRefresh();
    });
  }

  function liveClear() {
    var storeId = activeStoreId();
    var store = activeStore();
    liveClient.clearDone(storeId).then(function (data) {
      var cleared = Array.isArray(data.cleared) ? data.cleared : [];
      V.drawer = false;
      liveChanged();
      if (!cleared.length) return;
      App.toast('Cleared ' + cleared.length + ' item' + (cleared.length === 1 ? '' : 's') + (storeId === DEFAULT_STORE ? '' : ' from ' + App.esc(store.name)), {
        icon: 'check',
        undo: function () {
          liveClient.restore(cleared).then(function () {
            liveChanged();
            App.toast('Items restored', { icon: 'undo', ms: 2200 });
          }).catch(liveError);
        }
      });
    }).catch(liveError);
  }

  function movableAreas(list) {
    return (Array.isArray(list) && list.length ? list : AREAS).filter(function (a) { return a !== 'Other'; });
  }
  function sameAreas(a, b) { return a.join('|') === b.join('|'); }

  function liveOrderSheet() {
    if (!isLive()) return;
    var store = activeStore();
    var current = movableAreas(store.areas);
    var defaults = movableAreas(store.defaultAreas);
    var order = current.slice();
    var busy = false;
    var placeText = store.name + (store.place ? ' in ' + store.place : '');
    App.sheet(
      '<div class="sheet-pad s-order-sheet">' +
        '<div class="label">Family setting · ' + App.esc(store.name) + (store.place ? ' · ' + App.esc(store.place) : '') + '</div>' +
        '<h2 class="serif sheet-h">Store order</h2>' +
        '<p class="sheet-p s-order-p">Put areas in the order you walk ' + App.esc(placeText) + '. Use the arrows to move an area. Other is always last.</p>' +
        '<ul class="s-order-list" data-order-list></ul>' +
        '<button type="button" class="s-order-reset" data-order-reset>Reset to default</button>' +
        '<div class="sheet-actions s-order-actions">' +
          '<button type="button" class="btn btn--ghost" data-close>Cancel</button>' +
          '<button type="button" class="btn btn--solid" data-order-save>Save order</button>' +
        '</div>' +
      '</div>',
      {
        cls: 's-order-modal',
        onMount: function (sheet, close) {
          function focusMove(area, dir) {
            var rows = sheet.querySelectorAll('.s-order-row[data-area]');
            var row = null;
            for (var i = 0; i < rows.length; i++) if (rows[i].dataset.area === area) { row = rows[i]; break; }
            if (!row) return;
            var same = row.querySelector('[data-move="' + dir + '"]:not(:disabled)');
            var any = row.querySelector('[data-move]:not(:disabled)');
            if (same) same.focus();
            else if (any) any.focus();
          }
          function draw() {
            sheet.querySelector('[data-order-list]').innerHTML = order.map(function (area, i) {
              return '<li class="s-order-row" data-area="' + App.esc(area) + '">' +
                '<span class="s-order-num num">' + (i + 1) + '</span>' +
                '<b>' + App.esc(area) + '</b>' +
                '<span class="s-order-btns">' +
                  '<button type="button" class="icon-btn s-order-move" data-move="-1" aria-label="Move ' + App.esc(area) + ' up"' + (i === 0 || busy ? ' disabled' : '') + '>' + App.icon('up', 24) + '</button>' +
                  '<button type="button" class="icon-btn s-order-move" data-move="1" aria-label="Move ' + App.esc(area) + ' down"' + (i === order.length - 1 || busy ? ' disabled' : '') + '>' + App.icon('down', 24) + '</button>' +
                '</span></li>';
            }).join('') +
              '<li class="s-order-row s-order-row--fixed"><span class="s-order-num num">' + (order.length + 1) + '</span><b>Other</b><span class="s-order-fixed">Always last</span></li>';
            sheet.querySelector('[data-order-reset]').disabled = busy || sameAreas(order, defaults);
            var save = sheet.querySelector('[data-order-save]');
            save.disabled = busy || sameAreas(order, current);
            save.textContent = busy ? 'Saving…' : 'Save order';
            App.$$('[data-close]', sheet).forEach(function (b) { b.disabled = busy; });
          }
          function save() {
            if (busy || sameAreas(order, current)) return;
            busy = true;
            draw();
            liveClient.setAreas(order.slice(), store.id).then(function () {
              close();
              liveChanged();
              App.toast(App.esc(store.name) + ' store order saved', { icon: 'check', ms: 2600 });
            }).catch(function (error) {
              busy = false;
              draw();
              liveError(error);
            });
          }
          draw();
          sheet.addEventListener('click', function (ev) {
            var move = ev.target.closest('[data-move]');
            if (move) {
              if (busy) return;
              var row = move.closest('.s-order-row');
              var area = row ? row.dataset.area : '';
              var dir = Number(move.dataset.move);
              var i = order.indexOf(area);
              var j = i + dir;
              if (i < 0 || j < 0 || j >= order.length) return;
              order[i] = order[j];
              order[j] = area;
              draw();
              focusMove(area, dir);
              return;
            }
            if (ev.target.closest('[data-order-reset]')) {
              if (busy) return;
              order = defaults.slice();
              draw();
              var saveBtn = sheet.querySelector('[data-order-save]');
              if (saveBtn && !saveBtn.disabled) saveBtn.focus();
              return;
            }
            if (ev.target.closest('[data-order-save]')) save();
          });
        }
      }
    );
  }

  // ---- demo list
  function add(name) {
    if (isLive()) return liveAdd(name);
    name = name.trim();
    var g = find(name, false), msg;
    if (g) {
      g.qty++;
      msg = 'Already on the list · now <b>×' + g.qty + '</b> ' + App.esc(g.name);
      var q = V.el.querySelector('.s-list [data-id="' + g.id + '"] .s-qty .num');
      if (q) q.textContent = g.qty;
    } else if ((g = find(name, true))) {
      g.done = false; g.qty = 1;
      msg = 'Added back <b>' + App.esc(g.name) + '</b>';
      paintList();
    } else {
      var cat = catalogEntry(name);
      g = { id: D._gid(), name: cat ? cat[0] : name.charAt(0).toUpperCase() + name.slice(1), cat: categorize(name), qty: 1, store: V.store === 'all' ? 'grocer' : V.store, done: false, note: '' };
      D.groceries.push(g);
      msg = 'Added <b>' + App.esc(g.name) + '</b> to ' + g.cat;
      insertRow(g);
    }
    var hadQuery = !!V.query.trim();
    V.query = '';
    var input = V.el.querySelector('.s-input');
    if (input) input.value = '';
    if (hadQuery) paintSuggest(); else refreshSuggestFor(g);
    flash(g);
    App.emit('data');
    App.toast(msg, { icon: 'cart', ms: 3000 });
  }

  function check(g) {
    V.pending[g.id] = true;
    var rowEl = V.el.querySelector('[data-id="' + g.id + '"]');
    rowEl.classList.add('is-checking');
    setTimeout(function () {
      if (!V.pending[g.id]) return;
      delete V.pending[g.id];
      g.done = true;
      removeRow(g);
      refreshSuggestFor(g);
      App.emit('data');
    }, 1200);
    App.toast('<b>' + App.esc(g.name) + '</b> checked off', {
      icon: 'check',
      undo: function () {
        var wasDone = g.done;
        delete V.pending[g.id];
        g.done = false;
        if (wasDone) paintList();
        else { var r = V.el.querySelector('.s-list [data-id="' + g.id + '"]'); if (r) r.classList.remove('is-checking'); }
        refreshSuggestFor(g);
        App.emit('data');
      }
    });
  }

  function onClick(e) {
    var t;
    if ((t = e.target.closest('[data-order-open]'))) return liveOrderSheet();
    if ((t = e.target.closest('[data-move-store]'))) {
      var moving = byId(t.dataset.moveStore);
      if (moving) liveMoveStore(moving, t.dataset.store);
      return;
    }
    if ((t = e.target.closest('[data-check]'))) {
      var g = byId(t.dataset.check);
      if (!g) return;
      if (isLive()) return liveCheck(g, t.parentNode);
      if (!V.pending[g.id]) check(g);
      else { delete V.pending[g.id]; t.parentNode.classList.remove('is-checking'); }
      return;
    }
    if ((t = e.target.closest('[data-qty]'))) {
      var q = byId(t.dataset.id);
      if (!q) return;
      if (isLive()) return liveQty(q, +t.dataset.qty);
      q.qty = Math.max(1, q.qty + +t.dataset.qty);
      t.parentNode.querySelector('.num').textContent = q.qty;
      refreshSuggestFor(q);
      return;
    }
    if ((t = e.target.closest('[data-add]'))) return add(t.dataset.add);
    if ((t = e.target.closest('[data-store]'))) {
      if (isLive() && !liveStores().some(function (s) { return s.id === t.dataset.store; })) return;
      V.store = t.dataset.store;
      V.drawer = false;
      paintList();
      paintSuggest();
      return;
    }
    if ((t = e.target.closest('[data-drawer]'))) { V.drawer = !V.drawer; return paintList(); }
    if ((t = e.target.closest('[data-revive]'))) {
      var r = byId(t.dataset.revive);
      if (!r) return;
      if (isLive()) return liveRevive(r);
      r.done = false; paintList(); paintSuggest(); App.emit('data');
      return App.toast('Added back <b>' + App.esc(r.name) + '</b>', { icon: 'cart', ms: 2500 });
    }
    if ((t = e.target.closest('[data-clear]'))) {
      if (isLive()) return liveClear();
      var gone = done();
      D.groceries = D.groceries.filter(function (x) { return gone.indexOf(x) < 0; });
      V.drawer = false;
      paintList();
      App.toast('Cleared ' + gone.length + ' items', {
        icon: 'check', undo: function () { D.groceries = D.groceries.concat(gone); paintList(); }
      });
    }
  }

  App.register('shopping', {
    show: function (el) {
      if (!V.el) { V.el = el; el.addEventListener('click', onClick); }
      if (isLive()) {
        var ids = liveStores().map(function (s) { return s.id; });
        if (ids.indexOf(V.store) < 0) V.store = ids[0] || DEFAULT_STORE;
      } else {
        V.store = 'all';
      }
      render();
    }
  });
})();
