// Reloads: after a deploy, and once a night at 3 a.m. to clear the WebView's memory.
// The build adds a <meta name="homehq-build"> tag. Every minute this page reads the served
// page and compares its build id. A reload waits while a note is open, so no drawing is lost.
(function () {
  'use strict';

  // The dev server has no build id, and it must not reload the page under the editor.
  if (!import.meta.env.PROD) return;

  var meta = document.querySelector('meta[name="homehq-build"]');
  var mine = meta ? String(meta.getAttribute('content') || '') : '';
  if (!mine) return;

  var CHECK_MS = 60 * 1000;
  var RETRY_MS = 1000;
  var TIMEOUT_MS = 15 * 1000;
  var NIGHT_HOUR = 3;
  var NIGHT_KEY = 'homehq.nightReload';
  var pending = false;
  var checking = false;
  var warned = false;

  function noteOpen() {
    return typeof App.notesEditing === 'function' && App.notesEditing();
  }

  // A note closes when the editor goes back to the board. Back saves the ink first.
  function reloadWhenClear() {
    if (!pending) return;
    if (noteOpen()) {
      setTimeout(reloadWhenClear, RETRY_MS);
      return;
    }
    window.location.reload();
  }

  function buildOf(html) {
    var tag = /<meta[^>]+name=["']homehq-build["'][^>]*>/i.exec(html);
    if (!tag) return '';
    var content = /content=["']([^"']+)["']/i.exec(tag[0]);
    return content ? content[1] : '';
  }

  // A hung request must not stop later checks. Say the first failure once, so a broken
  // check shows in logcat instead of failing without a word.
  function failed(error) {
    if (warned) return;
    warned = true;
    console.warn('[home] Build check failed: ' + (error && error.message ? error.message : error) + '. It will try again.');
  }

  // One reload a night, so the WebView does not grow for weeks. The day is stored so a
  // reload loop cannot start inside the 3 a.m. hour.
  function today() {
    var d = new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }
  function nightDone() {
    try { return localStorage.getItem(NIGHT_KEY) === today(); } catch (err) { return false; }
  }
  function markNight() {
    try { localStorage.setItem(NIGHT_KEY, today()); return true; } catch (err) { return false; }
  }
  function nightly() {
    if (new Date().getHours() !== NIGHT_HOUR) return;
    if (nightDone()) return;
    // Without storage the night cannot be remembered, and a reload could repeat every
    // minute. Skip the reload instead.
    if (!markNight()) return;
    pending = true;
    reloadWhenClear();
  }
  // A page that starts inside the 3 a.m. hour is fresh already. Do not reload it again.
  if (new Date().getHours() === NIGHT_HOUR) markNight();

  function check() {
    if (checking || pending) return;
    checking = true;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timeout = controller ? setTimeout(function () { controller.abort(); }, TIMEOUT_MS) : null;
    fetch('/index.html', {
      cache: 'no-store',
      headers: App.apiHeaders(),
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function (html) {
        var live = buildOf(html);
        if (!live || live === mine) return;
        pending = true;
        reloadWhenClear();
      })
      .catch(function (error) {
        // Offline, or a page with no build id. The next check tries again.
        failed(error && error.name === 'AbortError' ? 'no answer in 15 seconds' : error);
      })
      .finally(function () {
        if (timeout) clearTimeout(timeout);
        checking = false;
      });
  }

  setInterval(function () {
    check();
    nightly();
  }, CHECK_MS);
})();
