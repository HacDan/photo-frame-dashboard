// Photos: full-bleed editorial slideshow with layout modes.
(function () {
  'use strict';
  var D = window.DATA, V = { el: null, show: null, layout: 'auto', loud: false, swipeClick: false, drag: null };
  var LAYOUTS = [['auto', 'Auto'], ['cover', 'Cover'], ['pair', 'Pair'], ['collage', 'Collage'], ['polaroid', 'Polaroid']];

  function heart() {
    var s = V.show && V.show.current, on = s && s.photos[0].fav;
    var b = V.el.querySelector('[data-fav]');
    b.classList.toggle('is-on', !!on);
    b.querySelector('span').textContent = on ? 'Favourite' : 'Favourite';
  }

  App.register('photos', {
    show: function (el) {
      if (!V.el) {
        V.el = el;
        el.innerHTML = '<div class="photos">' +
          '<div class="ph-stage"></div>' +
          '<button class="ph-zone ph-zone--l" data-prev aria-label="Previous"></button>' +
          '<button class="ph-zone ph-zone--c" data-loud aria-label="Show details"></button>' +
          '<button class="ph-zone ph-zone--r" data-next aria-label="Next"></button>' +
          '<div class="ph-top">' + (D.live && !D.photosLive && D.photos.length ? '<span class="live-demo">Demo</span>' : '') + '<div class="seg seg--glass">' + LAYOUTS.map(function (l) {
            return '<button data-layout="' + l[0] + '" class="' + (l[0] === V.layout ? 'is-on' : '') + '">' + l[1] + '</button>';
          }).join('') + '</div></div>' +
          '<div class="ph-bottom">' +
          '  <button class="ph-btn" data-prev>' + App.icon('left', 30) + '</button>' +
          '  <button class="ph-btn ph-btn--fav" data-fav>' + App.icon('heart', 30) + '<span>Favourite</span></button>' +
          '  <button class="ph-btn" data-next>' + App.icon('right', 30) + '</button>' +
          '</div></div>';
        V.show = new App.Slideshow(el.querySelector('.ph-stage'), { layout: V.layout, interval: 15000, nav: true, onChange: function () { setTimeout(heart); } });
        el.addEventListener('click', function (e) {
          // The browser sends one click after a swipe. Ignore that click, but a real
          // tap starts with a pointerdown and clears the flag, so its click still works.
          if (V.swipeClick) { V.swipeClick = false; return; }
          var t = e.target.closest('button');
          if (!t) return;
          if (t.hasAttribute('data-next')) V.show.next();
          if (t.hasAttribute('data-prev')) V.show.prev();
          if (t.hasAttribute('data-loud')) { V.loud = !V.loud; el.querySelector('.photos').classList.toggle('is-loud', V.loud); }
          if (t.dataset.layout) {
            V.layout = t.dataset.layout;
            App.$$('[data-layout]', el).forEach(function (b) { b.classList.toggle('is-on', b === t); });
            V.show.setLayout(V.layout);
          }
          if (t.hasAttribute('data-fav')) {
            var p = V.show.current && V.show.current.photos[0];
            if (!p) return;
            p.fav = !p.fav;
            heart();
            App.toast(p.fav ? 'Added to favourites · it’ll show up more often' : 'Removed from favourites', { icon: 'heart', ms: 2500 });
          }
        });

        // A horizontal drag moves through the photos already shown. Taps on the edge
        // zones still work, and the click that follows a swipe is ignored.
        el.addEventListener('pointerdown', function (e) {
          V.swipeClick = false;
          if (e.target.closest('.ph-top, .ph-bottom')) return;
          if (V.drag) { V.drag = null; return; } // a second finger: not a swipe
          V.drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
        });
        function endDrag(e) {
          if (!V.drag || e.pointerId !== V.drag.id) return;
          var d = V.drag;
          V.drag = null;
          if (e.type === 'pointercancel') return;
          var dx = e.clientX - d.x, dy = e.clientY - d.y;
          if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
          V.swipeClick = true;
          if (dx < 0) V.show.next(); else V.show.prev();
        }
        el.addEventListener('pointerup', endDrag);
        el.addEventListener('pointercancel', endDrag);
      }
      V.show.start();
    },
    resume: function () { V.show.start(); },
    hide: function () { if (V.show) V.show.stop(); V.drag = null; V.swipeClick = false; }
  });
})();
