// Notes: a view-only board of nine sticky notes. Tap a note to draw on it full screen.
(function () {
  'use strict';

  var V = {
    el: null, built: false, mode: 'grid', renderedMode: '',
    active: 0, data: [], thumbs: [], editor: null,
    tool: 'pen', color: '#26231C', size: 3.2,
    drawing: null, editorDirty: false, saveTimer: null, queue: null, job: null,
    version: [], saveWarned: false, ro: null
  };
  var NOTE_KEY = 'homehq.note.';
  var LEGACY_KEY = 'homehq.notes.v1';
  var NOTES = [
    { name: 'Yellow', bg: '#F7E27B', tape: '-2deg' },
    { name: 'Pink', bg: '#F5B7C6', tape: '1.4deg' },
    { name: 'Blue', bg: '#A9D5E8', tape: '-1deg' },
    { name: 'Green', bg: '#B8DEA9', tape: '2deg' },
    { name: 'Orange', bg: '#F7C18B', tape: '-1.6deg' },
    { name: 'Purple', bg: '#CCBDE8', tape: '1deg' },
    { name: 'Mint', bg: '#A8E0C9', tape: '-1.8deg' },
    { name: 'Coral', bg: '#F3AAA1', tape: '1.8deg' },
    { name: 'Lemon', bg: '#EBE7A1', tape: '-1.2deg' }
  ];
  var INKS = [
    { name: 'Black', value: '#26231C' },
    { name: 'Red', value: '#B3261E' },
    { name: 'Blue', value: '#1D5FA8' },
    { name: 'Green', value: '#2E6B45' },
    { name: 'Orange', value: '#B45309' }
  ];
  var SIZES = { thin: 3.2, thick: 7.5 };
  var ERASER = 28;
  var SLOP = 3; // A tap on the editor does nothing; a stroke starts after this many CSS pixels.
  var SNAP_WIDTH = 1024; // Keep saved drawings sharp, but keep localStorage small.

  // ------------------------------------------------------------ markup
  function thumbHtml(n, i) {
    return '<button type="button" class="n-note" data-open="' + i + '" aria-label="Open note ' + (i + 1) + ', ' + n.name + '" ' +
      'style="--note:' + n.bg + ';--tape-tilt:' + n.tape + '">' +
      '<span class="n-tape" aria-hidden="true">' + (i + 1) + '</span>' +
      '<canvas class="n-canvas n-thumb" aria-hidden="true"></canvas>' +
      '<span class="n-curl" aria-hidden="true"></span></button>';
  }

  function sizeButton(name, label, pressed) {
    return '<button type="button" class="n-size' + (pressed ? ' is-on' : '') + '" data-size="' + name + '" ' +
      'aria-label="' + label + '" aria-pressed="' + (pressed ? 'true' : 'false') + '"><i aria-hidden="true"></i></button>';
  }

  function barHtml() {
    var inks = INKS.map(function (x) {
      var on = x.value === V.color;
      return '<button type="button" class="n-ink' + (on ? ' is-on' : '') + '" data-color="' + x.value + '" ' +
        'style="--sw:' + x.value + '" aria-label="' + x.name + ' ink" aria-pressed="' + (on ? 'true' : 'false') + '"></button>';
    }).join('');
    return '<div class="n-bar" role="toolbar" aria-label="Note tools">' +
      '<button type="button" class="n-back" data-back>' + App.icon('left', 20) + 'All notes</button>' +
      '<span class="n-rule" aria-hidden="true"></span>' +
      '<div class="n-tools" role="group" aria-label="Drawing tool">' +
        '<button type="button" class="n-tool' + (V.tool === 'pen' ? ' is-on' : '') + '" data-tool="pen" aria-pressed="' + (V.tool === 'pen' ? 'true' : 'false') + '">' + App.icon('pen', 20) + 'Pen</button>' +
        '<button type="button" class="n-tool' + (V.tool === 'eraser' ? ' is-on' : '') + '" data-tool="eraser" aria-pressed="' + (V.tool === 'eraser' ? 'true' : 'false') + '">' + App.icon('eraser', 20) + 'Eraser</button>' +
      '</div>' +
      '<span class="n-rule" aria-hidden="true"></span>' +
      '<div class="n-inks" role="group" aria-label="Ink colour">' + inks + '</div>' +
      '<span class="n-rule" aria-hidden="true"></span>' +
      '<div class="n-sizes" role="group" aria-label="Pen thickness">' +
        sizeButton('thin', 'Thin pen', V.size === SIZES.thin) +
        sizeButton('thick', 'Thick pen', V.size === SIZES.thick) +
      '</div>' +
      '<div class="n-active"><span class="label">Note</span><b class="num" data-active-no>' + (V.active + 1) + '</b><span class="label">of 9</span></div>' +
      '<button type="button" class="n-clear" data-clear-note>' + App.icon('trash', 18) + 'Clear note</button>' +
      '<button type="button" class="n-clear n-clear--all" data-clear-all>' + App.icon('trash', 18) + 'Clear all</button>' +
      '</div>';
  }

  function gridHtml() {
    return '<div class="notes">' +
      '<header class="n-top"><div class="n-title"><div class="label">Hand-drawn notes · saved on this frame</div><h1 class="serif">Notes</h1></div>' +
        '<span class="n-hint">Tap a note to open it</span></header>' +
      '<div class="n-board" role="group" aria-label="Nine sticky notes">' + NOTES.map(thumbHtml).join('') + '</div>' +
      '</div>';
  }

  function editorHtml(n) {
    return '<div class="notes">' + barHtml() +
      '<div class="n-editor" style="--note:' + n.bg + ';--tape-tilt:' + n.tape + '">' +
        '<span class="n-tape" aria-hidden="true">' + (V.active + 1) + '</span>' +
        '<canvas class="n-canvas n-canvas--editor" aria-label="Drawing surface for note ' + (V.active + 1) + '"></canvas>' +
        '<span class="n-curl" aria-hidden="true"></span>' +
      '</div></div>';
  }

  // ------------------------------------------------------------ data
  function blankData() {
    var list = [];
    for (var i = 0; i < NOTES.length; i++) list.push(null);
    return list;
  }

  function loadSaved() {
    var list = blankData();
    var legacy = null;
    try { legacy = JSON.parse(localStorage.getItem(LEGACY_KEY) || 'null'); } catch (err) {}
    var legacyFailed = false;
    for (var i = 0; i < NOTES.length; i++) {
      var src = null;
      try { src = localStorage.getItem(NOTE_KEY + i); } catch (err) {}
      if (!src && legacy && legacy[i]) {
        src = legacy[i];
        try { localStorage.setItem(NOTE_KEY + i, src); } catch (err) { legacyFailed = true; }
      }
      list[i] = src || null;
    }
    // Per-note keys are authoritative. Drop the old array once every note has its copy.
    if (legacy && !legacyFailed) {
      try { localStorage.removeItem(LEGACY_KEY); } catch (err) {}
    }
    return list;
  }

  function warnSave() {
    if (V.saveWarned) return;
    V.saveWarned = true;
    App.toast('Notes could not be saved on this display.', { tone: 'error', icon: 'bolt' });
  }

  function writeNote(i) {
    try {
      if (V.data[i]) localStorage.setItem(NOTE_KEY + i, V.data[i]);
      else localStorage.removeItem(NOTE_KEY + i);
      return true;
    } catch (err) { warnSave(); return false; }
  }

  function writeAllNotes() {
    var ok = true;
    for (var i = 0; i < NOTES.length; i++) if (!writeNote(i)) ok = false;
    return ok;
  }

  function removeAllNotes() {
    try {
      for (var i = 0; i < NOTES.length; i++) localStorage.removeItem(NOTE_KEY + i);
    } catch (err) { warnSave(); }
    try { localStorage.removeItem(LEGACY_KEY); } catch (err) {}
  }

  // The copy at save width is the only part that runs on the main thread. toBlob and
  // FileReader encode the PNG off it, so drawing does not stop while a note is saved.
  function saveCopy(c) {
    if (!c || !c.width || !c.height) return null;
    if (c.width <= SNAP_WIDTH) return c;
    var w = SNAP_WIDTH, h = Math.max(1, Math.round(c.height * SNAP_WIDTH / c.width));
    var t = document.createElement('canvas');
    t.width = w; t.height = h;
    t.getContext('2d').drawImage(c, 0, 0, w, h);
    return t;
  }

  function snapshot(c) {
    return new Promise(function (resolve) {
      var src = saveCopy(c);
      if (!src || typeof src.toBlob !== 'function') { resolve(null); return; }
      src.toBlob(function (blob) {
        if (!blob) { resolve(null); return; }
        var reader = new FileReader();
        reader.onload = function () { resolve(String(reader.result || '')); };
        reader.onerror = function () { resolve(null); };
        reader.readAsDataURL(blob);
      }, 'image/png');
    });
  }

  // A page that is going away cannot wait for the async encode.
  function snapshotNow(c) {
    try {
      var src = saveCopy(c);
      return src ? src.toDataURL('image/png') : null;
    } catch (err) { return null; }
  }

  // A copy is fresh until its note is cleared. Then it must never be written or painted.
  function fresh(copy) {
    return !!copy && copy.version === (V.version[copy.i] || 0);
  }

  function copyFor(i) {
    if (fresh(V.queue) && V.queue.i === i) return V.queue;
    if (fresh(V.job) && V.job.i === i) return V.job;
    return null;
  }

  // Save flow: a stroke marks the canvas dirty and starts a timer. pump() copies the
  // canvas at save width, encodes that copy, then takes the next one. Back copies at once,
  // so the board can come back before the save ends.
  function queueEditor() {
    if (!V.editor || !V.editorDirty) return;
    V.queue = { i: V.active, copy: saveCopy(V.editor), version: V.version[V.active] || 0 };
    V.editorDirty = false;
  }

  function saveSoon() {
    clearTimeout(V.saveTimer);
    V.saveTimer = setTimeout(pump, 600);
  }

  function pump() {
    clearTimeout(V.saveTimer);
    V.saveTimer = null;
    if (V.drawing) { saveSoon(); return; }
    if (!V.queue) queueEditor();
    if (!V.queue || V.job) return;
    var job = V.queue;
    V.queue = null;
    V.job = job;
    job.version = V.version[job.i] || 0;
    var version = job.version;
    snapshot(job.copy).then(function (src) {
      if (V.job === job) V.job = null;
      if (version !== (V.version[job.i] || 0)) { pump(); return; }
      if (!src) {
        if (!V.queue) V.queue = job; // Try again on the next save.
        warnSave();
        return;
      }
      V.data[job.i] = src;
      if (!writeNote(job.i)) warnSave();
      if (V.mode === 'grid' && V.thumbs[job.i]) paintThumb(V.thumbs[job.i], job.i);
      pump();
    }).catch(function () {
      if (V.job === job) V.job = null;
      if (!V.queue) V.queue = job;
      warnSave();
    });
  }

  function cancelSave() {
    clearTimeout(V.saveTimer);
    V.saveTimer = null;
  }

  // The page is leaving: the async encode cannot finish, so write the newest copy now.
  function flushSync() {
    clearTimeout(V.saveTimer);
    V.saveTimer = null;
    var src = null, i = V.active;
    var copy = fresh(V.queue) ? V.queue : (fresh(V.job) ? V.job : null);
    if (V.mode === 'edit' && V.editor && (V.editorDirty || V.drawing)) {
      src = snapshotNow(V.editor);
    } else if (copy) {
      i = copy.i;
      src = snapshotNow(copy.copy);
    }
    V.queue = null;
    V.editorDirty = false;
    if (!src) return;
    V.version[i] = (V.version[i] || 0) + 1; // Drop the save that is still running.
    V.data[i] = src;
    writeNote(i);
    if (V.mode === 'grid' && V.thumbs[i]) paintThumb(V.thumbs[i], i);
  }

  function flushEditor() {
    if (V.mode !== 'edit' || !V.editor) return;
    queueEditor();
    pump();
  }

  // ------------------------------------------------------------ rendering
  function render() {
    V.el.innerHTML = V.mode === 'edit' ? editorHtml(NOTES[V.active]) : gridHtml();
    V.renderedMode = V.mode;
    V.built = true;
    if (V.mode === 'edit') {
      V.thumbs = [];
      V.editor = V.el.querySelector('.n-canvas--editor');
      observe(V.el.querySelector('.n-editor'));
      paintTools();
    } else {
      V.editor = null;
      V.thumbs = App.$$('.n-thumb', V.el);
      observe(V.el.querySelector('.n-board'));
    }
  }

  function observe(node) {
    if (!V.ro && typeof ResizeObserver === 'function') {
      V.ro = new ResizeObserver(function () { if (V.built) layout(); });
    }
    if (V.ro) {
      V.ro.disconnect();
      if (node) V.ro.observe(node);
    }
  }

  function paintTools() {
    if (!V.el) return;
    var wrap = V.el.querySelector('.notes');
    if (wrap) wrap.classList.toggle('is-eraser', V.tool === 'eraser');
    App.$$('[data-tool]', V.el).forEach(function (b) {
      var on = b.dataset.tool === V.tool;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    App.$$('[data-color]', V.el).forEach(function (b) {
      var on = b.dataset.color === V.color;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    App.$$('[data-size]', V.el).forEach(function (b) {
      var on = (b.dataset.size === 'thin' ? SIZES.thin : SIZES.thick) === V.size;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function setTool(tool) {
    V.tool = tool === 'eraser' ? 'eraser' : 'pen';
    paintTools();
  }

  function onClick(e) {
    var b;
    if ((b = e.target.closest('[data-open]'))) { openEditor(+b.dataset.open); return; }
    if ((b = e.target.closest('[data-back]'))) { backToGrid(); return; }
    if ((b = e.target.closest('[data-tool]'))) { setTool(b.dataset.tool); return; }
    if ((b = e.target.closest('[data-color]'))) { V.color = b.dataset.color; V.tool = 'pen'; paintTools(); return; }
    if ((b = e.target.closest('[data-size]'))) {
      V.size = b.dataset.size === 'thick' ? SIZES.thick : SIZES.thin;
      V.tool = 'pen';
      paintTools();
      return;
    }
    if ((b = e.target.closest('[data-clear-note]'))) { clearNote(); return; }
    if ((b = e.target.closest('[data-clear-all]'))) { askClearAll(); }
  }

  function openEditor(i) {
    if (i < 0 || i >= NOTES.length) return;
    V.active = i;
    V.mode = 'edit';
    render();
    layout();
  }

  function backToGrid() {
    flushEditor();
    V.mode = 'grid';
    render();
    layout();
  }

  // ------------------------------------------------------------ canvas
  function setCtx(c, dpr) {
    var ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }

  function layout() {
    if (!V.el) return;
    if (V.mode === 'edit') layoutEditor();
    else layoutThumbs();
  }

  function layoutThumbs() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    V.thumbs.forEach(function (c, i) {
      var w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
      if (!w || !h) return;
      if (c.width !== w || c.height !== h) {
        c.width = w; c.height = h;
        c.__src = null;
      }
      setCtx(c, dpr);
      paintThumb(c, i);
    });
  }

  function layoutEditor() {
    var c = V.editor;
    if (!c) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
    if (!w || !h) return;
    var pending = copyFor(V.active);
    if (c.width !== w || c.height !== h) {
      var keep = null;
      if (c.__painted || c.__userDrawn) {
        try { keep = c.toDataURL('image/png'); } catch (err) { keep = null; }
      }
      c.width = w; c.height = h;
      setCtx(c, dpr);
      c.__ready = false;
      if (keep) paintData(c, keep, true);
      else if (pending) paintCopy(c, pending.copy);
      else if (V.data[V.active]) paintData(c, V.data[V.active], false);
      else c.__ready = true;
    } else {
      setCtx(c, dpr);
      if (!c.__painted && !c.__userDrawn) {
        if (pending) paintCopy(c, pending.copy);
        else if (V.data[V.active]) paintData(c, V.data[V.active], false);
        else c.__ready = true;
      } else c.__ready = true;
    }
  }

  function paintThumb(c, i) {
    var src = V.data[i] || null;
    if (!src) {
      if (c.__painted) wipe(c);
      c.__src = null;
      return;
    }
    if (c.__src === src) return;
    c.__src = src;
    paintData(c, src, true);
  }

  function paintThumbs(force) {
    V.thumbs.forEach(function (c, i) {
      if (force) c.__src = null;
      paintThumb(c, i);
    });
  }

  // Draw an image into a canvas. A newer paint or a wipe cancels an older, slower load.
  // Paint the copy that is still saving, so a reopened note shows its newest ink.
  function paintCopy(c, src) {
    var ctx = c.getContext('2d');
    var k = Math.min(c.width / src.width, c.height / src.height);
    var w = src.width * k, h = src.height * k;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.drawImage(src, (c.width - w) / 2, (c.height - h) / 2, w, h);
    ctx.restore();
    c.__painted = true;
    c.__ready = true;
  }

  function paintData(c, src, force) {
    if (!src) { c.__ready = true; return; }
    var token = (c.__paintToken || 0) + 1;
    c.__paintToken = token;
    c.__ready = false;
    var img = new Image();
    img.onload = function () {
      if (c.__paintToken !== token) return;
      if (!force && c.__userDrawn) { c.__ready = true; return; }
      var ctx = c.getContext('2d');
      var k = Math.min(c.width / img.width, c.height / img.height);
      var w = img.width * k, h = img.height * k;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.drawImage(img, (c.width - w) / 2, (c.height - h) / 2, w, h);
      ctx.restore();
      c.__painted = true;
      c.__ready = true;
    };
    img.onerror = function () { if (c.__paintToken === token) c.__ready = true; };
    img.src = src;
  }

  function wipe(c) {
    c.__paintToken = (c.__paintToken || 0) + 1;
    var ctx = c.getContext('2d');
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.restore();
    c.__painted = false;
    c.__ready = true;
  }

  // ------------------------------------------------------------ drawing
  function point(e, c, rect) {
    var r = rect || c.getBoundingClientRect();
    if (!r.width || !r.height) return { x: 0, y: 0 };
    return {
      x: (e.clientX - r.left) * (c.clientWidth / r.width),
      y: (e.clientY - r.top) * (c.clientHeight / r.height)
    };
  }

  function brush(ctx) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (V.tool === 'eraser') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0,0,0,1)';
      ctx.lineWidth = ERASER;
    } else {
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = V.color;
      ctx.lineWidth = V.size;
    }
  }

  function beginStroke(e) {
    if (V.mode !== 'edit' || V.drawing) return;
    var c = e.target.closest && e.target.closest('.n-canvas--editor');
    if (!c || c !== V.editor || !c.__ready) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    App.resetIdle();
    e.preventDefault();
    var rect = c.getBoundingClientRect();
    var p = point(e, c, rect);
    var ctx = c.getContext('2d');
    // The rectangle is read once per stroke, not again for every touch point.
    V.drawing = { id: e.pointerId, i: V.active, c: c, ctx: ctx, rect: rect,
      start: p, last: p, atX: p.x, atY: p.y, tail: p, started: false, points: [], frame: 0 };
    try { c.setPointerCapture(e.pointerId); } catch (err) {}
    ctx.save();
    brush(ctx);
  }

  // One path and one stroke for all points of a frame, instead of one stroke per point.
  function drawPending(d) {
    d.frame = 0;
    var pts = d.points;
    d.points = [];
    if (!pts.length) return;
    var ctx = d.ctx;
    ctx.beginPath();
    ctx.moveTo(d.atX, d.atY);
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i];
      var mx = (d.last.x + p.x) / 2, my = (d.last.y + p.y) / 2;
      ctx.quadraticCurveTo(d.last.x, d.last.y, mx, my);
      d.last = p;
      d.atX = mx;
      d.atY = my;
    }
    ctx.stroke();
  }

  function queueStroke(d) {
    if (d.frame) return;
    if (typeof requestAnimationFrame !== 'function') { drawPending(d); return; }
    d.frame = requestAnimationFrame(function () { drawPending(d); });
  }

  function moveStroke(e) {
    var d = V.drawing;
    if (!d || e.pointerId !== d.id) return;
    e.preventDefault();
    var points = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    if (!points.length) points = [e];
    for (var i = 0; i < points.length; i++) {
      var p = point(points[i], d.c, d.rect);
      if (!d.started) {
        var dx = p.x - d.start.x, dy = p.y - d.start.y;
        if (dx * dx + dy * dy < SLOP * SLOP) continue;
        d.started = true;
        d.c.__userDrawn = true;
      }
      var qx = p.x - d.tail.x, qy = p.y - d.tail.y;
      if (qx * qx + qy * qy < 0.5) continue; // Too close to change the line.
      d.points.push(p);
      d.tail = p;
    }
    if (d.points.length) queueStroke(d);
  }

  function endStroke(e) {
    var d = V.drawing;
    if (!d || (e.pointerId != null && e.pointerId !== d.id)) return;
    if (d.frame) { cancelAnimationFrame(d.frame); d.frame = 0; }
    drawPending(d);
    if (e.type === 'pointerup' && d.started) {
      d.ctx.beginPath();
      d.ctx.moveTo(d.atX, d.atY);
      d.ctx.lineTo(d.last.x, d.last.y);
      d.ctx.stroke();
    }
    try { d.c.releasePointerCapture(d.id); } catch (err) {}
    d.ctx.restore();
    V.drawing = null;
    App.resetIdle();
    if (d.started) {
      V.editorDirty = true;
      saveSoon();
    }
  }

  // ------------------------------------------------------------ clear
  function clearNote() {
    if (V.mode !== 'edit' || !V.editor) return;
    var i = V.active;
    var before = V.data[i] || null;
    // The canvas is newest, unless a copy holds ink the canvas has not got yet.
    var current = null;
    if (V.editorDirty) current = snapshotNow(V.editor);
    else if (fresh(V.queue) && V.queue.i === i) current = snapshotNow(V.queue.copy);
    else if (fresh(V.job) && V.job.i === i) current = snapshotNow(V.job.copy);
    else if (V.editor.__painted || V.editor.__userDrawn) current = snapshotNow(V.editor);
    if (current) before = current;
    V.data[i] = null;
    if (V.queue && V.queue.i === i) V.queue = null;
    if (V.job && V.job.i === i) V.job = null;
    V.version[i] = (V.version[i] || 0) + 1;
    cancelSave();
    V.editorDirty = false;
    wipe(V.editor);
    V.editor.__userDrawn = false;
    writeNote(i);
    App.toast('<b>Note ' + (i + 1) + '</b> cleared', {
      icon: 'trash',
      undo: function () {
        V.data[i] = before;
        writeNote(i);
        if (V.mode === 'edit' && V.active === i && V.editor) {
          if (before) paintData(V.editor, before, true);
          else wipe(V.editor);
        } else paintThumbs(true);
      }
    });
  }

  function askClearAll() {
    App.sheet('<div class="sheet-pad"><div class="label">Nine sticky notes</div>' +
      '<h2 class="serif sheet-h">Clear all notes?</h2>' +
      '<p class="sheet-p">This erases the drawings on all nine notes.</p>' +
      '<div class="sheet-actions"><button type="button" class="btn btn--ghost" data-close>Keep notes</button>' +
      '<button type="button" class="btn btn--solid" data-clear-sure>Clear all</button></div></div>', {
      onMount: function (sheet, close) {
        sheet.querySelector('[data-clear-sure]').addEventListener('click', function () { close(); clearAll(); });
      }
    });
  }

  function clearAll() {
    // Keep the ink that is not saved yet, so Undo brings it back. A save in flight has
    // copied the canvas, but V.data is not updated until it ends.
    // Fold a copy that waits for another note into its data, so Undo keeps that ink too.
    [V.queue, V.job].forEach(function (copy) {
      if (!fresh(copy) || copy.i === V.active) return;
      var src = snapshotNow(copy.copy);
      if (src) V.data[copy.i] = src;
    });
    var current = null;
    if (V.mode === 'edit' && V.editor) {
      if (V.editorDirty) current = snapshotNow(V.editor);
      else if (copyFor(V.active)) current = snapshotNow(copyFor(V.active).copy);
    }
    var before = V.data.slice();
    if (current) before[V.active] = current;
    V.queue = null;
    V.job = null;
    cancelSave();
    V.editorDirty = false;
    V.data = blankData();
    for (var i = 0; i < NOTES.length; i++) V.version[i] = (V.version[i] || 0) + 1;
    removeAllNotes();
    if (V.editor) {
      wipe(V.editor);
      V.editor.__userDrawn = false;
    }
    paintThumbs(true);
    App.toast('<b>All notes cleared</b>', {
      icon: 'trash',
      undo: function () {
        V.data = before.slice();
        writeAllNotes();
        if (V.mode === 'edit' && V.editor) {
          var src = V.data[V.active];
          if (src) paintData(V.editor, src, true);
          else wipe(V.editor);
        } else paintThumbs(true);
      }
    });
  }

  // ------------------------------------------------------------ mount
  function bind(el) {
    el.addEventListener('pointerdown', beginStroke);
    el.addEventListener('pointermove', moveStroke);
    el.addEventListener('pointerup', endStroke);
    el.addEventListener('pointercancel', endStroke);
    el.addEventListener('click', onClick);
  }

  // app.js registers fit() before it emits ready, so this listener sees the new stage width.
  App.on('ready', function () {
    window.addEventListener('resize', function () { if (V.built) layout(); });
  });
  // The page is leaving: the async save cannot finish, so write it now.
  window.addEventListener('pagehide', flushSync);
  document.addEventListener('visibilitychange', function () { if (document.hidden) flushSync(); });

  // The build check waits for this before it reloads the page. A note open on the board
  // may hold unsaved ink, so the reload must not come first.
  App.notesEditing = function () { return V.mode === 'edit'; };

  App.register('notes', {
    show: function (el) {
      if (V.el !== el) {
        V.el = el;
        bind(el);
        V.built = false;
        V.renderedMode = '';
      }
      if (!V.built) {
        V.data = loadSaved();
        V.mode = 'grid';
        render();
      } else if (V.renderedMode !== V.mode) {
        render();
      }
      layout();
      if (V.mode === 'edit') paintTools();
    },
    hide: function () {
      flushEditor();
      V.mode = 'grid';
    }
  });
})();
