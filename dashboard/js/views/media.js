// Media: living room players with title/artwork, source picker, volume and TV remote.
(function () {
  'use strict';
  var D = window.DATA;
  var V = {
    el: null, busy: {}, holds: {}, volQueue: {}, volBase: {}, volStart: {},
    volDragging: null, renderAgain: false, stepQueue: {}, stepBusy: {}
  };
  var HOLD_MS = 15000;

  function liveStamp() { return (D.live && D.live.updated) || ''; }

  // One pending entry per action, so a volume change and a mute press cannot
  // overwrite each other before the next live snapshot confirms them.
  function addHold(id, key, fields, matches) {
    var holds = (V.holds[id] || []).filter(function (h) { return h.key !== key; });
    holds.push({ key: key, fields: fields, matches: matches, until: Date.now() + HOLD_MS, stamp: liveStamp() });
    V.holds[id] = holds;
  }
  function dropHold(id, key) {
    var holds = V.holds[id];
    if (!holds) return;
    holds = holds.filter(function (h) { return h.key !== key; });
    if (holds.length) V.holds[id] = holds; else delete V.holds[id];
  }

  function list() {
    var players = Array.isArray(D.mediaPlayers) ? D.mediaPlayers : [];
    var now = Date.now();
    var stamp = liveStamp();
    players.forEach(function (p) {
      var holds = V.holds[p.entity_id];
      if (!holds) return;
      var kept = [];
      holds.forEach(function (h) {
        if (now > h.until) return;
        if (h.stamp !== stamp) {
          h.stamp = stamp;
          if (h.matches(p)) return;
        }
        kept.push(h);
      });
      if (kept.length) V.holds[p.entity_id] = kept; else delete V.holds[p.entity_id];
      kept.forEach(function (h) {
        Object.keys(h.fields).forEach(function (k) { p[k] = h.fields[k]; });
      });
    });
    return players;
  }
  function isLive() { return !!D.mediaPlayersLive; }
  function byId(id) {
    var players = list();
    for (var i = 0; i < players.length; i++) if (players[i].entity_id === id) return players[i];
    return null;
  }
  function can(p, key) { return p.available !== false && p[key] !== false; }
  function canSources(p) {
    return p.available !== false && p.canSelectSource === true && Array.isArray(p.sources) && p.sources.length > 0;
  }

  function status(p) {
    if (p.available === false) return 'Unavailable';
    var s = String(p.state || '').toLowerCase();
    var map = {
      playing: 'Playing', paused: 'Paused', idle: 'Idle', off: 'Off', on: 'On',
      buffering: 'Buffering', standby: 'Standby', unavailable: 'Unavailable', unknown: 'Unknown'
    };
    if (map[s]) return map[s];
    return p.playing ? 'Playing' : (s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Idle');
  }

  function nowText(p) {
    if (p.available === false) return { title: 'Unavailable', sub: 'Player is offline' };
    if (p.state === 'off' || p.state === 'standby') return { title: 'Nothing playing', sub: '' };
    var title = p.title || '';
    var app = p.appName || '';
    var source = p.source || '';
    if (!title) title = app || source || (p.playing ? 'Playing' : 'Nothing playing');
    var sub = p.artist || '';
    if (!sub && app && app.toLowerCase() !== title.toLowerCase()) sub = app;
    if (!sub && source && source.toLowerCase() !== title.toLowerCase()) sub = source;
    if (sub && sub.toLowerCase() === title.toLowerCase()) sub = '';
    return { title: title, sub: sub };
  }

  function fallbackArt(p, now) {
    var label = p.appName || p.source || '';
    var title = now && now.title ? now.title : '';
    if (!label && title && title !== 'Nothing playing' && title !== 'Unavailable' && title !== 'Playing') label = title;
    var letter = String(label || '').trim().charAt(0).toUpperCase();
    if (!letter) {
      return '<div class="mp-art mp-art--empty" aria-hidden="true">' + App.icon('tv', 38) + '</div>';
    }
    return '<div class="mp-art mp-art--empty mp-art--letter" aria-hidden="true"><b>' + App.esc(letter) + '</b></div>';
  }

  function art(p, now) {
    if (p.artwork) {
      return '<img class="mp-art" src="' + App.esc(App.keyed(p.artwork)) + '" alt="">';
    }
    if (p.seed) {
      return '<img class="mp-art" src="' + App.img(p.seed, 360, 360) + '" alt="">';
    }
    return fallbackArt(p, now);
  }

  function control(act, icon, label, opts) {
    opts = opts || {};
    return '<button type="button" class="mp-ctl' + (opts.cls ? ' ' + opts.cls : '') + '" data-act="' + act + '" aria-label="' + App.esc(label) + '"' +
      (opts.disabled ? ' disabled' : '') + '>' + App.icon(icon, opts.size || 24) +
      (opts.text ? '<span>' + App.esc(opts.text) + '</span>' : '') + '</button>';
  }

  function controls(p) {
    var isOff = p.state === 'off' || p.state === 'standby';
    return '<div class="mp-controls">' +
      control('play', p.playing ? 'pause' : 'play', p.playing ? 'Pause' : 'Play',
        { cls: 'mp-ctl--main', disabled: !can(p, 'canPlayPause'), text: p.playing ? 'Pause' : 'Play' }) +
      control('mute', p.muted ? 'volumeOff' : 'volume', p.muted ? 'Unmute' : 'Mute',
        { cls: 'mp-ctl--sq', disabled: !can(p, 'canMute') }) +
      control('power', 'power', isOff ? 'Turn on' : 'Turn off',
        { cls: 'mp-ctl--sq', disabled: isOff ? !can(p, 'canTurnOn') : !can(p, 'canTurnOff') }) +
    '</div>';
  }

  function volume(p) {
    if (p.canSetVolume === true) {
      var ready = p.available !== false && p.volume != null;
      var lvl = p.volume == null ? 0 : Math.max(0, Math.min(100, Math.round(Number(p.volume))));
      return '<div class="mp-volume' + (ready ? '' : ' is-disabled') + '" style="--pct:' + lvl + '%">' +
        '<span class="mp-volume-ic">' + App.icon(p.muted ? 'volumeOff' : 'volume', 22) + '</span>' +
        '<input class="mp-vol-range" type="range" min="0" max="100" step="1" value="' + lvl + '" data-vol="' + App.esc(p.entity_id) + '" aria-label="Volume for ' + App.esc(p.name || 'media player') + '"' + (ready ? '' : ' disabled') + '>' +
        '<span class="mp-vol-val" data-vol-val>' + (p.volume == null ? '—' : lvl + '%') + '</span></div>';
    }
    if (p.canStepVolume === true) {
      var dis = p.available === false || !can(p, 'canStepVolume');
      var value = p.volume == null ? '' : ' <b class="num">' + App.esc(Math.round(Number(p.volume))) + '%</b>';
      return '<div class="mp-volume mp-volume--steps">' +
        '<span class="mp-volume-ic">' + App.icon(p.muted ? 'volumeOff' : 'volume', 22) + '</span>' +
        '<span class="mp-volume-step-label">Volume' + value + '</span>' +
        '<div class="mp-step-btns">' +
          control('vol-down', 'minus', 'Volume down', { cls: 'mp-step-btn', disabled: dis, size: 22 }) +
          control('vol-up', 'plus', 'Volume up', { cls: 'mp-step-btn', disabled: dis, size: 22 }) +
        '</div></div>';
    }
    return '';
  }

  function sourceButton(p) {
    if (p.canSelectSource !== true || !Array.isArray(p.sources) || !p.sources.length) return '';
    var dis = p.available === false;
    var current = p.source || 'Choose source';
    return '<button type="button" class="mp-source" data-source-pick' + (dis ? ' disabled' : '') + ' aria-label="' + App.esc((p.name || 'TV') + ' source: ' + current + '. Change source."') + '">' +
      '<span class="mp-source-ic">' + App.icon('tv', 22) + '</span>' +
      '<span class="mp-source-tx"><span class="label">TV source</span><b>' + App.esc(current) + '</b></span>' +
      App.icon('down', 20) + '</button>';
  }

  function remote(p) {
    if (!p.remote) return '';
    var dis = p.available === false || p.remoteAvailable === false;
    function rb(cmd, icon, label, wide) {
      return '<button type="button" class="mp-rem-btn' + (wide ? ' mp-rem-btn--wide' : '') +
        (cmd === 'select' ? ' mp-rem-btn--ok' : '') + '" data-cmd="' + cmd + '" aria-label="' + App.esc(label) + '"' +
        (dis ? ' disabled' : '') + '>' +
        (icon ? App.icon(icon, 24) : '') +
        (wide ? '<span>' + App.esc(label) + '</span>' : (icon ? '' : '<b>' + App.esc(label) + '</b>')) + '</button>';
    }
    return '<div class="mp-remote">' +
      '<div class="mp-remote-head"><span class="label">Remote</span><span class="mp-remote-name">' + App.esc(p.remote) + '</span></div>' +
      '<div class="mp-remote-pad">' +
        '<div class="mp-remote-dpad">' +
          '<span></span>' + rb('up', 'up', 'Up') + '<span></span>' +
          rb('left', 'left', 'Left') + rb('select', '', 'OK') + rb('right', 'right', 'Right') +
          '<span></span>' + rb('down', 'down', 'Down') + '<span></span>' +
        '</div>' +
        '<div class="mp-remote-side">' + rb('home', 'home', 'Home', true) + rb('back', 'back', 'Back', true) + '</div>' +
      '</div></div>';
  }

  function card(p) {
    var tv = !!p.remote;
    var now = nowText(p);
    return '<article class="mp-card' + (tv ? ' mp-card--tv' : ' mp-card--shield') + (p.available === false ? ' is-offline' : '') + '" data-mp="' + App.esc(p.entity_id) + '">' +
      '<header class="mp-head"><div class="mp-id"><span class="mp-ic">' + App.icon('tv', 24) + '</span>' +
        '<div><span class="label">' + App.esc(p.name || 'Media player') + '</span><b>' + App.esc(status(p)) + '</b></div></div></header>' +
      '<div class="mp-now">' + art(p, now) + '<div class="mp-now-tx"><span class="label">Now playing</span><b>' + App.esc(now.title) + '</b>' +
        (now.sub ? '<span>' + App.esc(now.sub) + '</span>' : '') + '</div></div>' +
      sourceButton(p) + controls(p) + volume(p) + remote(p) + '</article>';
  }

  function render() {
    if (!V.el) return;
    // A live snapshot must not replace the range input while a finger is dragging it.
    if (V.volDragging) { V.renderAgain = true; return; }
    var players = list(), live = isLive();
    var body = players.length
      ? '<div class="media-grid' + (players.length === 1 ? ' media-grid--one' : '') + '">' + players.map(card).join('') + '</div>'
      : '<div class="mp-empty">' + App.icon('tv', 54) + '<b>No media players</b><span>' +
        (live ? 'Add media_players in family.json to show players here.' : 'No demo media players are available.') + '</span></div>';
    V.el.innerHTML = '<div class="media">' +
      '<div class="media-head"><div><div class="label">Entertainment</div><h1 class="serif">Media</h1></div>' +
      '<div class="media-meta"><span class="media-dot' + (live ? '' : ' is-demo') + '"></span>' + (live ? 'Live controls' : 'Demo controls') + '</div></div>' +
      body + '</div>';
    App.$$('img.mp-art', V.el).forEach(function (img) {
      img.addEventListener('error', function () { replaceBrokenArt(img); });
    });
  }

  function sendControl(body) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timeout = controller ? setTimeout(function () { controller.abort(); }, 12000) : null;
    return fetch('/api/control', {
      method: 'POST',
      headers: App.apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || ('Home Assistant answered ' + res.status));
        if (App.refreshAfterAction) App.refreshAfterAction(900);
        return data;
      });
    }).finally(function () { if (timeout) clearTimeout(timeout); });
  }

  function errorToast(p, error) {
    var msg = error && error.message ? error.message : 'Home Assistant did not answer';
    App.toast('Couldn’t reach <b>' + App.esc(p.name || 'Media player') + '</b> · ' + App.esc(msg), { tone: 'error', icon: 'tv' });
  }

  function volumeMatches(want) {
    return function (x) {
      if (x.volume == null) return false;
      return Math.abs(Number(x.volume) - want) <= 2;
    };
  }

  function flushVolume(id) {
    var target = V.volQueue[id];
    if (target == null) return;
    delete V.volQueue[id];
    var key = 'vol:' + id;
    V.busy[key] = true;
    var cardRef = byId(id);
    sendControl({ entity_id: id, action: 'volume_set', volume: target }).then(function () {
      delete V.busy[key];
      if (V.volQueue[id] != null) { flushVolume(id); return; }
      delete V.volBase[id];
    }).catch(function (error) {
      delete V.busy[key];
      delete V.volQueue[id];
      dropHold(id, 'volume');
      var base = V.volBase[id];
      delete V.volBase[id];
      delete V.volStart[id];
      var cur = byId(id);
      if (cur && base != null) cur.volume = base;
      errorToast(cur || cardRef || { name: 'Media player' }, error);
      if (App.current === 'media') render();
    });
  }

  function queueVolume(id, target) {
    var p = byId(id);
    if (!p) return;
    var key = 'vol:' + id;
    if (!isLive()) {
      delete V.volStart[id];
      p.volume = target;
      render();
      return;
    }
    if (p.canSetVolume !== true || p.available === false) return;
    if (V.volQueue[id] == null && !V.busy[key]) {
      V.volBase[id] = Object.prototype.hasOwnProperty.call(V.volStart, id) ? V.volStart[id] : p.volume;
    }
    delete V.volStart[id];
    p.volume = target;
    V.volQueue[id] = target;
    addHold(id, 'volume', { volume: target }, volumeMatches(target));
    if (!V.busy[key]) flushVolume(id);
  }

  function queueStep(id, action) {
    var q = V.stepQueue[id] || (V.stepQueue[id] = []);
    q.push(action);
    drainStep(id);
  }

  function drainStep(id) {
    if (V.stepBusy[id]) return;
    var q = V.stepQueue[id];
    if (!q || !q.length) { delete V.stepQueue[id]; return; }
    var action = q.shift();
    V.stepBusy[id] = true;
    var p = byId(id);
    sendControl({ entity_id: id, action: action === 'vol-up' ? 'volume_up' : 'volume_down' }).catch(function (error) {
      errorToast(p || { name: 'Media player' }, error);
    }).finally(function () {
      delete V.stepBusy[id];
      if (V.stepQueue[id] && V.stepQueue[id].length) drainStep(id);
      else delete V.stepQueue[id];
    });
  }

  function runAction(p, action) {
    if (!p) return;
    if (p.available === false) {
      App.toast('<b>' + App.esc(p.name) + '</b> is offline', { tone: 'error', icon: 'tv' });
      return;
    }
    if (action === 'vol-up' || action === 'vol-down') {
      if (p.canStepVolume !== true) {
        App.toast('<b>' + App.esc(p.name) + '</b> volume steps are not available', { tone: 'error', icon: 'volume' });
        return;
      }
      if (!isLive()) {
        var level = p.volume == null ? 0 : Number(p.volume);
        p.volume = Math.max(0, Math.min(100, level + (action === 'vol-up' ? 5 : -5)));
        render();
        return;
      }
      queueStep(p.entity_id, action);
      return;
    }
    var key = p.entity_id + ':' + action;
    if (V.busy[key]) return;
    var before = { playing: p.playing, state: p.state, muted: p.muted };
    var body = { entity_id: p.entity_id };
    var fields = null, matches = null;
    if (action === 'play') {
      if (p.canPlayPause === false) {
        App.toast('<b>' + App.esc(p.name) + '</b> cannot play or pause from here', { tone: 'error', icon: 'play' });
        return;
      }
      var wantPlay = !p.playing;
      p.playing = wantPlay;
      p.state = wantPlay ? 'playing' : 'paused';
      body.playing = wantPlay;
      fields = { playing: wantPlay, state: p.state };
      matches = (function (want) {
        return function (x) { return !!x.playing === want; };
      })(wantPlay);
    } else if (action === 'mute') {
      if (p.canMute === false) {
        App.toast('<b>' + App.esc(p.name) + '</b> mute is not available', { tone: 'error', icon: 'volume' });
        return;
      }
      p.muted = !p.muted;
      body.action = p.muted ? 'mute' : 'unmute';
      fields = { muted: p.muted };
      matches = (function (want) {
        return function (x) { return !!x.muted === want; };
      })(p.muted);
    } else if (action === 'power') {
      var isOff = p.state === 'off' || p.state === 'standby';
      if (isOff ? p.canTurnOn === false : p.canTurnOff === false) {
        App.toast('<b>' + App.esc(p.name) + '</b> power is not available', { tone: 'error', icon: 'power' });
        return;
      }
      var turningOn = isOff;
      p.state = turningOn ? 'on' : 'off';
      p.playing = false;
      body.action = turningOn ? 'turn_on' : 'turn_off';
      fields = { state: p.state, playing: false };
      matches = (function (on) {
        return function (x) {
          var s = String(x.state || '').toLowerCase();
          if (on) return s !== 'off' && s !== 'standby' && x.available !== false;
          return s === 'off' || s === 'standby';
        };
      })(turningOn);
    } else {
      return;
    }
    render();
    if (!isLive()) return;
    V.busy[key] = true;
    addHold(p.entity_id, action, fields, matches);
    sendControl(body).then(function () {
      // Keep the optimistic state until the next live snapshot matches, or the hold expires.
    }).catch(function (error) {
      dropHold(p.entity_id, action);
      var cur = byId(p.entity_id);
      if (cur) Object.keys(fields).forEach(function (k) { cur[k] = before[k]; });
      errorToast(p, error);
    }).finally(function () {
      delete V.busy[key];
      if (App.current === 'media') render();
    });
  }

  function runSource(p, source) {
    if (!p || !source || !canSources(p)) return;
    if (p.sources.indexOf(source) < 0) {
      App.toast('That source is not available', { tone: 'error', icon: 'tv' });
      return;
    }
    if (source === p.source) return;
    var wasOff = p.state === 'off' || p.state === 'standby';
    if (!isLive()) {
      p.source = source;
      p.appName = source;
      p.title = '';
      p.artist = '';
      p.playing = false;
      p.state = wasOff ? 'on' : p.state;
      p.seed = '';
      render();
      App.toast('Source set to <b>' + App.esc(source) + '</b>', { icon: 'tv', ms: 1800 });
      return;
    }
    var key = 'source:' + p.entity_id;
    if (V.busy[key]) return;
    var before = { source: p.source, appName: p.appName, title: p.title, artist: p.artist, playing: p.playing, state: p.state };
    var nextState = wasOff ? 'on' : p.state;
    p.source = source;
    p.appName = source;
    p.title = '';
    p.artist = '';
    p.playing = false;
    p.state = nextState;
    V.busy[key] = true;
    addHold(p.entity_id, 'source',
      { source: source, appName: source, title: '', artist: '', playing: false, state: nextState },
      (function (want) { return function (x) { return x.source === want; }; })(source));
    render();
    sendControl({ entity_id: p.entity_id, action: 'select_source', source: source }).then(function () {
      // Keep the optimistic source until the live snapshot matches it, or the hold expires.
    }).catch(function (error) {
      dropHold(p.entity_id, 'source');
      var cur = byId(p.entity_id);
      if (cur) Object.keys(before).forEach(function (k) { cur[k] = before[k]; });
      errorToast(p, error);
    }).finally(function () {
      delete V.busy[key];
      if (App.current === 'media') render();
    });
  }

  function openSourceSheet(p) {
    if (!canSources(p)) return;
    var name = p.name || 'TV';
    var listHtml = p.sources.map(function (source) {
      var on = source === p.source;
      return '<button type="button" class="mp-src-opt' + (on ? ' is-on' : '') + '" data-pick-source="' + App.esc(source) + '"' + (on ? ' aria-current="true"' : '') + '>' +
        '<span>' + App.esc(source) + '</span>' + (on ? App.icon('check', 22) : '') + '</button>';
    }).join('');
    App.sheet(
      '<div class="sheet-pad"><div class="label">' + App.esc(name) + '</div>' +
      '<h2 class="serif sheet-h">Choose a source</h2>' +
      '<div class="mp-src-grid">' + listHtml + '</div></div>',
      {
        cls: 'sheet--wide',
        onMount: function (sheet, close) {
          sheet.addEventListener('click', function (e) {
            var btn = e.target.closest('[data-pick-source]');
            if (!btn) return;
            e.preventDefault();
            var source = btn.getAttribute('data-pick-source');
            close();
            var cur = byId(p.entity_id);
            if (cur) runSource(cur, source);
          });
        }
      }
    );
  }

  function runRemote(p, cmd) {
    if (!p || !p.remote) return;
    if (p.available === false || p.remoteAvailable === false) {
      App.toast('<b>' + App.esc(p.name) + '</b> remote is unavailable', { tone: 'error', icon: 'remote' });
      return;
    }
    if (!isLive()) {
      App.toast('Demo mode · no TV is connected', { icon: 'remote', ms: 2200 });
      return;
    }
    var key = 'remote:' + p.remote + ':' + cmd;
    if (V.busy[key]) return;
    V.busy[key] = true;
    sendControl({ entity_id: p.remote, command: cmd }).catch(function (error) {
      App.toast('TV remote · ' + App.esc(error.message || 'Home Assistant did not answer'), { tone: 'error', icon: 'remote' });
    }).finally(function () { delete V.busy[key]; });
  }

  function onInput(e) {
    var input = e.target && e.target.closest ? e.target.closest('input[data-vol]') : null;
    if (!input || !V.el || !V.el.contains(input)) return;
    var id = input.getAttribute('data-vol');
    var p = byId(id);
    if (!p) return;
    var val = Math.max(0, Math.min(100, Math.round(Number(input.value) || 0)));
    V.volDragging = id;
    if (!Object.prototype.hasOwnProperty.call(V.volStart, id)) V.volStart[id] = p.volume;
    p.volume = val;
    if (input.parentNode) input.parentNode.style.setProperty('--pct', val + '%');
    var out = input.parentNode && input.parentNode.querySelector('[data-vol-val]');
    if (out) out.textContent = val + '%';
  }

  function endVolumeDrag(input) {
    var id = input.getAttribute('data-vol');
    if (V.volDragging !== id) return;
    V.volDragging = null;
    V.renderAgain = false;
    if (App.current === 'media') render();
  }

  function onVolCancel(e) {
    var input = e.target && e.target.closest ? e.target.closest('input[data-vol]') : null;
    if (!input || !V.el || !V.el.contains(input)) return;
    var id = input.getAttribute('data-vol');
    if (V.volDragging !== id) return;
    var p = byId(id);
    var base = Object.prototype.hasOwnProperty.call(V.volStart, id) ? V.volStart[id] : (p ? p.volume : null);
    delete V.volStart[id];
    delete V.volQueue[id];
    delete V.volBase[id];
    dropHold(id, 'volume');
    if (p && base != null) p.volume = base;
    endVolumeDrag(input);
  }

  function onChange(e) {
    var input = e.target && e.target.closest ? e.target.closest('input[data-vol]') : null;
    if (!input || !V.el || !V.el.contains(input)) return;
    var id = input.getAttribute('data-vol');
    var p = byId(id);
    if (!p || p.canSetVolume !== true || p.available === false) return;
    var val = Math.max(0, Math.min(100, Math.round(Number(input.value) || 0)));
    if (V.volDragging === id) V.volDragging = null;
    queueVolume(id, val);
    if (V.renderAgain && !V.volDragging) {
      V.renderAgain = false;
      render();
    }
  }

  function replaceBrokenArt(img) {
    if (!img || !img.parentNode) return;
    var card = img.closest && img.closest('[data-mp]');
    if (!card || !V.el || !V.el.contains(card)) return;
    var p = byId(card.getAttribute('data-mp'));
    if (!p) return;
    var tmp = document.createElement('div');
    tmp.innerHTML = fallbackArt(p, nowText(p));
    if (tmp.firstChild) img.parentNode.replaceChild(tmp.firstChild, img);
  }

  function onArtError(e) {
    var img = e.target;
    if (!img || !img.classList || !img.classList.contains('mp-art')) return;
    replaceBrokenArt(img);
  }

  function onClick(e) {
    var card = e.target.closest('[data-mp]');
    if (!card || !V.el || !V.el.contains(card)) return;
    var p = byId(card.getAttribute('data-mp'));
    if (!p) return;
    if (e.target.closest('[data-source-pick]')) {
      e.preventDefault();
      openSourceSheet(p);
      return;
    }
    var cmdBtn = e.target.closest('[data-cmd]');
    if (cmdBtn) {
      e.preventDefault();
      runRemote(p, cmdBtn.getAttribute('data-cmd'));
      return;
    }
    var actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      e.preventDefault();
      runAction(p, actBtn.getAttribute('data-act'));
    }
  }

  function show(el) {
    if (!V.el) {
      V.el = el;
      el.addEventListener('click', onClick);
      el.addEventListener('input', onInput);
      el.addEventListener('change', onChange);
      el.addEventListener('pointercancel', onVolCancel);
      el.addEventListener('touchcancel', onVolCancel, { passive: true });
      el.addEventListener('blur', onVolCancel, true);
      el.addEventListener('error', onArtError, true);
    }
    render();
  }

  function hide() {
    if (V.volDragging) {
      delete V.volStart[V.volDragging];
      delete V.volQueue[V.volDragging];
      delete V.volBase[V.volDragging];
      dropHold(V.volDragging, 'volume');
      V.volDragging = null;
    }
    V.renderAgain = false;
  }

  App.register('media', { show: show, resume: render, hide: hide });
})();
