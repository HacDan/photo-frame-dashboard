// Photo slideshow used by the Photos view, ambient mode and the home tile.
(function () {
  'use strict';
  var D = window.DATA;

  function src(p, big) {
    // Live pictures come from the data service. It shrinks them to the screen size.
    if (p.src) {
      return App.keyed(p.src + (p.src.indexOf('?') >= 0 ? '&' : '?') + 'size=' + (big ? 'large' : 'small'));
    }
    var w = p.o === 'p' ? 640 : 1280, h = p.o === 'p' ? 800 : 800;
    if (!big) { w = Math.round(w / 2); h = Math.round(h / 2); }
    return App.img(p.seed, w, h);
  }
  App.photoSrc = src;

  function parseDate(p) { var a = p.date.split('-'); return new Date(+a[0], +a[1] - 1, +a[2]); }
  // Immich sends the wall-clock time on the camera, without a zone. Read the parts as
  // local time, so the frame shows the time the photo was taken, not a shifted hour.
  function takenTime(p) {
    var a = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(p.takenAt || '');
    if (!a) return '';
    var h = +a[4];
    return (h % 12 || 12) + ':' + a[5] + ' ' + (h >= 12 ? 'PM' : 'AM');
  }
  App.photoMeta = function (p) {
    var d = parseDate(p);
    if (p.sourceLabel) {
      // NASA / Wikipedia pictures: the date is today, so there is no "years ago" line.
      return {
        date: App.fmt.month(d) + ' ' + d.getDate() + ', ' + d.getFullYear(),
        monthYear: App.fmt.month(d) + ' ' + d.getFullYear(),
        kicker: p.sourceLabel, onThisDay: false,
        place: p.title || '', from: null, time: ''
      };
    }
    var now = App.now();
    var years = now.getFullYear() - d.getFullYear();
    var onThisDay = d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    var kicker = onThisDay ? years + (years === 1 ? ' year' : ' years') + ' ago today' : (years > 0 ? years + (years === 1 ? ' year ago' : ' years ago') : 'This year');
    return {
      date: App.fmt.month(d) + ' ' + d.getDate() + ', ' + d.getFullYear(),
      monthYear: App.fmt.month(d) + ' ' + d.getFullYear(),
      kicker: kicker, onThisDay: onThisDay, place: p.place, from: App.person(p.from),
      time: takenTime(p)
    };
  };

  // Stable identity for a photo across the Today tile and the Photos view.
  App.photoKey = function (p) {
    if (!p) return '';
    if (p.src) return 'src:' + p.src;
    if (p.seed) return 'seed:' + p.seed;
    return 'id:' + (p.id || '');
  };

  function shuffle(a) {
    for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }

  function caption(ps, size) {
    var m = App.photoMeta(ps[0]);
    return '<div class="cap cap--' + (size || 'l') + '">' +
      '<div class="cap-kicker">' + (m.onThisDay ? '<b>On this day</b> · ' : '') + m.kicker + ' · ' + App.esc(m.place) + '</div>' +
      '<div class="cap-date serif">' + (ps.length > 1 && !m.time ? m.monthYear : m.date) + '</div>' +
      (m.time ? '<div class="cap-time">' + m.time + '</div>' : '') +
      '</div>';
  }
  function kb(p, still, big) {
    var dx = (Math.random() > 0.5 ? 1 : -1) * (1 + Math.random() * 2.5) + '%';
    var dy = (Math.random() > 0.5 ? 1 : -1) * (0.5 + Math.random() * 1.5) + '%';
    return '<div class="kb' + (still ? ' kb--still' : '') + '" style="--dx:' + dx + ';--dy:' + dy + '"><img src="' + src(p, big !== false) + '" alt=""></div>';
  }

  var BUILD = {
    cover: function (ps, o) {
      var p = ps[0];
      if (p.o === 'p') {
        return '<div class="slide slide--fit"><img class="blurfill" src="' + src(p) + '" alt=""><img class="fitimg" src="' + src(p, !o.small) + '" alt="">' + (o.captions ? caption(ps) : '') + '</div>';
      }
      return '<div class="slide slide--cover">' + kb(p, false, !o.small) + (o.captions ? caption(ps) : '') + '</div>';
    },
    pair: function (ps, o) {
      return '<div class="slide slide--pair"><div class="pane">' + kb(ps[0], true, !o.small) + '</div><div class="pane">' + kb(ps[1], true, !o.small) + '</div>' + (o.captions ? caption(ps, 'm') : '') + '</div>';
    },
    collage: function (ps, o) {
      return '<div class="slide slide--collage"><div class="pane pane--a">' + kb(ps[0], true, !o.small) + '</div><div class="pane pane--b">' + kb(ps[1], true, !o.small) + '</div><div class="pane pane--c">' + kb(ps[2], true, !o.small) + '</div>' + (o.captions ? caption(ps, 'm') : '') + '</div>';
    },
    polaroid: function (ps, o) {
      var p = ps[0], m = App.photoMeta(p), rot = (Math.random() * 5 - 2.5).toFixed(1);
      return '<div class="slide slide--polaroid"><img class="blurfill" src="' + src(p) + '" alt="">' +
        '<figure class="polaroid polaroid--' + p.o + '" style="transform:rotate(' + rot + 'deg)"><div class="polaroid-img"><img src="' + src(p, !o.small) + '" alt=""></div>' +
        '<figcaption class="serif"><i>' + App.esc(m.place) + ', ' + (m.time ? m.date : m.monthYear) + '</i>' +
        (m.time ? '<span class="pol-time">' + m.time + '</span>' : '') + '</figcaption></figure></div>';
    }
  };

  var MAX_HISTORY = 60;
  App.Slideshow = function (el, opts) {
    this.el = el;
    this.o = Object.assign({ layout: 'auto', interval: 15000, captions: true, small: false }, opts || {});
    this.queue = [];
    this.nav = !!this.o.nav;
    this.history = [];
    this.future = [];
    this.count = 0;
    this.timer = null;
    this.current = null;
  };
  var S = App.Slideshow.prototype;

  S.refill = function () {
    // Live photos: two pictures of the day and a batch of family photos from Immich.
    // Family photos sit between the pictures of the day: day, 3 family, day, 3 family.
    var days = [], family = [];
    D.photos.forEach(function (p) { if (p.sourceLabel) days.push(p); else family.push(p); });
    this.mixed = days.length > 0 && family.length > 0;
    if (this.mixed) {
      var picks = family.slice();
      // A favourite family photo shows up more often.
      family.forEach(function (p) { if (p.fav) picks.push(p); });
      shuffle(picks);
      // Use the whole batch: three family photos after each picture of the day, then
      // the next day picture. The two day pictures repeat through the batch; the
      // whole queue repeats when it runs out, so the frame cycles the same set.
      var mixed = [], f = 0, d = 0;
      while (f < picks.length) {
        mixed.push(days[d++ % days.length]);
        for (var i = 0; i < 3 && f < picks.length; i++) mixed.push(picks[f++]);
      }
      this.queue = mixed;
      return;
    }
    var q = [];
    D.photos.forEach(function (p) { q.push(p); if (p.fav) q.push(p); });
    // On-this-day photos always come first in a fresh cycle
    shuffle(q).sort(function (a, b) { return (App.photoMeta(b).onThisDay ? 1 : 0) - (App.photoMeta(a).onThisDay ? 1 : 0); });
    this.queue = q;
  };
  S.take = function (pred) {
    if (!this.queue.length) this.refill();
    for (var i = 0; i < this.queue.length; i++) if (!pred || pred(this.queue[i])) return this.queue.splice(i, 1)[0];
    return null;
  };
  S.pick = function () {
    var layout = this.o.layout, n = this.count++;
    var first = this.take();
    if (!first) return null;
    var self = this;
    function sibling(pred) {
      return self.take(pred) || D.photos.filter(function (x) { return x !== first && pred(x); })[0];
    }
    if (layout === 'auto') {
      // Keep the live rotation even: one photo per slide, so each picture of the day
      // stays between its three family photos. The layout buttons still work.
      if (this.mixed) layout = 'cover';
      else if (first.o === 'p') layout = D.photos.some(function (x) { return x !== first && x.tag === first.tag; }) ? 'pair' : 'polaroid';
      else layout = n % 5 === 3 ? 'collage' : n % 5 === 4 ? 'polaroid' : 'cover';
    }
    var ps = [first];
    // A small photo pool (for example two pictures of the day) cannot fill a pair or a collage.
    if (layout === 'pair') {
      var a = first.o === 'p' ? first : sibling(function (x) { return x.o === 'p'; });
      var mate = a ? (sibling(function (x) { return x !== a && x.o === 'p' && x.tag === a.tag; }) ||
        sibling(function (x) { return x !== a && x.o === 'p'; })) : null;
      if (a && mate) ps = [a, mate];
      else layout = 'cover';
    }
    if (layout === 'collage') {
      var b = sibling(function (x) { return x !== first; });
      var c = b ? sibling(function (x) { return x !== first && x !== b; }) : null;
      if (b && c) ps = [first, b, c];
      else layout = 'cover';
    }
    return { layout: layout, photos: ps };
  };

  S.render = function (slide) {
    var self = this;
    this.current = slide;
    var wrap = document.createElement('div');
    wrap.innerHTML = BUILD[slide.layout](slide.photos, this.o);
    var node = wrap.firstChild;
    node.style.opacity = '0';
    // Fallback look if images can't load (offline)
    Array.prototype.forEach.call(node.querySelectorAll('img'), function (im) {
      im.addEventListener('error', function () { im.classList.add('is-broken'); });
    });
    var old = Array.prototype.slice.call(this.el.children);
    this.el.appendChild(node);
    var first = node.querySelector('img:not(.blurfill)');
    var shown = false;
    function show() {
      if (shown) return; shown = true;
      node.classList.add('is-in');
      node.style.opacity = '';
      old.forEach(function (o) { o.remove(); });
    }
    if (first && !first.complete) { first.addEventListener('load', show); first.addEventListener('error', show); setTimeout(show, 2500); }
    else show();
    if (this.o.onChange) this.o.onChange(slide);
  };

  // Back and forward through the slides already shown. A new picture of the day or a
  // new layout starts a new branch and drops the forward list.
  S.next = function () {
    var s = this.nav && this.future.length ? this.future.pop() : this.pick();
    if (!s) return;
    if (this.nav && this.current) {
      this.history.push(this.current);
      if (this.history.length > MAX_HISTORY) this.history.shift();
    }
    this.render(s);
    this.restart();
  };
  S.prev = function () {
    if (!this.nav || !this.history.length) return;
    var s = this.history.pop();
    if (this.current) {
      this.future.push(this.current);
      if (this.future.length > MAX_HISTORY) this.future.shift();
    }
    this.render(s);
    this.restart();
  };
  // The timer always moves on to a new picture; only a person can walk back.
  S.advance = function () { this.future = []; this.next(); };
  S.setLayout = function (l) { this.o.layout = l; this.future = []; this.next(); };
  S.restart = function () {
    var self = this;
    clearInterval(this.timer);
    this.timer = setInterval(function () { self.advance(); }, this.o.interval);
  };
  // A view that is shown again after an in-place repaint keeps its timer; restarting
  // would only reset the countdown and schedule an extra paint.
  S.start = function () { if (!this.current) this.next(); else if (!this.timer) this.restart(); };
  S.stop = function () { clearInterval(this.timer); this.timer = null; };
  // Open one specific photo in the Photos view. It shows alone in the cover layout,
  // and comes out of the queue so the next slide is not the same picture again.
  S.showPhoto = function (p) {
    if (!p) return false;
    var key = App.photoKey(p);
    var photo = D.photos.filter(function (x) { return App.photoKey(x) === key; })[0] || p;
    if (!this.queue.length) this.refill();
    this.queue = this.queue.filter(function (x) { return App.photoKey(x) !== key; });
    this.future = [];
    if (this.current && App.photoKey(this.current.photos[0]) !== key) {
      this.history.push(this.current);
      if (this.history.length > MAX_HISTORY) this.history.shift();
    }
    this.render({ layout: 'cover', photos: [photo] });
    this.restart();
    return true;
  };
})();
