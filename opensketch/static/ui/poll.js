// Live status on the app's pages without waking the service needlessly. Each status request is work for the service
// (the Cloudflare Worker starts the server for it), so a page asks only while someone is using it:
// - visible and used in the last ACTIVE_MS: every `ms`;
// - hidden, or nobody has moved, typed, clicked, scrolled or touched for ACTIVE_MS: no requests at all;
// - the first input after that: one request at once, then every `ms` again;
// - after a failed request (network, 5xx, the service starting): `ms` doubled per failure, up to MAX_MS, with jitter,
//   back to `ms` after a success.
// Loaded before app.js (window.KevosPoll); also a CommonJS module for the tests (tests/js/poll.test.mjs).
(function (root) {
  'use strict';
  var ACTIVE_MS = 120000;
  var MAX_MS = 60000;

  function makePoller(fn, ms, env) {
    env = env || {};
    var now = env.now || function () { return Date.now(); };
    var setT = env.setTimeout || function (f, t) { return setTimeout(f, t); };
    var clearT = env.clearTimeout || function (h) { clearTimeout(h); };
    var hidden = env.hidden || function () { return typeof document !== 'undefined' && document.hidden; };
    var random = env.random || Math.random;
    var activeMs = env.activeMs || ACTIVE_MS;
    var maxMs = env.maxMs || MAX_MS;
    var lastActive = now();
    var failures = 0;
    var timer = null;
    var running = false;
    var stopped = false;

    function idle() { return hidden() || now() - lastActive >= activeMs; }
    function delay() {
      if (!failures) return ms;
      var d = Math.min(ms * Math.pow(2, failures), maxMs);
      return Math.round(d * (0.75 + 0.5 * random()));
    }
    function cancel() { if (timer !== null) { clearT(timer); timer = null; } }
    function schedule() {
      cancel();
      if (stopped || idle()) return;
      timer = setT(tick, delay());
    }
    function tick() {
      timer = null;
      if (stopped || idle() || running) return Promise.resolve();
      running = true;
      return Promise.resolve().then(fn).then(function (ok) { return ok !== false; }, function () { return false; })
        .then(function (ok) {
          running = false;
          failures = ok ? 0 : Math.min(failures + 1, 10);
          schedule();
        });
    }
    return {
      /** Someone used the page: poll again, at once when it had stopped. */
      activity: function () {
        var was = idle();
        lastActive = now();
        if (stopped || hidden()) return;
        if (was && !running) { cancel(); tick(); } else if (timer === null && !running) schedule();
      },
      /** The page was hidden or shown again. */
      visibility: function () { if (hidden()) cancel(); else this.activity(); },
      start: function () { schedule(); },
      stop: function () { stopped = true; cancel(); },
      tick: tick,
      get failures() { return failures; },
      get scheduled() { return timer !== null; },
      get nextDelay() { return delay(); },
    };
  }

  function attach(fn, ms) {
    var p = makePoller(fn, ms);
    var last = 0;
    var onInput = function () {
      var t = Date.now();
      if (t - last < 1000) return;  // pointer moves come in bursts
      last = t;
      p.activity();
    };
    ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll', 'focus'].forEach(function (ev) {
      (ev === 'focus' ? window : document).addEventListener(ev, onInput, { passive: true });
    });
    document.addEventListener('visibilitychange', function () { p.visibility(); });
    p.start();
    return p;
  }

  root.KevosPoll = { makePoller: makePoller, attach: attach, ACTIVE_MS: ACTIVE_MS, MAX_MS: MAX_MS };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.KevosPoll;
})(typeof window !== 'undefined' ? window : globalThis);
