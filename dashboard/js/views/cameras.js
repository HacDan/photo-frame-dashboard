// Dedicated wall of every configured camera. Snapshots refresh every 20 seconds.
(function () {
  'use strict';
  var D = window.DATA;
  var V = { el: null, timer: null, age: 0 };
  var REFRESH_SEC = 20;

  function list() { return D.cameras || []; }
  function countLabel(n) { return n + ' camera' + (n === 1 ? '' : 's'); }
  function ageText() { return V.age <= 1 ? 'Just now' : V.age + 's ago'; }

  function src(c) {
    // The pane does not need the full camera image. The server shrinks it to 640 wide.
    if (D.camerasLive) return App.keyed('/api/camera/' + encodeURIComponent(c.id) + '?w=640&t=' + Date.now());
    return App.img(c.seed, 640, 400);
  }

  function card(c) {
    var name = App.esc(c.name);
    if (c.available === false) {
      // Do not show the white offline placeholder that the camera service sends.
      return '<button class="cam-tile is-unavailable" data-cam="' + App.esc(c.id) + '">' +
        '<span class="cam-tile-off">' + App.icon('camera', 40) + '<b>Unavailable</b></span>' +
        '<span class="cam-tile-name">' + name + '</span>' +
        '</button>';
    }
    return '<button class="cam-tile" data-cam="' + App.esc(c.id) + '">' +
      '<img src="' + src(c) + '" alt="' + name + '">' +
      '<span class="cam-tile-age">' + ageText() + '</span>' +
      '<span class="cam-tile-name">' + name + '</span>' +
      '</button>';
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
    if (!items.length) {
      V.age = 0;
      body.classList.remove('is-many');
      body.innerHTML = '<div class="cameras-empty">' + App.icon('camera', 48) +
        '<b>' + (D.camerasLive ? 'No cameras in Home Assistant' : 'No cameras') + '</b>' +
        '<span>Cameras will show here when they are available.</span></div>';
      return;
    }
    body.classList.toggle('is-many', items.length > 6);
    body.innerHTML = '<div class="cameras-grid">' + items.map(card).join('') + '</div>';
    V.age = 0;
    paintAges();
  }

  function paintAges() {
    if (!V.el) return;
    var updated = V.el.querySelector('.cameras-updated');
    if (updated) updated.textContent = ageText();
    var items = list();
    App.$$('.cam-tile', V.el).forEach(function (tile) {
      var c = items.filter(function (x) { return x.id === tile.dataset.cam; })[0];
      var age = tile.querySelector('.cam-tile-age');
      if (!age) return;
      age.textContent = !c || c.available === false || tile.classList.contains('is-unavailable')
        ? 'Unavailable'
        : ageText();
    });
  }

  function refresh() {
    if (!V.el || !D.camerasLive) return;
    App.$$('.cam-tile', V.el).forEach(function (tile) {
      var c = list().filter(function (x) { return x.id === tile.dataset.cam; })[0];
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
  }

  function tick() {
    // A camera wall is a monitor: keep the app from returning to Today while it is open.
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
    App.resetIdle();
    clearInterval(V.timer);
    V.timer = setInterval(tick, 1000);
  }

  function stop() {
    clearInterval(V.timer);
    V.timer = null;
  }

  function onClick(e) {
    var tile = e.target.closest('[data-cam]');
    if (!tile) return;
    var c = list().filter(function (x) { return x.id === tile.dataset.cam; })[0];
    if (c) App.cameraSheet(c, V.age);
  }

  function onError(e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    var tile = img.closest('.cam-tile');
    if (!tile) return;
    tile.classList.add('is-unavailable');
    var age = tile.querySelector('.cam-tile-age');
    if (age) age.textContent = 'Unavailable';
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
      el.addEventListener('error', onError, true);
    }
    render();
    start();
  }

  function resume() {
    render();
    start();
  }

  App.register('cameras', { show: show, resume: resume, hide: stop });
})();
