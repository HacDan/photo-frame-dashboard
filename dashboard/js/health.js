// Sends the frame's memory use and photo count to the data service once a minute, so
// /api/health can show whether the photo batch is too much for the frame. The data
// service keeps only the last report. A report older than a few minutes means the frame
// stopped, for example after a crash or a reload.
(function () {
  'use strict';
  var SERVICE = document.documentElement.getAttribute('data-homehq-service') === '1';
  if (!SERVICE) return;

  var SEND_MS = 60 * 1000;
  var t0 = performance.now();
  var running = false;
  var warned = false;

  function webview() {
    var m = navigator.userAgent.match(/(Firefox|Chrome)\/(\d+)/);
    var name = m ? m[1] + ' ' + m[2] : 'WebView';
    var a = /Android ([\d.]+)/.exec(navigator.userAgent);
    return name + (a ? ' · Android ' + a[1] : '');
  }
  function mb(bytes) {
    return typeof bytes === 'number' ? Math.round(bytes / 1048576) : null;
  }
  // The frame's own date, so the daily record follows the house clock, not the server.
  function localDay() {
    var d = new Date();
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function imageStats() {
    var list = Array.prototype.filter.call(document.images, function (im) { return im.naturalWidth > 0; });
    var mpx = list.reduce(function (s, im) { return s + im.naturalWidth * im.naturalHeight; }, 0) / 1e6;
    return { count: list.length, mpx: Math.round(mpx * 10) / 10 };
  }

  function report() {
    var m = performance.memory;
    var im = imageStats();
    var body = {
      day: localDay(),
      photos: DATA.photos.length,
      immich: DATA.photos.filter(function (p) { return !p.sourceLabel; }).length,
      heapMB: m ? mb(m.usedJSHeapSize) : null,
      heapLimitMB: m ? mb(m.jsHeapSizeLimit) : null,
      deviceMemoryGB: navigator.deviceMemory || null,
      images: im.count,
      imageMP: im.mpx,
      pageSec: Math.round((performance.now() - t0) / 1000),
      view: App.current || '',
      screen: innerWidth + 'x' + innerHeight,
      dpr: window.devicePixelRatio || 1,
      webview: webview()
    };
    fetch('/api/frame', {
      method: 'POST',
      cache: 'no-store',
      keepalive: true,
      headers: App.apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    }).catch(function (error) {
      // Say it once, so a broken report shows in logcat instead of failing without a word.
      if (warned) return;
      warned = true;
      console.warn('[home] Frame report failed: ' + (error && error.message ? error.message : error) + '.');
    });
  }

  // Wait for the first live snapshot: before it, there are no photos to count.
  App.on('data', function () {
    if (running || !DATA.photos) return;
    running = true;
    // Let the first screen paint, so the report includes its photos and view.
    setTimeout(report, 2000);
    setInterval(report, SEND_MS);
  });
})();
