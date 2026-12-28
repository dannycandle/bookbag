// Floating audiobook player.
//
// One global instance (markup in layout.html, outside the AJAX-swapped
// content area) so playback keeps going while the user moves between
// Books/Discover, opens settings, etc. It floats in the bottom-right
// corner: a compact bar by default, expandable to a larger card.
//
// Listening position is saved as an audio bookmark (seconds) plus a
// ReadingProgress percent, so it syncs across devices for signed-in users
// and shows up in progress bars / the Continue Reading row. A local copy in
// localStorage covers guests and restores the player (paused) after a full
// page load.
//
// Public API (window.AudioPlayer):
//   play(track)        start or resume a track; track = {bookId, format,
//                      src, title, author, cover, position}
//   toggle()           play/pause the current track
//   isCurrent(id, fmt) whether that book (and format, if given) is loaded
//   isPlaying()
// Fires `audioplayer:state` on document whenever playback state changes.
(function() {
  var root = document.getElementById('audio-player');
  if (!root || window.AudioPlayer) return;

  var audio = document.getElementById('audio-player-el');
  var els = {
    coverBtn: document.getElementById('ap-cover'),
    coverImg: document.getElementById('ap-cover-img'),
    title: document.getElementById('ap-title'),
    author: document.getElementById('ap-author'),
    play: document.getElementById('ap-play'),
    back: document.getElementById('ap-back'),
    forward: document.getElementById('ap-forward'),
    expand: document.getElementById('ap-expand'),
    close: document.getElementById('ap-close'),
    seek: document.getElementById('ap-seek'),
    elapsed: document.getElementById('ap-elapsed'),
    remaining: document.getElementById('ap-remaining'),
    speed: document.getElementById('ap-speed'),
    miniFill: document.getElementById('ap-mini-progress-fill')
  };

  var KEY_CURRENT = 'bookbag.audio.current';
  var KEY_SPEED = 'bookbag.audio.speed';
  var KEY_EXPANDED = 'bookbag.audio.expanded';
  var SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75];
  var SYNC_INTERVAL_MS = 15000;

  var isAuth = root.dataset.auth === '1';
  var track = null;
  var pendingSeek = null;
  var seeking = false;
  var lastSync = 0;
  var lastSyncedPos = -1;
  var openedReported = false;   // see reportOpened()
  var syncDirty = false;        // last server sync failed; resend when we can
  var wantPlay = false;         // the user's intent: playing, not paused
  var retries = 0;              // connection recovery attempts so far
  var resumePos = 0;            // where to pick up again after a drop
  var retryTimer = null;
  var stallTimer = null;
  var RETRY_DELAYS = [2000, 5000, 10000, 20000];
  var STALL_MS = 12000;         // buffering this long counts as a dropped connection

  // --- small helpers ---
  function store(key, value) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {}
  }
  function load(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
  }
  function posKey(bookId, format) { return 'bookbag.audio.pos.' + bookId + '.' + format; }

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    var ss = (s < 10 ? '0' : '') + s;
    return h ? h + ':' + (m < 10 ? '0' : '') + m + ':' + ss : m + ':' + ss;
  }

  function csrfToken() {
    var meta = document.querySelector('meta[name="csrf-token"]');
    if (meta) return meta.content;
    var input = document.querySelector('input[name="csrf_token"]');
    return input ? input.value : '';
  }

  function scriptRoot() {
    // url_for() output from the server already includes any reverse-proxy
    // prefix; derive it from the track's own src (".../show/<id>/<fmt>/...")
    // so the AJAX endpoints below get the same prefix.
    if (!track || !track.src) return '';
    var i = track.src.indexOf('/show/');
    return i > 0 ? track.src.slice(0, i) : '';
  }

  function emit() {
    document.dispatchEvent(new CustomEvent('audioplayer:state', {
      detail: { bookId: track && track.bookId, format: track && track.format, playing: isPlaying() }
    }));
  }

  function isPlaying() { return !!track && !audio.paused && !audio.ended; }

  // --- progress persistence ---
  function saveLocal() {
    if (!track) return;
    var t = audio.currentTime || 0;
    store(posKey(track.bookId, track.format), { t: t, d: audio.duration || 0, ts: Date.now() });
  }

  function syncServer(useBeacon) {
    if (!track || !isAuth) return;
    var t = audio.ended ? 0 : (audio.currentTime || 0);
    if (Math.abs(t - lastSyncedPos) < 1 && !audio.ended) return;
    lastSyncedPos = t;
    lastSync = Date.now();
    var base = scriptRoot();
    var id = encodeURIComponent(track.bookId);
    var fmt = encodeURIComponent(track.format);
    var token = csrfToken();

    var bm = new FormData();
    bm.append('csrf_token', token);
    bm.append('bookmark', audio.ended ? '' : String(Math.floor(t)));

    var pr = null;
    if (audio.duration && isFinite(audio.duration)) {
      pr = new FormData();
      pr.append('csrf_token', token);
      pr.append('percent', audio.ended ? '100' : String(Math.min(100, (t / audio.duration) * 100).toFixed(2)));
    }

    var bmUrl = base + '/ajax/bookmark/' + id + '/' + fmt;
    var prUrl = base + '/ajax/progress/' + id + '/' + fmt;
    if (useBeacon && navigator.sendBeacon) {
      navigator.sendBeacon(bmUrl, bm);
      if (pr) navigator.sendBeacon(prUrl, pr);
      return;
    }
    var opts = { method: 'POST', keepalive: true, headers: { 'X-CSRFToken': token } };
    // A failed sync (offline, server hiccup) is remembered and resent later:
    // clearing lastSyncedPos stops the "position hasn't moved" check from
    // skipping the next attempt.
    var failed = function() { syncDirty = true; lastSyncedPos = -1; };
    var send = function(url, body) {
      fetch(url, Object.assign({ body: body }, opts))
        .then(function(r) { if (!r.ok) failed(); })
        .catch(failed);
    };
    syncDirty = false;
    send(bmUrl, bm);
    if (pr) send(prUrl, pr);
  }

  // Playing a book counts as opening it, for the "Recently Read" sort.
  // Sent once per book loaded into the player (pausing and resuming
  // doesn't count again).
  function reportOpened() {
    if (openedReported || !track || !isAuth) return;
    openedReported = true;
    var url = scriptRoot() + '/ajax/opened/' + encodeURIComponent(track.bookId);
    fetch(url, { method: 'POST', headers: { 'X-CSRFToken': csrfToken() } }).catch(function() {});
  }

  // --- rendering ---
  function render() {
    var playing = isPlaying();
    root.classList.toggle('ap-playing', playing);
    els.play.setAttribute('aria-label', playing ? els.play.dataset.labelPause : els.play.dataset.labelPlay);
    renderTime();
  }

  function renderTime() {
    var d = audio.duration;
    var t = audio.currentTime || 0;
    var hasDuration = isFinite(d) && d > 0;
    if (!seeking) els.seek.value = hasDuration ? Math.round((t / d) * 1000) : 0;
    var shown = seeking && hasDuration ? (els.seek.value / 1000) * d : t;
    els.elapsed.textContent = fmtTime(shown);
    els.remaining.textContent = hasDuration ? '-' + fmtTime(d - shown) : '-0:00';
    var pct = hasDuration ? (shown / d) * 100 : 0;
    els.miniFill.style.width = pct + '%';
    els.seek.style.setProperty('--ap-progress', pct + '%');
  }

  function renderSpeed() {
    var rate = audio.playbackRate || 1;
    els.speed.textContent = (Math.round(rate * 100) / 100) + '×';
  }

  function showPlayer() {
    if (root.hidden) {
      root.hidden = false;
      document.body.classList.add('has-audio-player', 'audio-player-br');
    }
  }

  function hidePlayer() {
    root.hidden = true;
    document.body.classList.remove('has-audio-player');
    document.body.classList.remove('audio-player-br');
  }

  function setMediaSession() {
    if (!('mediaSession' in navigator) || !track) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title || '',
        artist: track.author || '',
        artwork: track.cover ? [{ src: track.cover, sizes: '512x512' }] : []
      });
    } catch (e) {}
  }

  // --- loading / playback ---
  function loadTrack(t, autoplay) {
    if (track && isPlaying()) { saveLocal(); syncServer(); }
    track = {
      bookId: String(t.bookId),
      format: String(t.format || '').toLowerCase(),
      src: t.src,
      title: t.title || '',
      author: t.author || '',
      cover: t.cover || ''
    };
    store(KEY_CURRENT, track);
    lastSyncedPos = -1;
    syncDirty = false;
    openedReported = false;
    resetRecovery();

    // Resume point: the server's saved position for signed-in users (it's
    // synced on every pause and on page hide, so it's current across
    // devices); the local copy for guests or when the server has none.
    var local = load(posKey(track.bookId, track.format));
    var start = parseFloat(t.position) || 0;
    if ((!isAuth || !start) && local && local.t) start = local.t;
    // Treat "basically finished" as a fresh listen.
    if (local && local.d && start >= local.d - 5) start = 0;
    pendingSeek = start > 0 ? start : null;

    els.title.textContent = track.title;
    els.author.textContent = track.author;
    root.classList.remove('ap-error');
    if (track.cover) {
      els.coverImg.src = track.cover;
      els.coverImg.style.visibility = '';
    } else {
      els.coverImg.removeAttribute('src');
      els.coverImg.style.visibility = 'hidden';
    }

    audio.src = track.src;
    audio.playbackRate = parseFloat(load(KEY_SPEED)) || 1;
    renderSpeed();
    audio.load();
    showPlayer();
    setMediaSession();
    render();
    emit();
    if (autoplay) doPlay();
  }

  function doPlay() {
    wantPlay = true;
    root.classList.add('ap-loading');
    var p = audio.play();
    if (p && p.catch) {
      p.catch(function(err) {
        root.classList.remove('ap-loading');
        // Autoplay without a user gesture (e.g. a ?listen= link after a
        // full page load) can be refused — leave the player ready, paused.
        if (err && err.name !== 'NotAllowedError' && err.name !== 'AbortError') console.error(err);
        render();
        emit();
      });
    }
  }

  function play(t) {
    if (t && (!track || String(t.bookId) !== track.bookId || String(t.format || '').toLowerCase() !== track.format)) {
      loadTrack(t, true);
      return;
    }
    if (!track) return;
    showPlayer();
    if (audio.paused) doPlay();
  }

  function toggle() {
    if (!track) return;
    if (audio.paused) doPlay(); else audio.pause();
  }

  function skip(delta) {
    if (!track) return;
    var d = audio.duration;
    var t = (audio.currentTime || 0) + delta;
    if (isFinite(d)) t = Math.min(t, d - 0.25);
    audio.currentTime = Math.max(0, t);
    renderTime();
  }

  function closePlayer() {
    if (track) {
      audio.pause();
      saveLocal();
      syncServer();
    }
    wantPlay = false;
    resetRecovery();
    audio.removeAttribute('src');
    audio.load();
    track = null;
    store(KEY_CURRENT, null);
    hidePlayer();
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.metadata = null; } catch (e) {}
    }
    emit();
  }

  // --- audio element events ---
  audio.addEventListener('loadedmetadata', function() {
    if (pendingSeek !== null && isFinite(audio.duration)) {
      audio.currentTime = Math.min(pendingSeek, Math.max(0, audio.duration - 1));
    }
    pendingSeek = null;
    recovered();
    renderTime();
  });
  audio.addEventListener('playing', function() {
    root.classList.remove('ap-loading');
    recovered();
    reportOpened(); render(); emit();
  });
  audio.addEventListener('waiting', function() {
    root.classList.add('ap-loading');
    // Buffering that doesn't end is a dropped connection.
    clearTimeout(stallTimer);
    stallTimer = setTimeout(function() {
      if (wantPlay && !audio.paused && !retryTimer) recover();
    }, STALL_MS);
  });
  audio.addEventListener('canplay', function() { root.classList.remove('ap-loading'); clearTimeout(stallTimer); });
  audio.addEventListener('play', function() { render(); emit(); });
  audio.addEventListener('pause', function() {
    // (load() empties the element: readyState 0 isn't a user pause)
    if (!retryTimer && audio.readyState > 0) wantPlay = false;
    clearTimeout(stallTimer);
    root.classList.remove('ap-loading');
    render();
    emit();
    saveLocal();
    syncServer();
  });
  audio.addEventListener('ended', function() {
    wantPlay = false;
    render();
    emit();
    saveLocal();
    syncServer();
  });
  audio.addEventListener('timeupdate', function() {
    renderTime();
    if (!track) return;
    saveLocal();
    if (!audio.paused && Date.now() - lastSync > SYNC_INTERVAL_MS) syncServer();
    if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && isFinite(audio.duration)) {
      try {
        navigator.mediaSession.setPositionState({
          duration: audio.duration, playbackRate: audio.playbackRate, position: Math.min(audio.currentTime, audio.duration)
        });
      } catch (e) {}
    }
  });
  audio.addEventListener('ratechange', renderSpeed);
  audio.addEventListener('error', function() {
    if (!track || !audio.getAttribute('src')) return;
    // A file the browser can't decode won't fix itself; anything else
    // (network drop, server hiccup) is worth another try.
    var code = audio.error && audio.error.code;
    if (code !== 3 && retries < RETRY_DELAYS.length) { recover(); return; }
    failPermanently();
  });

  function failPermanently() {
    clearTimeout(retryTimer);
    retryTimer = null;
    clearTimeout(stallTimer);
    wantPlay = false;
    root.classList.remove('ap-loading', 'ap-reconnecting');
    root.classList.add('ap-error');
    els.author.textContent = root.dataset.errorLabel || "Couldn't load this audio file";
    render();
    emit();
  }

  // --- connection recovery ---
  // When the connection drops (the audio element errors out, or buffering
  // stalls for STALL_MS), reload the file, seek back to where it was and
  // carry on if it was playing: a few tries with growing waits, also
  // retrying at once when the browser reports it's back online. Only after
  // that does the player show its permanent error.
  function recover() {
    if (!track) return;
    clearTimeout(stallTimer);
    if (retries >= RETRY_DELAYS.length) { failPermanently(); return; }
    if (retries === 0) resumePos = audio.currentTime || pendingSeek || resumePos || 0;
    var delay = RETRY_DELAYS[retries];
    retries++;
    saveLocal();
    root.classList.add('ap-loading', 'ap-reconnecting');
    root.classList.remove('ap-error');
    els.author.textContent = root.dataset.reconnectLabel || 'Reconnecting\u2026';
    clearTimeout(retryTimer);
    retryTimer = setTimeout(retryNow, delay);
  }

  function retryNow() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (!track) return;
    pendingSeek = resumePos > 0 ? resumePos : null;
    audio.src = track.src;
    audio.load();
    if (wantPlay) doPlay();
  }

  // Back to normal: forget the failed attempts, restore the author line.
  function recovered() {
    if (!retries && !root.classList.contains('ap-reconnecting')) return;
    retries = 0;
    resumePos = 0;
    root.classList.remove('ap-reconnecting', 'ap-error');
    if (track) els.author.textContent = track.author;
  }

  function resetRecovery() {
    clearTimeout(retryTimer);
    clearTimeout(stallTimer);
    retryTimer = null;
    retries = 0;
    resumePos = 0;
    root.classList.remove('ap-reconnecting');
  }

  window.addEventListener('online', function() {
    if (retryTimer) retryNow();            // don't wait out the delay
    if (syncDirty) syncServer();           // resend a missed position
  });

  // Save on the way out (tab close, full page navigation, mobile app switch).
  window.addEventListener('pagehide', function() { saveLocal(); syncServer(true); });
  document.addEventListener('visibilitychange', function() {
    if (document.visibilityState === 'hidden') { saveLocal(); syncServer(true); }
  });

  // --- controls ---
  els.play.addEventListener('click', toggle);
  els.back.addEventListener('click', function() { skip(-15); });
  els.forward.addEventListener('click', function() { skip(30); });
  els.close.addEventListener('click', closePlayer);

  els.speed.addEventListener('click', function() {
    var cur = audio.playbackRate || 1;
    var i = SPEEDS.indexOf(cur);
    var next = SPEEDS[(i + 1) % SPEEDS.length];
    audio.playbackRate = next;
    store(KEY_SPEED, next);
  });

  els.seek.addEventListener('input', function() { seeking = true; renderTime(); });
  els.seek.addEventListener('change', function() {
    seeking = false;
    if (isFinite(audio.duration)) audio.currentTime = (els.seek.value / 1000) * audio.duration;
    renderTime();
  });

  // Expanding/minimizing animates the card's size between the two layouts
  // (it's anchored bottom-right, so it grows up and to the left) while the
  // contents fade in. The layouts themselves differ too much to transition
  // with CSS alone, so the size is measured before and after and animated.
  var sizeAnim = null;
  function animateResize(change, fromRect) {
    var canAnimate = root.animate && !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (sizeAnim) { sizeAnim.cancel(); sizeAnim = null; }
    if (!canAnimate || root.hidden) { change(); return; }
    var from = fromRect || root.getBoundingClientRect();
    change();
    var to = root.getBoundingClientRect();
    if (Math.abs(from.width - to.width) < 1 && Math.abs(from.height - to.height) < 1) return;
    var opts = { duration: 260, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' };
    // Position as well as size: on phones the expanded player fills the
    // screen (a different top/left), not just a bigger card in the corner.
    var box = function(r) {
      return { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px',
               right: 'auto', bottom: 'auto' };
    };
    sizeAnim = root.animate([box(from), box(to)], opts);
    var done = function() { sizeAnim = null; };
    sizeAnim.onfinish = done;
    sizeAnim.oncancel = done;
    root.querySelectorAll('.ap-cover, .ap-info, .ap-controls, .ap-window-btns, .ap-timeline').forEach(function(el) {
      el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, delay: 60, easing: 'ease-out', fill: 'backwards' });
    });
  }

  function setExpanded(expanded, fromRect) {
    animateResize(function() { applyExpanded(expanded); }, fromRect);
  }

  // On phones the expanded player covers the page; leave only as much
  // margin on the left as the book covers need, so none peek out beside it.
  function fitLeftEdge(expanded) {
    root.style.removeProperty('--ap-left');
    if (!expanded || !window.matchMedia('(max-width: 700px)').matches) return;
    var left = 10;
    document.querySelectorAll('.books-grid .book-cover, .discover-card').forEach(function(c) {
      var r = c.getBoundingClientRect();
      if (r.width && r.bottom > 0 && r.top < window.innerHeight && r.left >= 0 && r.left < left) left = r.left;
    });
    root.style.setProperty('--ap-left', Math.floor(left) + 'px');
  }

  function applyExpanded(expanded) {
    fitLeftEdge(expanded);
    root.classList.toggle('ap-expanded', expanded);
    els.expand.setAttribute('aria-label', expanded ? els.expand.dataset.labelCollapse : els.expand.dataset.labelExpand);
    els.coverBtn.setAttribute('aria-label', expanded ? els.expand.dataset.labelCollapse : els.expand.dataset.labelExpand);
    store(KEY_EXPANDED, expanded);
  }
  els.expand.addEventListener('click', function() { setExpanded(!root.classList.contains('ap-expanded')); });
  els.coverBtn.addEventListener('click', function() {
    setExpanded(!root.classList.contains('ap-expanded'));
  });

  // Clicking the player anywhere but a control toggles it: expands the
  // compact bar, minimizes the expanded card. (The title is a control only
  // when expanded.) A drag that starts on a control (the seek bar) and ends
  // elsewhere doesn't count.
  // On phones, swipe up on the compact bar to expand it, swipe down on the
  // expanded player to minimize it (the handle at its top hints at this).
  // The player grows / shrinks with your finger while dragging: its box is
  // interpolated between the compact and expanded rectangles, then on
  // release it either finishes the trip or springs back.
  var swipe = null;
  var swiped = false;
  var contentSel = '.ap-cover, .ap-info, .ap-controls, .ap-window-btns, .ap-timeline';
  function boxOf(r) {
    return { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' };
  }
  function lerpBox(a, b, p) {
    var m = function(k) { return a[k] + (b[k] - a[k]) * p; };
    return { left: m('left') + 'px', top: m('top') + 'px', width: m('width') + 'px', height: m('height') + 'px' };
  }
  function setInlineBox(box) {
    root.style.left = box.left; root.style.top = box.top;
    root.style.width = box.width; root.style.height = box.height;
    root.style.right = 'auto'; root.style.bottom = 'auto';
  }
  function clearInlineBox() {
    ['left', 'top', 'width', 'height', 'right', 'bottom', 'transition', 'borderRadius'].forEach(function(k) { root.style[k] = ''; });
    root.querySelectorAll(contentSel).forEach(function(el) { el.style.opacity = ''; });
  }
  function startDrag(s) {
    var wasExpanded = s.expanded;
    var from = root.getBoundingClientRect();
    from = { left: from.left, top: from.top, width: from.width, height: from.height };
    if (wasExpanded) root.classList.remove('ap-expanded'); else { fitLeftEdge(true); root.classList.add('ap-expanded'); }
    var to = root.getBoundingClientRect();
    to = { left: to.left, top: to.top, width: to.width, height: to.height };
    // Content is laid out in the expanded state throughout the drag.
    if (wasExpanded) { fitLeftEdge(true); root.classList.add('ap-expanded'); }
    s.from = from; s.to = to;
    s.dist = Math.max(80, Math.abs(from.top - to.top));
    root.style.transition = 'none';
    setInlineBox(boxOf(from));
    s.active = true;
  }
  function dragProgress(s, e) {
    var dy = e.clientY - s.y;
    var p = (s.expanded ? dy : -dy) / s.dist;
    return Math.max(0, Math.min(1, p));
  }
  function paintDrag(s, p) {
    setInlineBox(lerpBox(s.from, s.to, p));
    var o = s.expanded ? 1 - p : p;
    root.querySelectorAll(contentSel).forEach(function(el) { el.style.opacity = o; });
  }
  function finishDrag(s, commit) {
    var cur = root.getBoundingClientRect();
    cur = { left: cur.left, top: cur.top, width: cur.width, height: cur.height };
    var target = commit ? s.to : s.from;
    var finalExpanded = commit ? !s.expanded : s.expanded;
    var fades = [];
    var done = function() {
      sizeAnim = null;
      applyExpanded(finalExpanded);
      clearInlineBox();
      // The fades use fill: forwards, which would otherwise pin the
      // content's opacity (to 0 after minimizing) forever.
      fades.forEach(function(f) { f.cancel(); });
    };
    if (!root.animate) { done(); return; }
    var anim = root.animate([boxOf(cur), boxOf(target)], { duration: 220, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'forwards' });
    sizeAnim = anim;
    anim.onfinish = function() { done(); anim.cancel(); };
    anim.oncancel = function() { if (sizeAnim === anim) sizeAnim = null; };
    // Content ends at the opacity it should have in the final state.
    root.querySelectorAll(contentSel).forEach(function(el) {
      var end = (commit ? !s.expanded : s.expanded) ? 1 : 0;
      fades.push(el.animate([{ opacity: el.style.opacity || 1 }, { opacity: end }], { duration: 220, fill: 'forwards' }));
    });
  }
  root.addEventListener('pointerdown', function(e) {
    if (e.pointerType === 'mouse') return;
    if (e.target.closest('input, select, a, .ap-speed, #ap-close')) { swipe = null; return; }
    if (sizeAnim) { sizeAnim.cancel(); sizeAnim = null; }
    swipe = { x: e.clientX, y: e.clientY, id: e.pointerId, active: false,
              expanded: root.classList.contains('ap-expanded'), t: Date.now(), p: 0 };
  });
  root.addEventListener('pointermove', function(e) {
    var s = swipe;
    if (!s || e.pointerId !== s.id) return;
    var dx = e.clientX - s.x;
    var dy = e.clientY - s.y;
    if (!s.active) {
      var towards = s.expanded ? dy > 8 : dy < -8;
      if (!towards || Math.abs(dy) < Math.abs(dx) * 1.2) return;
      startDrag(s);
      try { root.setPointerCapture(e.pointerId); } catch (err) {}
    }
    s.p = dragProgress(s, e);
    paintDrag(s, s.p);
  });
  function endSwipe(e) {
    var s = swipe;
    swipe = null;
    if (!s || !s.active || e.pointerId !== s.id) return;
    var speed = (s.p * s.dist) / Math.max(1, Date.now() - s.t);
    // Touch drags normally don't produce a click; if one does, swallow it,
    // but only briefly so the next real tap still works.
    swiped = true;
    setTimeout(function() { swiped = false; }, 400);
    finishDrag(s, s.p > 0.35 || (s.p > 0.1 && speed > 0.5));
  }
  root.addEventListener('pointerup', endSwipe);
  root.addEventListener('pointercancel', function(e) {
    var s = swipe;
    swipe = null;
    if (s && s.active) finishDrag(s, false);
  });
  // The tap that ends a swipe shouldn't also toggle the player back.
  root.addEventListener('click', function(e) {
    if (!swiped) return;
    swiped = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);

  var pressedControl = false;
  function controlAt(target) {
    var control = target.closest('button, input, select, a');
    return control && !(control === els.title && !root.classList.contains('ap-expanded'));
  }
  root.addEventListener('pointerdown', function(e) { pressedControl = !!controlAt(e.target); });
  root.addEventListener('click', function(e) {
    if (controlAt(e.target) || pressedControl) { pressedControl = false; return; }
    setExpanded(!root.classList.contains('ap-expanded'));
  });

  // The title shows the book in the library, as if its cover was clicked
  // in the books grid. If the cover isn't there (a filter hides it, or it's
  // further down than has loaded) the popover opens on its own instead.
  els.title.addEventListener('click', function(e) {
    // Compact bar: the title is just part of the bar; the click bubbles up
    // and expands the player.
    if (!root.classList.contains('ap-expanded')) return;
    e.stopPropagation();
    if (!track || !window.BookPopover) return;
    var id = String(track.bookId);
    var find = function() {
      return document.querySelector('.books-grid .book-cover[data-book-id="' + id + '"]');
    };
    var fallback = function() { window.BookPopover.open(id); };
    var show = function(cover) {
      if (!window.BookPopover.isOpenFor(cover)) cover.click();
    };
    var onBooks = !!document.querySelector('.books-grid') && !document.body.classList.contains('advsearch');
    var cover = find();
    if (cover) { show(cover); return; }
    if (onBooks || typeof window.navigateToBooks !== 'function') { fallback(); return; }
    window.navigateToBooks();
    var tries = 0;
    var timer = setInterval(function() {
      var c = find();
      if (c) { clearInterval(timer); show(c); }
      else if (++tries > 40) { clearInterval(timer); fallback(); }
    }, 100);
  });

  if ('mediaSession' in navigator) {
    var ms = navigator.mediaSession;
    var handlers = {
      play: function() { play(); },
      pause: function() { audio.pause(); },
      stop: closePlayer,
      seekbackward: function(d) { skip(-((d && d.seekOffset) || 15)); },
      seekforward: function(d) { skip((d && d.seekOffset) || 30); },
      // Car / headset "previous" and "next" buttons skip the audio instead.
      previoustrack: function() { skip(-15); },
      nexttrack: function() { skip(30); },
      seekto: function(d) { if (d && isFinite(d.seekTime)) audio.currentTime = d.seekTime; }
    };
    Object.keys(handlers).forEach(function(action) {
      try { ms.setActionHandler(action, handlers[action]); } catch (e) {}
    });
  }

  // The player used to be draggable between corners; forget any saved one.
  store('bookbag.audio.corner', null);

  // --- restore after a full page load (paused, at the saved position) ---
  // (Phones always start minimized.)
  if (load(KEY_EXPANDED) && !(window.matchMedia && window.matchMedia('(max-width: 700px)').matches)) root.classList.add('ap-expanded');
  var saved = load(KEY_CURRENT);
  if (saved && saved.src && saved.bookId) {
    loadTrack(saved, false);
  }

  window.AudioPlayer = {
    play: play,
    toggle: toggle,
    isPlaying: isPlaying,
    isCurrent: function(bookId, format) {
      if (!track || String(bookId) !== track.bookId) return false;
      return !format || String(format).toLowerCase() === track.format;
    },
    close: closePlayer
  };
})();
