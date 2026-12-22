// Photos: full-bleed editorial slideshow with layout modes.
(function () {
  'use strict';
  var D = window.DATA, V = { el: null, show: null, layout: 'auto', loud: false, swipe: null };
  var LAYOUTS = [['auto', 'Auto'], ['cover', 'Cover'], ['pair', 'Pair'], ['collage', 'Collage'], ['polaroid', 'Polaroid']];

  function heart() {
    var s = V.show && V.show.current, on = s && s.photos[0].fav;
    var b = V.el.querySelector('[data-fav]');
    b.classList.toggle('is-on', !!on);
    b.querySelector('span').textContent = on ? 'Favourite' : 'Favourite';
  }

  // Open one photo from the Today tile. It uses the single-photo cover layout,
  // so keep the layout picker in step instead of leaving Pair or Collage selected.
  function openPhoto(opts) {
    if (!(opts && opts.photo) || !V.show) return false;
    V.layout = 'cover';
    V.show.o.layout = 'cover';
    App.$$('[data-layout]', V.el).forEach(function (b) {
      b.classList.toggle('is-on', b.dataset.layout === 'cover');
    });
    return V.show.showPhoto(opts.photo);
  }

  App.register('photos', {
    show: function (el, opts) {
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
        // A horizontal drag anywhere on this page moves through the photos already shown.
        // Taps still work, and the click that follows a swipe is ignored.
        V.swipe = App.swipe(el, function (dir) {
          if (dir > 0) V.show.next(); else V.show.prev();
        });
        el.addEventListener('click', function (e) {
          if (V.swipe.consumedClick()) return;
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
      }
      if (!openPhoto(opts)) V.show.start();
    },
    resume: function (el, opts) {
      if (!openPhoto(opts)) V.show.start();
    },
    hide: function () { if (V.show) V.show.stop(); if (V.swipe) V.swipe.reset(); }
  });
})();
