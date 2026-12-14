// Home control: status summary, scenes, rooms of tiles, cameras, media.
(function () {
  'use strict';
  var D = window.DATA;
  var V = { el: null, pending: {}, scene: null, camTimer: null, camAge: 4, pihole: null, piholeBusy: false, piholeTimer: null, piholeNext: 0, piholeSeq: 0 };

  function dev(id) { return D.devices.filter(function (d) { return d.id === id; })[0]; }

  // Camera images and artwork use App.keyed, because an image tag cannot send the key header.
  function camById(id) { return (D.cameras || []).filter(function (c) { return c.id === id; })[0]; }
  function camSrc(c, w) {
    if (D.camerasLive) return App.keyed('/api/camera/' + c.id + '?t=' + Date.now());
    return App.img(c.seed, w, 500);
  }

  // Optimistic device update: flip immediately, then confirm with Home Assistant or revert.
  // Returns a promise that resolves true only when the change was accepted.
  App.setDevice = function (id, patch, opts) {
    var d = dev(id);
    if (!d || V.pending[id]) return Promise.resolve(false);
    if (d.available === false) {
      App.toast('<b>' + App.esc(d.name) + '</b> is unavailable', { tone: 'error', icon: 'bolt' });
      return Promise.resolve(false);
    }
    if (d.type === 'light' && d.dimmable === false) patch = { on: !!patch.on };
    var before = {};
    Object.keys(patch).forEach(function (k) { before[k] = d[k]; d[k] = patch[k]; });
    V.pending[id] = true;
    changed([id]);
    if (D.controlLive) {
      return sendControl(id, patch).then(function () {
        delete V.pending[id];
        changed([id]);
        return true;
      }).catch(function () {
        delete V.pending[id];
        Object.keys(before).forEach(function (k) { d[k] = before[k]; });
        changed([id]);
        App.toast('Couldn’t reach <b>' + App.esc(d.name) + '</b> · Home Assistant did not answer', { tone: 'error', icon: 'bolt' });
        return false;
      });
    }
    return new Promise(function (resolve) {
      setTimeout(function () {
        delete V.pending[id];
        if (d.flaky && !(opts && opts.silent)) {
          Object.keys(before).forEach(function (k) { d[k] = before[k]; });
          App.toast('Couldn’t reach <b>' + App.esc(d.name) + '</b> · it may be offline', { tone: 'error', icon: 'bolt' });
          changed([id]);
          resolve(false);
        } else {
          paintTile(id);
          resolve(true);
        }
      }, d.flaky ? 2600 : 600);
    });
  };

  function sendControl(id, patch) {
    var body = { entity_id: id };
    Object.keys(patch).forEach(function (k) { body[k] = patch[k]; });
    return fetch('/api/control', {
      method: 'POST',
      headers: App.apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  // ------------------------------------------------------------ Pi-hole
  // One button: pause ad blocking on every Pi-hole for a few minutes, or turn it back on.
  function piholeLeft() {
    var p = V.pihole;
    if (!p || p.blocking !== false || !p.timer) return 0;
    return Math.max(0, p.timer - (Date.now() - p.fetchedAt) / 1000);
  }

  function piholeClock(seconds) {
    seconds = Math.max(0, Math.ceil(seconds));
    var m = Math.floor(seconds / 60), s = seconds % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function piholeState() {
    var p = V.pihole;
    if (!p || !p.configured) return null;
    var left = piholeLeft();
    if (p.blocking === false && p.timer && left <= 0) {
      // Pi-hole's timer has ended; show blocking again and confirm on the next poll.
      p.blocking = true;
      p.timer = null;
      left = 0;
    }
    var off = p.blocking === false;
    var unknown = p.blocking === null;
    var title, sub, action, icon = 'shield';
    if (V.piholeBusy) {
      title = 'Ad blocking';
      sub = 'Talking to Pi-hole…';
      action = 'Wait';
    } else if (p.error) {
      title = 'Pi-hole offline';
      sub = 'Tap to try again';
      action = 'Retry';
      icon = 'shieldOff';
    } else if (off) {
      title = 'Ads are off';
      sub = left > 0 ? 'Back on in ' + piholeClock(left) : 'Tap to turn blocking back on';
      action = 'Resume';
      icon = 'shieldOff';
    } else if (unknown) {
      title = 'Ad blocking';
      sub = 'Pi-hole did not report a state';
      action = 'Retry';
    } else {
      title = 'Ad blocking';
      sub = 'Ads are blocked on the network';
      action = 'Pause ' + (p.pauseMinutes || 5) + ' min';
    }
    return { off: off, title: title, sub: sub, action: action, icon: icon, busy: V.piholeBusy, hosts: p.hosts };
  }

  // Keep the button in the page and change only its text, so a tap is never lost to a repaint.
  function renderPihole() {
    var box = V.el && V.el.querySelector('.hc-pihole');
    if (!box) return;
    var state = piholeState();
    if (!state) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    if (!box.firstChild) {
      box.innerHTML = '<button type="button" class="pihole" data-pihole>' +
        '<span class="pihole-ic"></span>' +
        '<span class="pihole-tx"><b></b><small></small></span>' +
        '<span class="pihole-act"></span></button>';
    }
    box.hidden = false;
    var btn = box.firstChild;
    btn.disabled = state.busy;
    btn.classList.toggle('is-off', state.off);
    btn.classList.toggle('is-busy', state.busy);
    var icon = btn.querySelector('.pihole-ic');
    if (icon.dataset.icon !== state.icon) {
      icon.innerHTML = App.icon(state.icon, 28);
      icon.dataset.icon = state.icon;
    }
    btn.querySelector('.pihole-tx b').textContent = state.title;
    btn.querySelector('.pihole-tx small').textContent = state.sub;
    btn.querySelector('.pihole-act').textContent = state.action;
    var label = state.title + '. ' + state.action;
    if (state.hosts > 1) label += ' on ' + state.hosts + ' Pi-holes';
    btn.setAttribute('aria-label', label);
  }

  function loadPihole() {
    if (!V.el) return;
    var seq = ++V.piholeSeq;
    fetch('/api/pihole', { cache: 'no-store', headers: App.apiHeaders() })
      .then(function (res) {
        if (res.status === 404) return null;
        return res.json().catch(function () { return null; }).then(function (body) {
          if (!res.ok) {
            var error = new Error((body && body.error) || 'Pi-hole did not answer.');
            error.configured = !!(body && body.configured);
            throw error;
          }
          return body;
        });
      })
      .then(function (body) {
        if (seq !== V.piholeSeq) return;
        if (!body || body.configured === false) { V.pihole = null; renderPihole(); return; }
        body.fetchedAt = Date.now();
        V.pihole = body;
        renderPihole();
      })
      .catch(function (error) {
        if (seq !== V.piholeSeq) return;
        if (!V.pihole && error.configured) {
          // The server is set up but Pi-hole did not answer; keep the button visible so it can retry.
          V.pihole = { configured: true, blocking: null, error: true, fetchedAt: Date.now(), pauseMinutes: 5 };
          renderPihole();
        } else if (V.pihole) {
          V.pihole.error = true;
          renderPihole();
        } else {
          console.warn('[home] Pi-hole: ' + error.message);
        }
      });
  }

  function togglePihole() {
    var p = V.pihole;
    if (!p || !p.configured || V.piholeBusy) return;
    if (p.error || p.blocking === null) { p.error = false; renderPihole(); loadPihole(); return; }
    var paused = p.blocking !== false;
    V.piholeSeq++;
    V.piholeBusy = true;
    renderPihole();
    fetch('/api/pihole', {
      method: 'POST',
      headers: App.apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ paused: paused })
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (body) {
        if (!res.ok) throw new Error((body && body.error) || 'Pi-hole did not answer.');
        return body;
      });
    }).then(function (next) {
      V.piholeSeq++;
      V.piholeBusy = false;
      if (next && next.configured !== false) {
        next.fetchedAt = Date.now();
        V.pihole = next;
      }
      renderPihole();
      var mins = (next && next.pauseMinutes) || p.pauseMinutes || 5;
      App.toast(paused ? 'Ads are off for <b>' + mins + ' min</b>' : 'Ad blocking is <b>back on</b>', { icon: 'shield', ms: 3000 });
    }).catch(function (error) {
      V.piholeBusy = false;
      renderPihole();
      App.toast(App.esc(error.message || 'Pi-hole did not answer.'), { tone: 'error', icon: 'shield' });
    });
  }

  function piholeTick() {
    if (!V.pihole || V.piholeBusy) return;
    if (V.pihole.blocking === false) renderPihole();
    if (Date.now() >= V.piholeNext) {
      V.piholeNext = Date.now() + 20000;
      loadPihole();
    }
  }

  function startPihole() {
    clearInterval(V.piholeTimer);
    V.piholeNext = Date.now() + 20000;
    V.piholeTimer = setInterval(piholeTick, 1000);
    loadPihole();
  }

  function stopPihole() {
    clearInterval(V.piholeTimer);
    V.piholeTimer = null;
  }

  // ------------------------------------------------------------ tiles
  function tile(d) {
    var pend = V.pending[d.id] ? '<i class="pend"></i>' : '';
    if (d.type === 'light') {
      var lightState = d.available === false ? 'Unavailable' : d.on ? (d.dimmable === false ? 'On' : d.level + '%') : 'Off';
      var fill = d.on ? (d.dimmable === false ? 100 : d.level) : 0;
      return '<div class="tile tile--light' + (d.on ? ' is-on' : '') + (d.available === false ? ' is-unavailable' : '') + '" data-dev="' + d.id + '" style="--lvl:' + fill + '%">' +
        '<span class="tile-fill"></span>' + pend +
        '<span class="tile-icon">' + App.icon('bulb', 28) + '</span>' +
        '<span class="tile-name">' + App.esc(d.name) + '</span>' +
        '<span class="tile-state num">' + lightState + '</span></div>';
    }
    if (d.type === 'blind') {
      return '<div class="tile tile--blind' + (d.pos > 0 ? ' is-on' : '') + '" data-dev="' + d.id + '" style="--lvl:' + d.pos + '%">' +
        '<span class="tile-fill"></span>' + pend +
        '<span class="tile-icon">' + App.icon('blinds', 28) + '</span>' +
        '<span class="tile-name">' + App.esc(d.name) + '</span>' +
        '<span class="tile-state num">' + (d.pos === 0 ? 'Closed' : d.pos === 100 ? 'Open' : d.pos + '% open') + '</span></div>';
    }
    if (d.type === 'lock') {
      var unavailable = d.available === false;
      var lockState = unavailable ? 'Unavailable' : d.locked ? 'Locked<small>Hold to unlock</small>' : 'Unlocked<small>Tap to lock</small>';
      return '<div class="tile tile--lock' + (!d.locked && !unavailable ? ' is-warn' : '') + (unavailable ? ' is-unavailable' : '') + '" data-dev="' + d.id + '">' + pend +
        '<span class="tile-icon">' + App.icon(d.locked ? 'lock' : 'unlock', 28) + '</span>' +
        '<span class="tile-name">' + App.esc(d.name) + '</span>' +
        '<span class="tile-state">' + lockState + '</span>' +
        '<svg class="hold-ring" viewBox="0 0 40 40"><circle cx="20" cy="20" r="17"/></svg></div>';
    }
    if (d.type === 'garage') {
      var label = { closed: 'Closed', open: 'Open', opening: 'Opening…', closing: 'Closing…' }[d.state];
      return '<div class="tile tile--garage' + (d.state !== 'closed' ? ' is-warn' : '') + (/ing$/.test(d.state) ? ' is-moving' : '') + '" data-dev="' + d.id + '">' + pend +
        '<span class="tile-icon">' + App.icon('garage', 28) + '</span>' +
        '<span class="tile-name">' + App.esc(d.name) + '</span>' +
        '<span class="tile-state">' + label + '</span></div>';
    }
    return '';
  }

  function summary() {
    var lights = D.devices.filter(function (d) { return d.type === 'light' && d.on; });
    var locks = D.devices.filter(function (d) { return d.type === 'lock'; });
    var unlocked = locks.filter(function (d) { return !d.locked; });
    var garage = dev('g-door');
    var garageOpen = !!garage && garage.state !== 'closed';
    var hasSecurity = locks.length > 0 || !!garage;
    var secure = hasSecurity && !unlocked.length && !garageOpen;
    var roomsOn = unique(lights.map(function (l) { return l.room; })).length;
    var secCount = unlocked.length + (garageOpen ? 1 : 0);
    var secSmall = secure
      ? (garage ? 'All doors + garage' : locks.length + (locks.length === 1 ? ' lock' : ' locks') + ' closed')
      : [garageOpen ? 'Garage ' + garage.state : '', unlocked.length ? unlocked.map(function (u) { return App.esc(u.name); }).join(', ') + ' unlocked' : ''].filter(Boolean).join(' · ');
    var m = D.media;
    var mediaSmall = m ? (m.name || (m.room ? m.room + ' speaker' : 'Media')) : 'No media player';
    var mediaWord = !m ? 'None' : m.playing ? 'Playing' : m.available === false ? 'Offline'
      : m.state === 'off' ? 'Off' : m.state === 'idle' ? 'Idle' : 'Paused';
    return '<button class="sum' + (lights.length ? ' sum--warm' : '') + '" data-sum="lights"><span class="label">Lights</span><b class="num">' + lights.length + '</b><small>on in ' + roomsOn + ' room' + (roomsOn === 1 ? '' : 's') + '</small></button>' +
      '<button class="sum' + (secure ? '' : ' sum--warn') + '" data-sum="security"><span class="label">Security</span><b class="num">' + (secure ? 'Locked' : hasSecurity ? secCount : 'None') + '</b><small>' + (hasSecurity ? secSmall : 'No locks connected') + '</small></button>' +
      '<button class="sum" data-sum="media"><span class="label">Media</span><b class="num">' + mediaWord + '</b><small>' + App.esc(mediaSmall) + '</small></button>';
  }
  function unique(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }); }

  function scenes() {
    return D.scenes.map(function (s) {
      var demo = D.controlLive;
      return '<button class="scene' + (V.scene === s.id ? ' is-on' : '') + (demo ? ' is-demo' : '') + '"' + (demo ? ' aria-disabled="true" title="Demo scene"' : '') + ' data-scene="' + s.id + '">' + App.icon(s.icon, 26) + '<span>' + App.esc(s.name) + '</span></button>';
    }).join('');
  }

  function roomCount(room) {
    var on = D.devices.filter(function (d) { return d.room === room && d.type === 'light' && d.on; }).length;
    return on ? on + ' on' : 'All off';
  }
  function rooms() {
    return D.rooms.map(function (r) {
      var list = D.devices.filter(function (d) { return d.room === r.id; });
      var on = list.filter(function (d) { return d.type === 'light' && d.on; }).length;
      return '<section class="room"><div class="room-h"><h3 class="serif">' + App.esc(r.name) + '</h3><span class="label" data-room-count="' + r.id + '">' + roomCount(r.id) + '</span></div>' +
        '<div class="tiles">' + list.map(tile).join('') + '</div></section>';
    }).join('');
  }

  function cams() {
    var list = D.cameras || [];
    if (!list.length) {
      return '<div class="label">Cameras</div><div class="cams"><div class="cam cam--empty"><span>' +
        (D.camerasLive ? 'No cameras in Home Assistant' : 'No cameras') + '</span></div></div>';
    }
    return '<div class="label">Cameras · ' + (D.camerasLive ? 'live snapshots' : 'snapshots every 20s') + '</div><div class="cams">' + list.slice(0, 2).map(function (c) {
      return '<button class="cam' + (c.available === false ? ' is-unavailable' : '') + '" data-cam="' + App.esc(c.id) + '"><img src="' + camSrc(c, 800) + '" alt=""><span class="cam-name">' + App.esc(c.name) + '</span><span class="cam-age">' + (c.available === false ? 'Unavailable' : V.camAge + 's ago') + '</span></button>';
    }).join('') + '</div>';
  }

  function media() {
    var m = D.media;
    if (!m) {
      return '<div class="np-text np-text--empty"><span class="label">Media</span><b>' + (D.mediaLive ? 'No media player' : 'Nothing playing') + '</b><span>' + (D.mediaLive ? 'Add a media player in Home Assistant' : '') + '</span></div>';
    }
    var art = m.artwork
      ? '<img class="np-art" src="' + App.keyed(m.artwork) + '" alt="">'
      : m.seed
        ? '<img class="np-art" src="' + App.img(m.seed, 160, 160) + '" alt="">'
        : '<span class="np-art np-art--empty">' + App.icon('play', 28) + '</span>';
    var title = m.title || (m.available === false ? 'Unavailable' : m.playing ? 'Playing' : 'Nothing playing');
    return art +
      '<div class="np-text"><span class="label">' + App.esc(m.name || m.room || 'Media') + '</span><b>' + App.esc(title) + '</b><span>' + App.esc(m.artist || '') + '</span></div>' +
      '<button class="np-btn" data-play aria-label="' + (m.playing ? 'Pause' : 'Play') + '">' + App.icon(m.playing ? 'pause' : 'play', 30) + '</button>';
  }

  // Play/pause: optimistic, then confirm with Home Assistant or revert.
  function togglePlay() {
    var m = D.media;
    if (!m) return;
    if (!D.mediaLive) {
      m.playing = !m.playing;
      paintPart('.hc-media', media());
      paintPart('.hc-sum', summary());
      return;
    }
    if (m.available === false) {
      App.toast('<b>' + App.esc(m.name) + '</b> is unavailable', { tone: 'error', icon: 'play' });
      return;
    }
    if (m.canPlayPause === false) {
      App.toast('<b>' + App.esc(m.name) + '</b> cannot play or pause from here', { tone: 'error', icon: 'play' });
      return;
    }
    var want = !m.playing, before = m.playing;
    m.playing = want;
    paintPart('.hc-media', media());
    paintPart('.hc-sum', summary());
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timeout = controller ? setTimeout(function () { controller.abort(); }, 12000) : null;
    fetch('/api/control', {
      method: 'POST',
      headers: App.apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ entity_id: m.entity_id, playing: want }),
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function () {
      App.toast(want ? 'Playing on <b>' + App.esc(m.name) + '</b>' : 'Paused <b>' + App.esc(m.name) + '</b>', { icon: want ? 'play' : 'pause', ms: 2200 });
    }).catch(function () {
      m.playing = before;
      paintPart('.hc-media', media());
      paintPart('.hc-sum', summary());
      App.toast('Couldn’t reach <b>' + App.esc(m.name) + '</b> · Home Assistant did not answer', { tone: 'error', icon: 'play' });
    }).finally(function () { if (timeout) clearTimeout(timeout); });
  }

  // Granular updates: an action repaints only what it touched (full paint() rebuilds ~270 nodes,
  // which costs ~350ms on the wall tablet).
  function paintTile(id) {
    var d = dev(id);
    [V.el && V.el.querySelector('.hc-rooms'), V.sheetBox].forEach(function (root) {
      var old = root && root.querySelector('[data-dev="' + id + '"]');
      if (!old) return;
      var tmp = document.createElement('div');
      tmp.innerHTML = tile(d);
      var nt = tmp.firstChild;
      old.parentNode.replaceChild(nt, old);
      bindTile(nt);
    });
    var c = V.el && V.el.querySelector('[data-room-count="' + d.room + '"]');
    if (c) c.textContent = roomCount(d.room);
  }
  function paintPart(sel, html) { if (V.el) V.el.querySelector(sel).innerHTML = html; }
  function syncHomeStatus() {
    if (!D.homeStatus) return;
    var lights = D.devices.filter(function (d) { return d.type === 'light'; });
    var locks = D.devices.filter(function (d) { return d.type === 'lock'; });
    D.homeStatus.lightsOn = lights.filter(function (d) { return d.on; }).length;
    D.homeStatus.lightsTotal = lights.length;
    D.homeStatus.hasLocks = locks.length > 0;
    D.homeStatus.locked = locks.length > 0 && locks.every(function (d) { return d.locked; });
    D.homeStatus.locks = locks.length;
    D.homeStatus.unlocked = locks.filter(function (d) { return !d.locked; }).map(function (d) { return d.name; });
  }
  function changed(ids) {
    ids.forEach(paintTile);
    paintPart('.hc-sum', summary());
    syncHomeStatus();
    App.emit('data');
  }

  function paint() {
    if (!V.el) return;
    var el = V.el;
    el.querySelector('.hc-sum').innerHTML = summary();
    el.querySelector('.hc-scenes').innerHTML = scenes();
    var rs = el.querySelector('.hc-rooms'), st = rs.scrollTop;
    rs.innerHTML = rooms();
    rs.scrollTop = st;
    bindTiles(rs);
    el.querySelector('.hc-media').innerHTML = media();
    renderPihole();
  }

  // ------------------------------------------------------------ tile gestures
  // Lights + blinds: tap toggles, horizontal drag sets level (whole tile is the slider).
  function sliderTile(t, d) {
    if (d.available === false) return;
    if (d.type === 'light' && d.dimmable === false) {
      t.addEventListener('click', function () {
        if (!V.pending[d.id]) App.setDevice(d.id, { on: !d.on });
      });
      return;
    }
    var sx, startLvl, dragging = false, w;
    t.addEventListener('pointerdown', function (e) {
      sx = e.clientX; dragging = false; w = t.getBoundingClientRect().width;
      startLvl = d.type === 'light' ? (d.on ? d.level : 0) : d.pos;
      try { t.setPointerCapture(e.pointerId); } catch (err) {}
    });
    t.addEventListener('pointermove', function (e) {
      if (sx == null) return;
      var dx = e.clientX - sx;
      if (!dragging && Math.abs(dx) > 10) { dragging = true; t.classList.add('is-drag'); }
      if (!dragging) return;
      var lvl = Math.max(0, Math.min(100, Math.round(startLvl + dx / w * 100)));
      t.style.setProperty('--lvl', lvl + '%');
      t.classList.toggle('is-on', lvl > 0);
      t.querySelector('.tile-state').textContent = d.type === 'light' ? (lvl ? lvl + '%' : 'Off') : (lvl === 0 ? 'Closed' : lvl === 100 ? 'Open' : lvl + '% open');
      t._lvl = lvl;
    });
    t.addEventListener('pointerup', function () {
      if (sx == null) return;
      sx = null;
      t.classList.remove('is-drag');
      V.scene = null;
      if (dragging) {
        var lvl = t._lvl;
        if (d.type === 'light') App.setDevice(d.id, lvl ? { on: true, level: lvl } : { on: false });
        else App.setDevice(d.id, { pos: lvl });
      } else if (d.type === 'light') App.setDevice(d.id, { on: !d.on, level: d.level || 100 });
      else App.setDevice(d.id, { pos: d.pos > 0 ? 0 : 100 });
    });
    t.addEventListener('pointercancel', function () { sx = null; t.classList.remove('is-drag'); paintTile(d.id); });
  }

  function bindTiles(root) { App.$$('[data-dev]', root).forEach(bindTile); }
  function bindTile(t) {
    (function () {
      var d = dev(t.dataset.dev);
      if (!d) return;
      if (d.type === 'light' || d.type === 'blind') sliderTile(t, d);
      if (d.type === 'lock') {
        App.hold(t, 1000, {
          enabled: function () { return d.locked; },
          done: function () {
            V.lastHold = Date.now();
            App.setDevice(d.id, { locked: false }).then(function (ok) {
              if (ok) App.toast('<b>' + App.esc(d.name) + '</b> unlocked', { icon: 'unlock' });
            });
          },
          cancel: function () { App.toast('Hold for a second to unlock <b>' + App.esc(d.name) + '</b>', { icon: 'lock', ms: 2200 }); }
        });
        t.addEventListener('click', function () {
          if (!d.locked && Date.now() - (V.lastHold || 0) > 800) {
            App.setDevice(d.id, { locked: true }).then(function (ok) {
              if (ok) App.toast('<b>' + App.esc(d.name) + '</b> locked', { icon: 'lock' });
            });
          }
        });
      }
      if (d.type === 'garage') t.addEventListener('click', function () { App.openGarageSheet(); });
    })();
  }

  // Slide-to-confirm for the garage
  App.openGarageSheet = function () {
    var g = dev('g-door'), opening = g.state === 'closed';
    App.sheet('<div class="sheet-pad"><div class="label">Garage door · currently ' + g.state + '</div><h2 class="serif sheet-h">' + (opening ? 'Open' : 'Close') + ' the garage?</h2>' +
      '<p class="sheet-p">' + (opening ? 'Make sure the driveway is clear.' : 'The door will stop and reverse if anything is in the way.') + '</p>' +
      '<div class="slide-confirm"><span class="sc-label">Slide to ' + (opening ? 'open' : 'close') + ' →</span><span class="sc-fill"></span><span class="sc-knob">' + App.icon('garage', 30) + '</span></div></div>', {
      onMount: function (s, close) {
        var track = s.querySelector('.slide-confirm'), knob = s.querySelector('.sc-knob'), fill = s.querySelector('.sc-fill');
        var sx = null, max;
        knob.addEventListener('pointerdown', function (e) {
          sx = e.clientX; max = track.getBoundingClientRect().width - knob.getBoundingClientRect().width - 8;
          knob.setPointerCapture(e.pointerId);
        });
        knob.addEventListener('pointermove', function (e) {
          if (sx == null) return;
          var k = App.$('#stage').getBoundingClientRect().height / 800;
          var x = Math.max(0, Math.min(max / k, (e.clientX - sx) / k));
          knob.style.transform = 'translateX(' + x + 'px)';
          fill.style.width = (x + 76) + 'px';
          knob._x = x; knob._max = max / k;
        });
        knob.addEventListener('pointerup', function () {
          if (sx == null) return;
          sx = null;

          if (knob._x >= knob._max - 6) {
            close();
            g.state = opening ? 'opening' : 'closing';
            V.scene = null;
            changed(['g-door']);
            setTimeout(function () { g.state = opening ? 'open' : 'closed'; changed(['g-door']); App.toast('Garage ' + g.state, { icon: 'garage', ms: 2500 }); }, 4000);
          } else { knob.style.transform = ''; fill.style.width = ''; }
        });
      }
    });
  };

  App.cameraSheet = function (c, age) {
    if (!c) return;
    if (c.available === false) {
      App.toast('<b>' + App.esc(c.name) + '</b> is unavailable', { tone: 'error', icon: 'camera' });
      return;
    }
    var shown = age == null ? V.camAge : Math.max(0, age);
    App.sheet('<div class="cam-big" data-big-cam="' + App.esc(c.id) + '"><img src="' + camSrc(c, 1200) + '" alt=""><div class="cam-big-bar"><span class="tk-live"><i></i>' + App.esc(c.name) + '</span><span class="label label--light cam-old">Snapshot · ' + shown + 's ago</span></div></div>', { cls: 'sheet--cam' });
  };

  function listSheet(kind) {
    var list = D.devices.filter(function (d) { return kind === 'lights' ? d.type === 'light' : (d.type === 'lock' || d.type === 'garage'); });
    if (kind === 'lights') list.sort(function (a, b) { return b.on - a.on; });
    App.sheet('<div class="sheet-pad"><div class="label">' + (kind === 'lights' ? 'Every light in the house' : dev('g-door') ? 'Doors + garage' : 'Locks') + '</div>' +
      '<h2 class="serif sheet-h">' + (kind === 'lights' ? 'Lights' : 'Security') + '</h2>' +
      '<div class="tiles tiles--sheet">' + list.map(tile).join('') + '</div>' +
      '<div class="sheet-actions">' + (kind === 'lights' ? '<button class="btn btn--solid" data-alloff>Turn everything off</button>' : '<button class="btn btn--solid" data-lockall>Lock all doors</button>') + '</div></div>', {
      cls: 'sheet--wide',
      onClose: function () { V.sheetBox = null; },
      onMount: function (s, close) {
        var box = s.querySelector('.tiles--sheet');
        V.sheetBox = box;
        bindTiles(box);
        var off = s.querySelector('[data-alloff]'), lk = s.querySelector('[data-lockall]');
        if (off) off.onclick = function () {
          var prev = D.devices.filter(function (d) { return d.type === 'light' && d.on; });
          if (!prev.length) { close(); App.toast('All lights are already off', { icon: 'bulb' }); return; }
          close();
          prev.forEach(function (d) { App.setDevice(d.id, { on: false }, { silent: true }); });
          App.toast('Turning off ' + prev.length + ' light' + (prev.length === 1 ? '' : 's'), {
            icon: 'bulb', undo: function () {
              prev.forEach(function (d) { App.setDevice(d.id, { on: true, level: d.level || 100 }, { silent: true }); });
            }
          });
        };
        if (lk) lk.onclick = function () {
          var locks = D.devices.filter(function (d) { return d.type === 'lock' && !d.locked; });
          if (!locks.length) { close(); App.toast('All locks are already locked', { icon: 'lock' }); return; }
          close();
          locks.forEach(function (d) { App.setDevice(d.id, { locked: true }, { silent: true }); });
          App.toast('Locking ' + locks.length + ' door' + (locks.length === 1 ? '' : 's'), { icon: 'lock' });
        };
      }
    });
  }

  function applyScene(id) {
    if (D.controlLive) {
      App.toast('Scenes are demo-only for now', { icon: 'sliders', ms: 2200 });
      return;
    }
    var s = D.scenes.filter(function (x) { return x.id === id; })[0];
    var snapshot = D.devices.map(function (d) { return Object.assign({}, d); });
    var prevScene = V.scene;
    Object.keys(s.set).forEach(function (k) {
      var d = dev(k), v = s.set[k];
      if (d.type === 'blind') d.pos = v;
      else if (v === 0) d.on = false;
      else { d.on = true; d.level = v; }
    });
    if (id === 'away' || id === 'night') D.devices.forEach(function (d) { if (d.type === 'lock') d.locked = true; });
    V.scene = id;
    function diff() {
      return snapshot.filter(function (o) { var d = dev(o.id); return o.on !== d.on || o.level !== d.level || o.pos !== d.pos || o.locked !== d.locked; })
        .map(function (o) { return o.id; });
    }
    var ids = diff();
    paintPart('.hc-scenes', scenes());
    changed(ids);
    App.toast('<b>' + App.esc(s.name) + '</b> scene on', {
      icon: s.icon, undo: function () {
        snapshot.forEach(function (o) { Object.assign(dev(o.id), o); });
        V.scene = prevScene;
        paintPart('.hc-scenes', scenes());
        changed(ids);
      }
    });
  }

  function onClick(e) {
    var t;
    if ((t = e.target.closest('[data-pihole]'))) return togglePihole();
    if ((t = e.target.closest('[data-scene]'))) return applyScene(t.dataset.scene);
    if ((t = e.target.closest('[data-sum]'))) {
      var k = t.dataset.sum;
      if (k === 'lights' || k === 'security') return listSheet(k);
      var target = V.el.querySelector('.hc-media');
      target.classList.add('is-pulse'); setTimeout(function () { target.classList.remove('is-pulse'); }, 900);
      return;
    }
    if ((t = e.target.closest('[data-cam]'))) return App.cameraSheet(camById(t.dataset.cam));
    if ((t = e.target.closest('[data-play]'))) return togglePlay();
  }
  // Reload the live snapshots; the demo images do not change.
  function refreshCams() {
    App.$$('[data-cam] img', V.el).forEach(function (img) {
      var c = camById(img.closest('[data-cam]').dataset.cam);
      if (c) img.src = camSrc(c, 800);
    });
    var big = document.querySelector('.cam-big[data-big-cam]');
    if (big) {
      var c = camById(big.dataset.bigCam);
      if (c) big.querySelector('img').src = camSrc(c, 1200);
    }
  }
  function camTimer() {
    clearInterval(V.camTimer);
    V.camTimer = setInterval(function () {
      V.camAge = V.camAge >= 20 ? 1 : V.camAge + 1;
      App.$$('.cam-age', V.el).forEach(function (a) {
        var c = camById(a.closest('[data-cam]').dataset.cam);
        a.textContent = c && c.available === false ? 'Unavailable' : V.camAge + 's ago';
      });
      var old = document.querySelector('.cam-old');
      if (old) old.textContent = 'Snapshot · ' + V.camAge + 's ago';
      if (D.camerasLive && V.camAge === 1) refreshCams();
    }, 1000);
  }

  function updateNote() {
    if (!V.el) return;
    var note = V.el.querySelector('.live-note');
    if (!note) {
      note = document.createElement('div');
      note.className = 'live-note';
      V.el.querySelector('.hc-left').prepend(note);
    }
    var stale = D.live && D.live.source === 'stale';
    var liveBits = [];
    if (D.controlLive) liveBits.push('lights and lock');
    if (D.camerasLive) liveBits.push('cameras');
    if (D.mediaLive) liveBits.push('media');
    note.textContent = !liveBits.length
      ? 'Demo controls · not connected to Home Assistant yet'
      : stale
        ? 'Live data is stale · reconnecting'
        : 'Live: ' + liveBits.join(', ') + (D.controlLive ? ' · scenes are demo' : '');
  }
  App.on('data', updateNote);

  App.register('control', {
    show: function (el) {
      if (!V.el) {
        V.el = el;
        el.innerHTML = '<div class="hc">' +
          '<div class="hc-left"><div class="hc-sum"></div><div class="hc-pihole" hidden></div><div class="hc-scenes"></div><div class="hc-rooms"></div></div>' +
          '<div class="hc-right"><div class="hc-cams"></div><div class="hc-media card"></div></div>' +
          '</div>';
        el.addEventListener('click', onClick);
      }
      updateNote();
      V.camAge = 0;
      el.querySelector('.hc-cams').innerHTML = cams();
      paint();
      camTimer();
      startPihole();
    },
    resume: function () { camTimer(); startPihole(); },
    hide: function () { clearInterval(V.camTimer); stopPihole(); }
  });
})();
