// Alerts (takeovers, banners, notices) + the hidden demo drawer.
(function () {
  'use strict';
  var D = window.DATA, $ = App.$;
  // The prototype controls belong to the static demo. A live page must never show them.
  var SERVICE = document.documentElement.getAttribute('data-homehq-service') === '1';
  function demoEnabled() { return !SERVICE && !D.live; }

  // Demo data uses a public image service. A live page must never call it: all live
  // pictures come through the data service, and the frame may have no internet access.
  function img(seed, w, h) {
    if (D.live) return '/img/placeholder.svg';
    return 'https://picsum.photos/seed/' + seed + '/' + w + '/' + h;
  }
  App.img = img;

  // ------------------------------------------------------------ full-screen takeovers
  var liveDoorbell = null;
  var liveDoorbellKey = '';
  var DOORBELL_SEC = 30;
  var DOORBELL_REFRESH_MS = 3000;
  App.doorbellWindow = DOORBELL_SEC * 1000;

  function stopLiveDoorbell() {
    if (!liveDoorbell) return;
    clearTimeout(liveDoorbell.timer);
    clearInterval(liveDoorbell.tick);
    clearInterval(liveDoorbell.refresh);
    liveDoorbell = null;
    App.resetIdle();
  }

  function takeover(html, cls) {
    stopLiveDoorbell();
    clearTimeout(doorbellTimer);
    var el = $('#takeover');
    el.className = 'takeover ' + (cls || '');
    el.removeAttribute('aria-label');
    el.innerHTML = html;
    el.classList.add('is-open');
    App.closeSheet();
    if (App.mode !== 'day') App.setMode('day');
    return el;
  }
  function closeTakeover() {
    stopLiveDoorbell();
    var el = $('#takeover');
    el.classList.remove('is-open');
    el.removeAttribute('aria-label');
    el.innerHTML = '';
  }
  App.closeTakeover = closeTakeover;

  function doorbellCameraUrl(id) {
    return App.keyed('/api/camera/' + encodeURIComponent(id) + '?w=1200&t=' + Date.now());
  }

  // Live doorbell view: full-screen camera snapshots refreshed every 3 seconds.
  // Close after 30 seconds or on Dismiss. A new press replaces the current view and restarts the timer.
  App.doorbellLive = function (info) {
    info = info || {};
    var fd = D.frontDoor;
    var camera = info.camera && info.camera.id ? info.camera : (fd && fd.camera);
    if (!camera || !camera.id) return;
    var entityId = info.entity_id || (fd && fd.doorbell && fd.doorbell.entity_id) || camera.id;
    // The event entity and the activity sensor can report the same Ring press with
    // different timestamp precision. Match them by second so one press opens once.
    var pressedMs = Date.parse(info.pressed_at || info.at || '');
    var key = isFinite(pressedMs) ? 'bell|' + Math.floor(pressedMs / 1000) : entityId + '|' + (info.pressed_at || info.at || '');
    if (key === liveDoorbellKey) return;
    liveDoorbellKey = key;
    var now = App.now();
    var windowMs = Number(info.windowMs) > 0 ? Number(info.windowMs) : App.doorbellWindow;
    var totalSec = Math.round(windowMs / 1000);
    var available = camera.available !== false;
    var el = takeover(
      '<div class="tk-cam">' +
        '<img data-doorbell-cam' + (available ? ' src="' + doorbellCameraUrl(camera.id) + '"' : ' hidden') + ' alt="">' +
        '<div class="tk-cam-off"' + (available ? ' hidden' : '') + '>' + App.icon('camera', 64) + '<span>Doorbell camera unavailable</span></div>' +
        '<span class="tk-live"><i></i>LIVE · Front Door</span>' +
      '</div>' +
      '<div class="tk-door">' +
        '<div class="label label--light">' + App.icon('bell', 20) + ' Doorbell · ' + App.fmt.time(now) + '</div>' +
        '<h1 class="serif tk-title">Someone’s at<br>the front door</h1>' +
        '<div class="tk-actions">' +
          '<button type="button" class="tk-btn tk-btn--solid" data-dismiss>' + App.icon('x', 30) + '<span>Dismiss</span></button>' +
          '<span class="tk-count" aria-hidden="true">Closes in ' + totalSec + 's</span>' +
        '</div>' +
      '</div>', 'takeover--door takeover--doorlive');
    App.resetIdle();
    el.setAttribute('aria-label', 'Doorbell live view');
    var img = el.querySelector('img[data-doorbell-cam]');
    var off = el.querySelector('.tk-cam-off');
    img.addEventListener('load', function () { img.hidden = false; off.hidden = true; });
    img.addEventListener('error', function () { img.hidden = true; off.hidden = false; });
    function paintCamera() {
      var latest = D.frontDoor && D.frontDoor.camera;
      var cam = latest && latest.id === camera.id ? latest : camera;
      if (cam.available === false) { img.hidden = true; off.hidden = false; return; }
      img.src = doorbellCameraUrl(cam.id);
    }
    el.querySelector('[data-dismiss]').addEventListener('click', function () { closeTakeover(); });
    var deadline = Date.now() + windowMs;
    var countEl = el.querySelector('.tk-count');
    liveDoorbell = {
      timer: setTimeout(function () { closeTakeover(); }, windowMs),
      tick: setInterval(function () {
        var left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        if (countEl) countEl.textContent = 'Closes in ' + left + 's';
      }, 500),
      refresh: setInterval(paintCamera, DOORBELL_REFRESH_MS)
    };
  };

  var doorbellTimer;
  App.doorbell = function () {
    var now = App.now();
    var el = takeover(
      '<div class="tk-cam"><img src="' + img('visitor-porch', 1280, 800) + '" alt=""><span class="tk-live"><i></i>LIVE · Front Porch</span></div>' +
      '<div class="tk-door">' +
      '  <div class="label label--light">' + App.icon('bell', 20) + ' Doorbell · ' + App.fmt.time(now) + '</div>' +
      '  <h1 class="serif tk-title">Someone’s at<br>the front door</h1>' +
      '  <div class="tk-actions">' +
      '    <button class="tk-btn" data-talk>' + App.icon('mic', 30) + '<span>Talk</span></button>' +
      '    <button class="tk-btn tk-btn--hold" data-unlock>' + App.icon('unlock', 30) + '<span>Hold to unlock</span></button>' +
      '    <button class="tk-btn tk-btn--solid" data-dismiss>' + App.icon('x', 30) + '<span>Dismiss</span></button>' +
      '  </div>' +
      '</div>', 'takeover--door');
    el.querySelector('[data-dismiss]').onclick = function () { clearTimeout(doorbellTimer); closeTakeover(); };
    el.querySelector('[data-talk]').onclick = function () {
      this.classList.toggle('is-on');
      this.querySelector('span').textContent = this.classList.contains('is-on') ? 'Talking…' : 'Talk';
    };
    var u = el.querySelector('[data-unlock]');
    App.hold(u, 1000, {
      done: function () {
        App.setDevice('e-door', { locked: false });
        u.classList.add('is-on');
        u.querySelector('span').textContent = 'Unlocked';
        App.toast('Front door unlocked · relocks in 2 min', { icon: 'unlock' });
      },
      cancel: function () { App.toast('Keep holding to unlock', { ms: 2000, icon: 'lock' }); }
    });
    clearTimeout(doorbellTimer);
    doorbellTimer = setTimeout(closeTakeover, 45000);
  };

  App.leak = function () {
    var now = App.now();
    var el = takeover(
      '<div class="tk-alarm">' +
      '  <div class="tk-alarm-icon">' + App.icon('drop', 88) + '</div>' +
      '  <div class="label label--light">Critical alert · ' + App.fmt.time(now) + '</div>' +
      '  <h1 class="tk-huge">Water leak</h1>' +
      '  <p class="tk-sub">Laundry room sensor detected water on the floor.</p>' +
      '  <div class="tk-actions">' +
      '    <button class="tk-btn tk-btn--hold tk-btn--light" data-valve>' + App.icon('drop', 30) + '<span>Hold to shut off water</span></button>' +
      '    <button class="tk-btn tk-btn--solid tk-btn--light" data-ack>' + App.icon('check', 30) + '<span>Acknowledge</span></button>' +
      '  </div>' +
      '</div>', 'takeover--alarm');
    var v = el.querySelector('[data-valve]');
    App.hold(v, 1200, {
      done: function () { v.classList.add('is-on'); v.querySelector('span').textContent = 'Water main closed'; },
      cancel: function () { App.toast('Keep holding to shut off the water main', { ms: 2000, icon: 'drop' }); }
    });
    el.querySelector('[data-ack]').onclick = function () {
      closeTakeover();
      App.toast('Leak acknowledged by the kitchen display', { icon: 'check' });
    };
  };

  // ------------------------------------------------------------ banners (amber, actionable)
  App.banner = function (opts) {
    var box = $('#banners');
    var b = document.createElement('div');
    b.className = 'banner banner--' + (opts.tone || 'amber');
    b.innerHTML = App.icon(opts.icon || 'bell', 30) + '<div class="banner-text"><b>' + opts.title + '</b><span>' + (opts.sub || '') + '</span></div>' +
      (opts.action ? '<button class="banner-btn banner-btn--solid" data-act>' + opts.action + '</button>' : '') +
      '<button class="banner-btn" data-x>' + (opts.dismiss || 'Dismiss') + '</button>';
    box.appendChild(b);
    b.classList.add('is-in');
    function kill() { b.remove(); }
    b.querySelector('[data-x]').onclick = kill;
    if (opts.action) b.querySelector('[data-act]').onclick = function () { kill(); opts.onAction(); };
    if (opts.ms) setTimeout(kill, opts.ms);
    return kill;
  };

  App.garageOpenAlert = function () {
    App.setDevice('g-door', { state: 'open' });
    App.banner({
      icon: 'garage', title: 'Garage open for 15 min', sub: 'No one is in the garage',
      action: 'Close garage', dismiss: 'Leave open',
      onAction: function () { App.openGarageSheet(); }
    });
  };

  App.packageNotice = function () {
    App.banner({
      tone: 'ink', icon: 'box', title: 'Package delivered', sub: 'Front porch · ' + App.fmt.time(App.now()),
      action: 'View camera', dismiss: 'OK', ms: 9000,
      onAction: function () { App.cameraSheet(D.cameras[0]); }
    });
  };

  // ------------------------------------------------------------ demo drawer
  function demoHTML() {
    var t = App.now();
    return '<div class="demo-panel">' +
      '<div class="demo-head"><div><div class="label label--light">Prototype</div><h2 class="serif">Demo controls</h2></div><button class="demo-x" data-demo-close>' + App.icon('x', 28) + '</button></div>' +
      '<div class="demo-sec"><div class="label label--light">Time of day · now ' + App.fmt.time(t) + '</div><div class="demo-grid">' +
      '<button data-time="7:10">7:10 AM</button><button data-time="15:18">3:18 PM</button><button data-time="19:45">7:45 PM</button><button data-time="23:40">11:40 PM</button><button data-time="real">Real time</button></div></div>' +
      '<div class="demo-sec"><div class="label label--light">Modes</div><div class="demo-grid">' +
      '<button data-mode="ambient">Ambient</button><button data-mode="night">Night</button><button data-fastidle>' + (App.idle.home < 60 ? 'Idle: fast ✓' : 'Idle: fast') + '</button></div></div>' +
      '<div class="demo-sec"><div class="label label--light">Alerts</div><div class="demo-grid">' +
      '<button data-alert="doorbell">Doorbell</button><button data-alert="leak">Water leak</button><button data-alert="garage">Garage open</button><button data-alert="package">Package</button></div></div>' +
      '<div class="demo-sec"><div class="label label--light">Calendar data</div><div class="demo-grid">' +
      ['normal', 'empty', 'busy'].map(function (m) {
        return '<button data-cal="' + m + '" class="' + (App.calMode === m ? 'is-on' : '') + '">' + { normal: 'Normal day', empty: 'Empty day', busy: 'Overloaded' }[m] + '</button>';
      }).join('') + '</div></div>' +
      '<p class="demo-note">Keyboard: <b>D</b> demo · <b>A</b> ambient · <b>N</b> night · <b>1–7</b> views</p>' +
      '</div>';
  }
  App.openDemo = function () {
    if (!demoEnabled()) return;
    var el = $('#demo');
    el.innerHTML = demoHTML();
    el.classList.add('is-open');
  };
  function closeDemo() { $('#demo').classList.remove('is-open'); }

  // The static demo advertises its drawer; a live page keeps the clock as a clock.
  function syncDemoUi() {
    var enabled = demoEnabled();
    var clock = $('#railClock');
    if (clock) {
      clock.setAttribute('aria-label', enabled ? 'Clock — press and hold for demo controls' : 'Clock');
      // On a live page the clock has no action; keep it as a clock, not a dead button.
      clock.disabled = !enabled;
    }
    if (!enabled) closeDemo();
  }

  function demoClick(e) {
    if (!demoEnabled()) { closeDemo(); return; }
    var b = e.target.closest('button');
    if (!b) { if (e.target === $('#demo')) closeDemo(); return; }
    if (b.hasAttribute('data-demo-close')) return closeDemo();
    if (b.dataset.time) {
      if (b.dataset.time === 'real') App.setTime(null);
      else { var p = b.dataset.time.split(':'); App.setTime(+p[0], +p[1]); }
      App.openDemo();
      return;
    }
    if (b.dataset.mode) { closeDemo(); App.setMode(b.dataset.mode); return; }
    if (b.hasAttribute('data-fastidle')) {
      var fast = App.idle.home >= 60;
      App.idle.home = fast ? 8 : 60;
      App.idle.ambient = fast ? 15 : 120;
      App.openDemo();
      return;
    }
    if (b.dataset.alert) {
      closeDemo();
      ({ doorbell: App.doorbell, leak: App.leak, garage: App.garageOpenAlert, package: App.packageNotice })[b.dataset.alert]();
      return;
    }
    if (b.dataset.cal) { App.calMode = b.dataset.cal; App.rerender(); App.openDemo(); }
  }

  App.on('ready', function () {
    syncDemoUi();
    $('#demo').addEventListener('click', demoClick);
    App.hold($('#railClock'), 700, { done: App.openDemo, enabled: demoEnabled });
    document.addEventListener('keydown', function (e) {
      if (e.target.tagName === 'INPUT') return;
      var k = e.key.toLowerCase();
      if (k === 'd' && demoEnabled()) { $('#demo').classList.contains('is-open') ? closeDemo() : App.openDemo(); }
      if (k === 'a') App.setMode('ambient');
      if (k === 'n') App.setMode('night');
      if (k === 'escape') { closeDemo(); App.closeSheet(); }
      var views = ['home', 'calendar', 'tasks', 'photos', 'cameras', 'control', 'media', 'notes'];
      if (k >= '1' && k <= '8') App.go(views[+k - 1]);
    });
  });

  // A live snapshot closes any open drawer and stops advertising it.
  App.on('data', syncDemoUi);
})();
