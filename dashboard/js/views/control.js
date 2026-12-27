// Home control: summary, house status, routines, safety, rooms, alarm, front door, media.
// Demo mode keeps the old scenes and two-camera block.
(function () {
  'use strict';
  var D = window.DATA;
  var V = {
    el: null, pending: {}, scene: null, camTimer: null, camAge: 4,
    pihole: null, piholeBusy: false, piholeTimer: null, piholeNext: 0, piholeSeq: 0,
    scriptBusy: {}, alarmBusy: false, chimeBusy: false, outsideBusy: false,
    mediaHold: null, sig: '',
  };

  function dev(id) { return D.devices.filter(function (d) { return d.id === id; })[0]; }

  // Camera images and artwork use App.keyed, because an image tag cannot send the key header.
  function camById(id) { return (D.cameras || []).filter(function (c) { return c.id === id; })[0]; }
  function camSrc(c, w) {
    if (D.camerasLive) return App.keyed('/api/camera/' + c.id + '?w=' + (w || 800) + '&t=' + Date.now());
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
    if ((d.type === 'light' || d.type === 'fan') && d.dimmable === false) patch = { on: !!patch.on };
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
    }).then(function (data) {
      if (App.refreshAfterAction) App.refreshAfterAction();
      return data;
    });
  }

  function sendControlScript(script) {
    return fetch('/api/control', {
      method: 'POST',
      headers: App.apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ script: script })
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (data) {
      if (App.refreshAfterAction) App.refreshAfterAction(900);
      return data;
    });
  }

  function clock(seconds) {
    seconds = Math.max(0, Math.round(seconds));
    var h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
    if (h) return h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function napLabel() {
    var n = D.napTimer;
    if (!n) return '';
    if (n.state === 'active') {
      var left = n.endsAt ? Math.max(0, Math.round((new Date(n.endsAt).getTime() - Date.now()) / 1000)) : (n.remaining || 0);
      return clock(left) + ' left';
    }
    if (n.state === 'paused') return 'Paused · ' + clock(n.remaining || 0);
    return 'Off';
  }

  function timeAgo(iso) {
    if (!iso) return 'No activity yet';
    var t = new Date(iso).getTime();
    if (!isFinite(t)) return 'No activity yet';
    var s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return 'Just now';
    var m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    var h = Math.round(m / 60);
    if (h < 24) return h + 'h ago';
    return Math.round(h / 24) + 'd ago';
  }

  function runRoutine(script, name) {
    if (!D.controlLive) {
      App.toast('Routines are live-only for now', { icon: 'bolt', ms: 2200 });
      return;
    }
    if (V.scriptBusy[script]) return;
    V.scriptBusy[script] = true;
    paintRoutines();
    sendControlScript(script).then(function () {
      delete V.scriptBusy[script];
      paintRoutines();
      App.toast('<b>' + App.esc(name) + '</b> started', { icon: 'bolt', ms: 2200 });
    }).catch(function () {
      delete V.scriptBusy[script];
      paintRoutines();
      App.toast('Couldn’t run <b>' + App.esc(name) + '</b>', { tone: 'error', icon: 'bolt' });
    });
  }

  function toggleNap() {
    var n = D.napTimer;
    if (!n) return;
    if (!D.controlLive) {
      App.toast('Nap timer is live-only for now', { icon: 'clock', ms: 2200 });
      return;
    }
    if (V.scriptBusy[n.script]) return;
    V.scriptBusy[n.script] = true;
    paintRoutines();
    var wasOn = n.state === 'active' || n.state === 'paused';
    sendControlScript(n.script).then(function () {
      delete V.scriptBusy[n.script];
      paintRoutines();
      App.toast(wasOn ? 'Nap timer <b>stopped</b>' : 'Nap timer <b>started</b>', { icon: 'clock', ms: 2200 });
    }).catch(function () {
      delete V.scriptBusy[n.script];
      paintRoutines();
      App.toast('Couldn’t change the <b>nap timer</b>', { tone: 'error', icon: 'clock' });
    });
  }

  function routines() {
    var list = D.homeRoutines || [];
    var tiles = list.map(function (r) {
      var busy = !!V.scriptBusy[r.script];
      return '<button type="button" class="routine' + (busy ? ' is-busy' : '') + '" data-script="' + App.esc(r.script) + '" data-rname="' + App.esc(r.name) + '"' + (r.available === false || busy ? ' disabled' : '') + '>' +
        '<span class="routine-ic">' + App.icon(r.icon || 'bolt', 24) + '</span>' +
        '<span class="routine-name">' + App.esc(r.name) + '</span></button>';
    }).join('');
    var n = D.napTimer;
    var nap = '';
    if (n) {
      var active = n.state === 'active' || n.state === 'paused';
      var busy = !!V.scriptBusy[n.script];
      nap = '<button type="button" class="routine routine--nap' + (active ? ' is-on' : '') + (busy ? ' is-busy' : '') + '" data-nap' + (busy ? ' disabled' : '') + '>' +
        '<span class="routine-ic">' + App.icon('clock', 24) + '</span>' +
        '<span class="routine-name">Nap Timer</span>' +
        '<small class="nap-sub">' + (busy ? 'Working…' : napLabel()) + '</small></button>';
    }
    if (!tiles && !nap) return '';
    return '<div class="routines-head"><span class="label">Routines</span><span class="label">Tap to run</span></div><div class="routines-grid">' + tiles + nap + '</div>';
  }

  function paintRoutines() {
    if (!V.el) return;
    var box = V.el.querySelector('.hc-routines');
    if (box) box.innerHTML = routines();
  }

  function alarm() {
    var a = D.alarm;
    if (!a) {
      return '<div class="alarm-top"><span class="label">House Alarm</span><span class="alarm-ic">' + App.icon('shield', 24) + '</span></div>' +
        '<b class="alarm-state is-off">Not connected</b><small class="alarm-hint">Add an alarm panel in Home Assistant</small>';
    }
    var cls = a.available === false ? ' is-off' : a.state === 'triggered' ? ' is-alert' : a.state === 'disarmed' ? ' is-off' : ' is-armed';
    var modes = a.modes.map(function (m) {
      return '<button type="button" class="alarm-mode' + (m.active ? ' is-on' : '') + '" data-alarm="' + m.id + '"' + (a.available === false || V.alarmBusy ? ' disabled' : '') + '>' + App.esc(m.label) + '</button>';
    }).join('');
    return '<div class="alarm-top"><span class="label">House Alarm</span><span class="alarm-ic">' + App.icon('shield', 24) + '</span></div>' +
      '<b class="alarm-state' + cls + '">' + App.esc(a.label) + '</b>' +
      '<div class="alarm-modes">' + modes + '</div>' +
      '<small class="alarm-hint">' + (a.available === false ? 'Alarm is unavailable' : V.alarmBusy ? 'Talking to Home Assistant…' : 'Hold a mode for 1 second') + '</small>';
  }

  function bindAlarm() {
    if (!V.el) return;
    App.$$('[data-alarm]', V.el).forEach(function (btn) {
      var mode = btn.dataset.alarm;
      App.hold(btn, 1000, {
        enabled: function () {
          var a = D.alarm;
          var m = a && a.modes.filter(function (x) { return x.id === mode; })[0];
          return !!m && !m.active && a.available !== false && !V.alarmBusy;
        },
        done: function () { setAlarm(mode); },
        cancel: function () {
          var a = D.alarm;
          var m = a && a.modes.filter(function (x) { return x.id === mode; })[0];
          if (m && !m.active) App.toast('Hold for a second to set the alarm to <b>' + App.esc(m.label) + '</b>', { icon: 'shield', ms: 1800 });
        }
      });
    });
  }

  function paintAlarm() {
    if (!V.el) return;
    var box = V.el.querySelector('.hc-alarm');
    if (!box) return;
    box.innerHTML = alarm();
    bindAlarm();
  }

  function setAlarm(mode) {
    var a = D.alarm;
    if (!a || a.available === false || V.alarmBusy) return;
    if (!D.controlLive) {
      App.toast('Alarm controls are live-only for now', { icon: 'shield', ms: 2200 });
      return;
    }
    var target = a.modes.filter(function (m) { return m.id === mode; })[0];
    if (!target || target.active) return;
    V.alarmBusy = true;
    paintAlarm();
    sendControl(a.entity_id, { mode: mode }).then(function () {
      V.alarmBusy = false;
      a.modes.forEach(function (m) { m.active = m.id === mode; });
      a.state = mode === 'disarm' ? 'disarmed' : 'armed_' + mode;
      a.label = target.label;
      paintAlarm();
      paintHouse();
      App.toast('Alarm set to <b>' + App.esc(target.label) + '</b>', { icon: 'shield', ms: 2500 });
    }).catch(function () {
      V.alarmBusy = false;
      paintAlarm();
      App.toast('Couldn’t change the <b>house alarm</b>', { tone: 'error', icon: 'shield' });
    });
  }

  function house() {
    var h = D.house;
    if (!h) return '';
    var a = D.alarm || h.alarm;
    var alarmText = a ? (a.available === false ? 'Offline' : a.label) : 'None';
    var alarmCls = !a ? '' : a.available === false ? '' : a.state === 'triggered' ? ' is-warn' : a.state === 'disarmed' ? '' : ' is-on';
    var lockDevices = D.devices.filter(function (d) { return d.type === 'lock'; });
    var locks = lockDevices.length ? {
      total: lockDevices.length,
      locked: lockDevices.every(function (d) { return d.locked; }),
      unlocked: lockDevices.filter(function (d) { return !d.locked; }).map(function (d) { return d.name; })
    } : (h.locks || { total: 0, locked: false, unlocked: [] });
    var lockText = !locks.total ? 'None' : locks.locked ? 'Locked' : (locks.unlocked && locks.unlocked.length ? locks.unlocked.length + ' open' : 'Unlocked');
    var lockCls = locks.total && !locks.locked ? ' is-warn' : '';
    var doors = (h.doors || []).map(function (d) {
      var text = !d.available ? 'Offline' : d.open ? 'Open' : 'Closed';
      return '<span class="house-pill' + (d.open ? ' is-warn' : '') + '">' + App.icon('door', 18) + '<span>' + App.esc(d.name) + '</span><b>' + text + '</b></span>';
    }).join('');
    var out = h.outsideLights;
    var outDev = out && dev(out.entity_id);
    var outOn = outDev ? outDev.on : !!(out && out.on);
    var outAvailable = outDev ? outDev.available !== false : !!(out && out.available !== false);
    var outText = !out ? 'None' : !outAvailable ? 'Offline' : outOn ? 'On' : 'Off';
    var outCls = out && outAvailable && outOn ? ' is-on' : '';
    return '<span class="house-pill' + alarmCls + '">' + App.icon('shield', 18) + '<span>Alarm</span><b>' + App.esc(alarmText) + '</b></span>' +
      '<button type="button" class="house-pill' + lockCls + '" data-house="locks">' + App.icon(locks.total && locks.locked ? 'lock' : 'unlock', 18) + '<span>Locks</span><b>' + App.esc(lockText) + '</b></button>' +
      doors +
      '<button type="button" class="house-pill' + outCls + '" data-house="outside">' + App.icon('bulb', 18) + '<span>Outside</span><b>' + outText + '</b></button>';
  }

  function paintHouse() {
    if (!V.el) return;
    var box = V.el.querySelector('.hc-house');
    if (box) box.innerHTML = house();
  }

  function safety() {
    var s = D.safety;
    if (!s) {
      return '<div class="safety-top"><span class="safety-ic">' + App.icon('shield', 24) + '</span><div class="safety-tx"><span class="label">Safety</span><b>Not connected</b></div></div>';
    }
    var title = s.status === 'leak' ? 'Water leak' : s.status === 'attention' ? 'Needs attention' : 'All clear';
    var leaks = (s.leaks || []).map(function (l) {
      var c = l.active ? ' is-alert' : l.offline ? ' is-warn' : ' is-ok';
      var t = l.active ? 'Leak' : l.offline ? 'Offline' : 'Dry';
      return '<span class="leak' + c + '"><i></i>' + App.esc(l.name) + ' <b>' + t + '</b></span>';
    }).join('');
    return '<div class="safety-top"><span class="safety-ic">' + App.icon('shield', 24) + '</span><div class="safety-tx"><span class="label">Safety</span><b>' + title + '</b></div><span class="safety-detail">' + App.esc(s.detail || '') + '</span></div>' +
      '<div class="safety-leaks">' + leaks + '</div>';
  }

  function paintSafety() {
    if (!V.el) return;
    var box = V.el.querySelector('.hc-safety');
    if (!box) return;
    var s = D.safety;
    box.className = 'hc-safety card' + (s && s.status === 'leak' ? ' is-alert' : s && s.status === 'attention' ? ' is-warn' : '');
    box.innerHTML = safety();
  }

  function frontDoor() {
    var fd = D.frontDoor;
    if (!fd) {
      return '<div class="fd-head"><span class="label">Front Door</span></div><div class="fd-empty">' + App.icon('door', 40) + '<span>Connect Home Assistant to see the front door</span></div>';
    }
    var cam = fd.camera || {};
    var camOk = cam.available !== false;
    var camHtml;
    if (!camOk) {
      camHtml = '<div class="fd-cam fd-cam--empty"><span>Camera unavailable</span></div>';
    } else {
      camHtml = '<button type="button" class="fd-cam" data-fd-cam><img src="' + camSrc(cam, 800) + '" alt=""><span class="fd-age">' + (V.camAge ? V.camAge + 's ago' : 'Live') + '</span></button>';
    }
    var batt = fd.battery == null ? '—' : fd.battery + '%';
    var battCls = fd.battery != null && fd.battery <= 20 ? ' is-warn' : '';
    var chime = fd.chime;
    var chimeHtml = chime
      ? '<button type="button" class="fd-chime' + (chime.on ? ' is-on' : '') + (chime.available === false ? ' is-unavailable' : '') + '" data-chime' + (chime.available === false || V.chimeBusy ? ' disabled' : '') + '>' +
        '<span class="fd-chime-ic">' + App.icon('bell', 22) + '</span>' +
        '<span class="fd-chime-tx"><b>Chime</b><small>' + (chime.available === false ? 'Unavailable' : V.chimeBusy ? 'Working…' : chime.on ? 'On' : 'Off') + '</small></span>' +
        '<span class="fd-chime-sw"><i></i></span></button>'
      : '';
    return '<div class="fd-head"><span class="label">Front Door</span><span class="fd-live' + (camOk ? '' : ' is-offline') + '"><i></i>' + (camOk ? 'Live' : 'Offline') + '</span></div>' +
      camHtml +
      '<div class="fd-info">' +
        '<div class="fd-row"><span class="label">Last activity</span><b class="fd-last">' + App.esc(timeAgo(fd.lastActivity)) + '</b></div>' +
        '<div class="fd-row"><span class="label">Battery</span><b class="fd-batt' + battCls + '">' + batt + '</b></div>' +
        chimeHtml +
      '</div>';
  }

  function paintFrontDoor() {
    if (!V.el) return;
    var box = V.el.querySelector('.hc-frontdoor');
    if (box) box.innerHTML = frontDoor();
  }

  function toggleChime() {
    var fd = D.frontDoor;
    if (!fd || !fd.chime || fd.chime.available === false || V.chimeBusy) return;
    if (!D.controlLive) {
      App.toast('Front door chime is live-only for now', { icon: 'bell', ms: 2200 });
      return;
    }
    var want = !fd.chime.on;
    V.chimeBusy = true;
    fd.chime.on = want;
    paintFrontDoor();
    sendControl(fd.chime.entity_id, { on: want }).then(function () {
      V.chimeBusy = false;
      paintFrontDoor();
      App.toast('Front door chime <b>' + (want ? 'on' : 'off') + '</b>', { icon: 'bell', ms: 2000 });
    }).catch(function () {
      V.chimeBusy = false;
      fd.chime.on = !want;
      paintFrontDoor();
      App.toast('Couldn’t change the <b>front door chime</b>', { tone: 'error', icon: 'bell' });
    });
  }

  function openFrontDoor() {
    var fd = D.frontDoor;
    if (!fd || !fd.camera) return;
    App.cameraSheet({ id: fd.camera.id, name: fd.camera.name, available: fd.camera.available }, V.camAge);
  }

  function toggleOutside() {
    var h = D.house;
    if (!h || !h.outsideLights || h.outsideLights.available === false || V.outsideBusy) return;
    var id = h.outsideLights.entity_id;
    var d = dev(id);
    var want = d ? !d.on : !h.outsideLights.on;
    if (d) {
      App.setDevice(id, { on: want }).then(function (ok) {
        if (ok) App.toast('Outside lights <b>' + (want ? 'on' : 'off') + '</b>', { icon: 'bulb', ms: 2000 });
      });
      return;
    }
    if (!D.controlLive) return;
    V.outsideBusy = true;
    h.outsideLights.on = want;
    paintHouse();
    sendControl(id, { on: want }).then(function () {
      V.outsideBusy = false;
      paintHouse();
      App.toast('Outside lights <b>' + (want ? 'on' : 'off') + '</b>', { icon: 'bulb', ms: 2000 });
    }).catch(function () {
      V.outsideBusy = false;
      h.outsideLights.on = !want;
      paintHouse();
      App.toast('Couldn’t change the <b>outside lights</b>', { tone: 'error', icon: 'bulb' });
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
    if (d.type === 'fan') {
      var fanState = d.available === false ? 'Unavailable' : d.on ? (d.dimmable === false ? 'On' : d.level + '%') : 'Off';
      var fanFill = d.on ? (d.dimmable === false ? 100 : d.level) : 0;
      return '<div class="tile tile--fan' + (d.on ? ' is-on' : '') + (d.available === false ? ' is-unavailable' : '') + '" data-dev="' + d.id + '" style="--lvl:' + fanFill + '%">' +
        '<span class="tile-fill"></span>' + pend +
        '<span class="tile-icon">' + App.icon('fan', 28) + '</span>' +
        '<span class="tile-name">' + App.esc(d.name) + '</span>' +
        '<span class="tile-state num">' + fanState + '</span></div>';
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
    var mediaWord = !m ? 'None' : mediaPlaying(m) ? 'Playing' : m.available === false ? 'Offline'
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
    var on = D.devices.filter(function (d) { return d.room === room && (d.type === 'light' || d.type === 'fan') && d.on; }).length;
    return on ? on + ' on' : 'All off';
  }
  function rooms() {
    return D.rooms.map(function (r) {
      var list = D.devices.filter(function (d) { return d.room === r.id; });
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

  // Keep an optimistic play/pause state until a snapshot confirms it, or the hold expires.
  function mediaPlaying(m) {
    if (!m) return false;
    var h = V.mediaHold;
    if (!h) return !!m.playing;
    if (h.entity_id !== m.entity_id || Date.now() > h.until) { V.mediaHold = null; return !!m.playing; }
    var stamp = (D.live && D.live.updated) || '';
    if (h.stamp !== stamp) {
      h.stamp = stamp;
      if (!!m.playing === h.playing) { V.mediaHold = null; return !!m.playing; }
    }
    return h.playing;
  }

  function media() {
    var m = D.media;
    if (!m) {
      return '<div class="np-text np-text--empty"><span class="label">Media</span><b>' + (D.mediaLive ? 'No media player' : 'Nothing playing') + '</b><span>' + (D.mediaLive ? 'Add a media player in Home Assistant' : '') + '</span></div>';
    }
    var playing = mediaPlaying(m);
    var art = m.artwork
      ? '<img class="np-art" src="' + App.keyed(m.artwork) + '" alt="">'
      : m.seed
        ? '<img class="np-art" src="' + App.img(m.seed, 160, 160) + '" alt="">'
        : '<span class="np-art np-art--empty">' + App.icon('play', 28) + '</span>';
    var title = m.title || (m.available === false ? 'Unavailable' : playing ? 'Playing' : 'Nothing playing');
    return art +
      '<div class="np-text"><span class="label">' + App.esc(m.name || m.room || 'Media') + '</span><b>' + App.esc(title) + '</b><span>' + App.esc(m.artist || '') + '</span></div>' +
      '<button class="np-btn" data-play aria-label="' + (playing ? 'Pause' : 'Play') + '">' + App.icon(playing ? 'pause' : 'play', 30) + '</button>';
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
    var want = !mediaPlaying(m), before = m.playing;
    m.playing = want;
    V.mediaHold = { entity_id: m.entity_id, playing: want, until: Date.now() + 15000, stamp: (D.live && D.live.updated) || '' };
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
      if (App.refreshAfterAction) App.refreshAfterAction(900);
      App.toast(want ? 'Playing on <b>' + App.esc(m.name) + '</b>' : 'Paused <b>' + App.esc(m.name) + '</b>', { icon: want ? 'play' : 'pause', ms: 2200 });
    }).catch(function () {
      V.mediaHold = null;
      var cur = D.media;
      if (cur && cur.entity_id === m.entity_id) cur.playing = before;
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
  function paintPart(sel, html) { var el = V.el && V.el.querySelector(sel); if (el) el.innerHTML = html; }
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
    paintHouse();
    syncHomeStatus();
    App.emit('data');
  }

  // An active nap timer's `remaining` is recomputed from the clock on every snapshot,
  // but the label counts down from `endsAt`; leave that volatile field out.
  function napSignature() {
    var n = D.napTimer;
    if (!n) return null;
    if (n.state === 'active' && n.endsAt) {
      return { entity_id: n.entity_id, script: n.script, state: n.state, endsAt: n.endsAt, duration: n.duration };
    }
    return n;
  }

  // What paint() shows. A snapshot update (for example weather or a person arriving)
  // that leaves all of this the same must not rebuild the page or refresh the camera.
  function signature() {
    return JSON.stringify([
      D.controlLive ? 1 : 0, D.camerasLive ? 1 : 0, D.mediaLive ? 1 : 0,
      (D.live && D.live.source) || '',
      D.devices, D.rooms, D.cameras || [], D.house, D.safety, D.alarm, D.frontDoor,
      D.media, D.homeRoutines, napSignature(), D.homeStatus
    ]);
  }

  function paint() {
    if (!V.el) return;
    var el = V.el;
    var demo = !D.controlLive;
    el.querySelector('.hc-sum').innerHTML = summary();
    var scenesBox = el.querySelector('.hc-scenes');
    if (scenesBox) {
      scenesBox.hidden = !demo;
      if (demo) scenesBox.innerHTML = scenes();
    }
    var camsBox = el.querySelector('.hc-cams');
    if (camsBox) {
      camsBox.hidden = !demo;
      if (demo) camsBox.innerHTML = cams();
    }
    el.querySelector('.hc-house').hidden = demo;
    el.querySelector('.hc-routines').hidden = demo;
    el.querySelector('.hc-safety').hidden = demo;
    el.querySelector('.hc-alarm').hidden = demo;
    el.querySelector('.hc-frontdoor').hidden = demo;
    paintHouse();
    paintRoutines();
    paintSafety();
    paintAlarm();
    paintFrontDoor();
    var rs = el.querySelector('.hc-rooms'), st = rs.scrollTop;
    rs.innerHTML = rooms();
    rs.scrollTop = st;
    bindTiles(rs);
    el.querySelector('.hc-media').innerHTML = media();
    renderPihole();
    V.sig = signature();
  }

  // ------------------------------------------------------------ tile gestures
  // Lights + blinds: tap toggles, horizontal drag sets level (whole tile is the slider).
  function sliderTile(t, d) {
    if (d.available === false) return;
    if ((d.type === 'light' || d.type === 'fan') && d.dimmable === false) {
      t.addEventListener('click', function () {
        if (!V.pending[d.id]) App.setDevice(d.id, { on: !d.on });
      });
      return;
    }
    var sx, startLvl, dragging = false, w;
    t.addEventListener('pointerdown', function (e) {
      sx = e.clientX; dragging = false; w = t.getBoundingClientRect().width;
      startLvl = d.type === 'blind' ? d.pos : (d.on ? d.level : 0);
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
      t.querySelector('.tile-state').textContent = d.type === 'blind'
        ? (lvl === 0 ? 'Closed' : lvl === 100 ? 'Open' : lvl + '% open')
        : (lvl ? lvl + '%' : 'Off');
      t._lvl = lvl;
    });
    t.addEventListener('pointerup', function () {
      if (sx == null) return;
      sx = null;
      t.classList.remove('is-drag');
      V.scene = null;
      if (dragging) {
        var lvl = t._lvl;
        if (d.type === 'blind') App.setDevice(d.id, { pos: lvl });
        else App.setDevice(d.id, lvl ? { on: true, level: lvl } : { on: false });
      } else if (d.type === 'blind') App.setDevice(d.id, { pos: d.pos > 0 ? 0 : 100 });
      else App.setDevice(d.id, { on: !d.on, level: d.level || 100 });
    });
    t.addEventListener('pointercancel', function () { sx = null; t.classList.remove('is-drag'); paintTile(d.id); });
  }

  function bindTiles(root) { App.$$('[data-dev]', root).forEach(bindTile); }
  function bindTile(t) {
    (function () {
      var d = dev(t.dataset.dev);
      if (!d) return;
      if (d.type === 'light' || d.type === 'fan' || d.type === 'blind') sliderTile(t, d);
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
    if ((t = e.target.closest('[data-script]'))) return runRoutine(t.dataset.script, t.dataset.rname);
    if ((t = e.target.closest('[data-nap]'))) return toggleNap();
    if ((t = e.target.closest('[data-chime]'))) return toggleChime();
    if ((t = e.target.closest('[data-fd-cam]'))) return openFrontDoor();
    if ((t = e.target.closest('[data-house]'))) {
      if (t.dataset.house === 'locks') return listSheet('security');
      if (t.dataset.house === 'outside') return toggleOutside();
      return;
    }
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
  function refreshFrontDoor() {
    var fd = D.frontDoor;
    if (!fd || !fd.camera) return;
    var img = V.el && V.el.querySelector('.fd-cam img');
    if (img) img.src = camSrc(fd.camera, 800);
    var big = document.querySelector('.cam-big[data-big-cam]');
    if (big && big.dataset.bigCam === fd.camera.id) {
      var bimg = big.querySelector('img');
      if (bimg) bimg.src = camSrc(fd.camera, 1200);
    }
  }
  function camTimer() {
    clearInterval(V.camTimer);
    V.camTimer = setInterval(function () {
      V.camAge = V.camAge >= 20 ? 1 : V.camAge + 1;
      var age = V.el && V.el.querySelector('.fd-age');
      if (age) age.textContent = V.camAge ? V.camAge + 's ago' : 'Live';
      if (!D.controlLive) {
        App.$$('.cam-age', V.el).forEach(function (a) { a.textContent = V.camAge + 's ago'; });
      }
      var old = document.querySelector('.cam-old');
      if (old) old.textContent = 'Snapshot · ' + V.camAge + 's ago';
      if (D.camerasLive && V.camAge === 1) refreshFrontDoor();
      var last = V.el && V.el.querySelector('.fd-last');
      if (last && D.frontDoor) last.textContent = timeAgo(D.frontDoor.lastActivity);
      var nap = V.el && V.el.querySelector('.nap-sub');
      if (nap && D.napTimer && !V.scriptBusy[D.napTimer.script]) nap.textContent = napLabel();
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
    if (D.controlLive) liveBits.push('home controls');
    if (D.camerasLive) liveBits.push('front door');
    if (D.mediaLive) liveBits.push('media');
    note.textContent = !liveBits.length
      ? 'Demo controls · not connected to Home Assistant yet'
      : stale
        ? 'Live data is stale · reconnecting'
        : 'Live: ' + liveBits.join(', ');
  }
  App.on('data', updateNote);

  App.register('control', {
    show: function (el) {
      if (!V.el) {
        V.el = el;
        el.innerHTML = '<div class="hc">' +
          '<div class="hc-left"><div class="hc-sum"></div><div class="hc-house"></div><div class="hc-pihole" hidden></div><div class="hc-scenes"></div><div class="hc-routines"></div><div class="hc-safety card"></div><div class="hc-rooms"></div></div>' +
          '<div class="hc-right"><div class="hc-cams"></div><div class="hc-alarm card"></div><div class="hc-frontdoor card"></div><div class="hc-media card"></div></div>' +
          '</div>';
        el.addEventListener('click', onClick);
      }
      updateNote();
      // Rebuild only when the data that paint() shows changed. A rebuild without
      // changes (visible rerender or hidden prebuild) keeps the camera image, its age
      // and the Pi-hole poll timer as they are.
      if (V.sig !== signature()) {
        V.camAge = 0;
        paint();
      }
      // A hidden prebuild calls show() and then hide(). Start timers only when Control
      // is actually on screen, so a prebuild cannot fetch Pi-hole or refresh the camera.
      if (App.current === 'control') {
        if (!V.camTimer) camTimer();
        if (!V.piholeTimer) startPihole();
      }
    },
    resume: function () { camTimer(); startPihole(); },
    hide: function () { clearInterval(V.camTimer); V.camTimer = null; stopPihole(); }
  });
})();
