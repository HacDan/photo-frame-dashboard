// Dedicated wall of every configured camera. Snapshots refresh every 20 seconds.
(function () {
  'use strict';
  var D = window.DATA;
  var V = { el: null, timer: null, age: 0, slots: {}, failed: {}, sig: '' };
  var REFRESH_SEC = 20;
  var SMALL_W = 640;
  var BIG_W = 1024;

  function list() { return D.cameras || []; }
  function byId(id) { return list().filter(function (c) { return c.id === id; })[0]; }
  function countLabel(n) { return n + ' camera' + (n === 1 ? '' : 's'); }
  function ageText() { return V.age <= 1 ? 'Just now' : V.age + 's ago'; }
  function slotOf(c) { return V.slots[c.id] || ''; }
  function tileLabel(c, unavailable) {
    return c.name + (unavailable ? ', unavailable' : ', updated ' + ageText().toLowerCase());
  }
  function isOffline(c, tile) {
    return !c || c.available === false || V.failed[c.id] === true ||
      (!!tile && tile.classList.contains('is-unavailable'));
  }

  function src(c) {
    // Small tiles use 640 wide snapshots; the large featured tile needs more detail.
    var width = slotOf(c) === 'featured' ? BIG_W : SMALL_W;
    if (D.camerasLive) return App.keyed('/api/camera/' + encodeURIComponent(c.id) + '?w=' + width + '&t=' + Date.now());
    return App.img(c.seed, width, Math.round(width * 10 / 16));
  }

  // Seven or eight cameras with one featured camera fill one screen as a mosaic:
  // featured on the left (2 rows), two side tiles on the right, and the rest across the bottom.
  function arrange(items) {
    var featured = null;
    if (items.length === 7 || items.length === 8) {
      for (var i = 0; i < items.length; i++) {
        if (items[i].featured) { featured = items[i]; break; }
      }
    }
    if (!featured) return null;
    var ordered = [featured].concat(items.filter(function (c) { return c !== featured; }));
    var slots = {};
    ordered.forEach(function (c, index) {
      slots[c.id] = index === 0 ? 'featured' : index < 3 ? 'side' : 'small';
    });
    return { items: ordered, slots: slots, eight: items.length === 8 };
  }

  function card(c) {
    var name = App.esc(c.name);
    var slot = slotOf(c);
    var cls = 'cam-tile' + (slot ? ' is-' + slot : '');
    var offline = isOffline(c, null);
    var label = ' aria-label="' + App.esc(tileLabel(c, offline)) + '"';
    if (offline) {
      // Do not show the white offline placeholder that the camera service sends.
      return '<button type="button" class="' + cls + ' is-unavailable" data-cam="' + App.esc(c.id) + '"' + label + '>' +
        '<span class="cam-tile-off">' + App.icon('camera', 40) + '<b>Unavailable</b></span>' +
        '<span class="cam-tile-name">' + name + '</span>' +
        '</button>';
    }
    return '<button type="button" class="' + cls + '" data-cam="' + App.esc(c.id) + '"' + label + '>' +
      '<img src="' + src(c) + '" alt="">' +
      '<span class="cam-tile-age" aria-hidden="true">' + ageText() + '</span>' +
      '<span class="cam-tile-name">' + name + '</span>' +
      '</button>';
  }

  function bindImageErrors() {
    if (!V.el) return;
    App.$$('.cam-tile img', V.el).forEach(function (img) {
      if (img.dataset.camBound) return;
      img.dataset.camBound = '1';
      img.addEventListener('error', function () { onImageError(img); });
    });
  }

  function onImageError(img) {
    var tile = img.closest && img.closest('.cam-tile');
    if (!tile || !V.el || !V.el.contains(tile)) return;
    var c = byId(tile.getAttribute('data-cam'));
    if (!c) return;
    V.failed[c.id] = true;
    tile.outerHTML = card(c);
    bindImageErrors();
  }

  // What the camera wall depends on. A snapshot update that does not change any of
  // this must not rebuild the tiles (each new image tag refetches /api/camera).
  function signature() {
    return JSON.stringify([
      D.camerasLive ? 1 : 0,
      list().map(function (c) {
        return [c.id, c.name, c.seed || '', c.available !== false, !!c.featured];
      })
    ]);
  }

  function render() {
    if (!V.el) return;
    var items = list();
    var count = V.el.querySelector('.cameras-count');
    var updated = V.el.querySelector('.cameras-updated');
    var body = V.el.querySelector('.cameras-body');
    if (count) count.textContent = countLabel(items.length);
    if (updated) updated.textContent = 'just now';
    if (!body) return;
    V.sig = signature();
    var view = arrange(items);
    V.slots = view ? view.slots : {};
    V.failed = {};
    if (!items.length) {
      V.age = 0;
      body.classList.remove('is-many', 'is-bento');
      body.innerHTML = '<div class="cameras-empty">' + App.icon('camera', 48) +
        '<b>' + (D.camerasLive ? 'No cameras in Home Assistant' : 'No cameras') + '</b>' +
        '<span>Cameras will show here when they are available.</span></div>';
      return;
    }
    var ordered = view ? view.items : items;
    body.classList.toggle('is-many', !view && items.length > 6);
    body.classList.toggle('is-bento', !!view);
    body.innerHTML = '<div class="cameras-grid' + (view ? ' is-bento' + (view.eight ? ' is-eight' : '') : '') + '">' + ordered.map(card).join('') + '</div>';
    V.age = 0;
    paintAges();
    bindImageErrors();
  }

  function paintAges() {
    if (!V.el) return;
    var updated = V.el.querySelector('.cameras-updated');
    if (updated) updated.textContent = ageText();
    App.$$('.cam-tile', V.el).forEach(function (tile) {
      var c = byId(tile.dataset.cam);
      if (!c) return;
      var off = isOffline(c, tile);
      var age = tile.querySelector('.cam-tile-age');
      if (age) age.textContent = off ? 'Unavailable' : ageText();
      tile.setAttribute('aria-label', tileLabel(c, off));
    });
  }

  function refresh() {
    if (!V.el || !D.camerasLive) return;
    V.failed = {};
    App.$$('.cam-tile', V.el).forEach(function (tile) {
      var c = byId(tile.dataset.cam);
      if (!c) return;
      var off = c.available === false;
      if (off !== tile.classList.contains('is-unavailable')) {
        // The camera went offline or came back; swap the whole card.
        tile.outerHTML = card(c);
        return;
      }
      if (off) return;
      var img = tile.querySelector('img');
      if (img) img.src = src(c);
    });
    V.age = 0;
    paintAges();
    bindImageErrors();
  }

  function tick() {
    // A camera wall is a monitor: keep the app from returning to Today while it is open.
    // Only the visible view runs this tick; hidden prebuild calls start() and stop() only.
    App.resetIdle();
    V.age++;
    if (V.age >= REFRESH_SEC) {
      if (D.camerasLive) refresh();
      else { V.age = 0; paintAges(); }
    } else {
      paintAges();
    }
  }

  function start() {
    if (V.timer) return;
    V.timer = setInterval(tick, 1000);
  }

  function stop() {
    clearInterval(V.timer);
    V.timer = null;
  }

  function onClick(e) {
    var tile = e.target.closest('[data-cam]');
    if (!tile) return;
    var c = byId(tile.dataset.cam);
    if (!c) return;
    if (isOffline(c, tile)) {
      App.toast('<b>' + App.esc(c.name) + '</b> is unavailable', { tone: 'error', icon: 'camera' });
      return;
    }
    App.cameraSheet(c, V.age);
  }

  function show(el) {
    if (!V.el) {
      V.el = el;
      el.innerHTML = '<div class="cameras">' +
        '<div class="cameras-head">' +
          '<div><div class="label">Security · <span class="cameras-count"></span></div><h1 class="serif">Cameras</h1></div>' +
          '<div class="cameras-meta"><span class="cameras-dot"></span>Snapshots · updated <b class="cameras-updated">just now</b></div>' +
        '</div>' +
        '<div class="cameras-body"></div>' +
      '</div>';
      el.addEventListener('click', onClick);
    }
    if (V.sig !== signature()) render();
    start();
  }

  function resume() {
    // Coming back to the wall needs fresh snapshots, but the tiles can stay in place
    // when nothing in the camera list changed. Only the image URLs and ages need an update.
    if (V.sig !== signature()) render();
    else if (D.camerasLive) refresh();
    start();
  }

  App.register('cameras', { show: show, resume: resume, hide: stop });
})();
