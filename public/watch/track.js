/* /watch video tracking. Loaded by /watch/index.html.
   Link format: https://www.cashasis.com/watch/?c=<GHL contact id>   (no c = anonymous view)
   Sends only: contact id, a random per-page-load id, and playback numbers. No cookies, no PII. */
(function () {
  var ENDPOINT = window.WATCH_TRACK_ENDPOINT || 'https://mzqzmnrmjdjzuxgrdzcd.supabase.co/functions/v1/watch-track';
  var v = document.getElementById('vsl');
  if (!v || !window.JSON) return;

  var c = '';
  try { c = new URLSearchParams(location.search).get('c') || ''; } catch (e) {}
  if (!/^([A-Za-z0-9]{16,28}|test-[A-Za-z0-9]{1,12})$/.test(c)) c = '';

  var sid = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() :
    'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (ch) {
      var r = Math.random() * 16 | 0; return (ch === 'x' ? r : (r & 3 | 8)).toString(16);
    });

  var pos = 0, secs = 0, lastT = null, sent = {}, plays = 0, lastBeat = 0;
  var seen = [], cov = 0;   // 100 one-percent slices of the video; a slice counts once it has been played through

  function variant() { return /16x9/.test(v.getAttribute('data-src') || v.currentSrc || '') ? '16x9' : '9x16'; }
  function dur() { return isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration * 10) / 10 : 0; }

  function send(e) {
    var body = JSON.stringify({
      sid: sid, c: c, e: e, v: variant(), dur: dur(),
      pos: Math.round(pos * 10) / 10, secs: Math.round(secs * 10) / 10, cov: cov
    });
    try {
      // text/plain keeps this a "simple" request (no CORS preflight) and survives page close
      if (navigator.sendBeacon && navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'text/plain' }))) return;
    } catch (err) {}
    try { fetch(ENDPOINT, { method: 'POST', body: body, headers: { 'content-type': 'text/plain' }, keepalive: true, mode: 'cors' }).catch(function () {}); } catch (err) {}
  }

  function mark(a, b) {   // mark slices between two playback times
    var D = dur(); if (!D) return;
    var i = Math.max(0, Math.floor(a / D * 100)), j = Math.min(99, Math.floor(b / D * 100));
    for (; i <= j; i++) if (!seen[i]) { seen[i] = 1; cov++; }
  }

  function once(e) { if (!sent[e]) { sent[e] = 1; send(e); } }

  send('view');

  v.addEventListener('play', function () {
    lastT = v.currentTime;
    if (plays++ < 10) send('play');
    lastBeat = Date.now();
  });
  v.addEventListener('seeking', function () { lastT = v.currentTime; });
  v.addEventListener('seeked', function () { lastT = v.currentTime; });
  v.addEventListener('pause', function () { if (!v.ended) send('pause'); });

  v.addEventListener('timeupdate', function () {
    var t = v.currentTime;
    if (!v.paused && !v.seeking && lastT !== null) {
      var d = t - lastT;
      if (d > 0 && d <= 1.5) { secs += d; if (t > pos) pos = t; mark(lastT, t); }  // continuous playback only; skips don't count
    }
    lastT = t;
    var D = dur();
    if (D) {
      // milestones follow how much was actually played, not the playhead position
      if (cov >= 25) once('milestone_25');
      if (cov >= 50) once('milestone_50');
      if (cov >= 75) once('milestone_75');
      if (cov >= 95) once('milestone_100');
    }
    if (!v.paused && Date.now() - lastBeat >= 10000) { lastBeat = Date.now(); send('heartbeat'); }
  });

  v.addEventListener('ended', function () { if (dur()) { pos = dur(); mark(lastT !== null ? lastT : 0, dur()); } if (cov >= 95) once('milestone_100'); else send('heartbeat'); });

  function flush() { if (secs > 0) send('heartbeat'); }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('pagehide', flush);
})();
