// Floating audiobook player.
//
// One global instance (markup in layout.html, outside the AJAX-swapped
// content area) so playback keeps going while the user moves between
// Books/Discover, opens settings, etc. It floats above the app like a
// mobile picture-in-picture video: a compact bar by default, expandable to
// a larger card, and draggable to any corner of the screen (it snaps to
// the nearest one on release).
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
  var KEY_CORNER = 'bookbag.audio.corner';
  var KEY_EXPANDED = 'bookbag.audio.expanded';
  var SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75];
  var SYNC_INTERVAL_MS = 15000;

  var isAuth = root.dataset.auth === '1';
  var track = null;
  var pendingSeek = null;
  var seeking = false;
  var lastSync = 0;
  var lastSyncedPos = -1;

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
    fetch(bmUrl, Object.assign({ body: bm }, opts)).catch(function() {});
    if (pr) fetch(prUrl, Object.assign({ body: pr }, opts)).catch(function() {});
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
      document.body.classList.add('has-audio-player');
      applyCorner(load(KEY_CORNER) || 'br');
    }
  }

  function hidePlayer() {
    root.hidden = true;
    document.body.classList.remove('has-audio-player');
    document.body.classList.remove('audio-player-br', 'audio-player-bl', 'audio-player-tr', 'audio-player-tl');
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
    renderTime();
  });
  audio.addEventListener('playing', function() { root.classList.remove('ap-loading'); render(); emit(); });
  audio.addEventListener('waiting', function() { root.classList.add('ap-loading'); });
  audio.addEventListener('canplay', function() { root.classList.remove('ap-loading'); });
  audio.addEventListener('play', function() { render(); emit(); });
  audio.addEventListener('pause', function() {
    root.classList.remove('ap-loading');
    render();
    emit();
    saveLocal();
    syncServer();
  });
  audio.addEventListener('ended', function() {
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
    root.classList.remove('ap-loading');
    root.classList.add('ap-error');
    els.author.textContent = root.dataset.errorLabel || "Couldn't load this audio file";
    render();
    emit();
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

  function setExpanded(expanded) {
    root.classList.toggle('ap-expanded', expanded);
    els.expand.setAttribute('aria-label', expanded ? els.expand.dataset.labelCollapse : els.expand.dataset.labelExpand);
    els.coverBtn.setAttribute('aria-label', expanded ? els.expand.dataset.labelCollapse : els.expand.dataset.labelExpand);
    store(KEY_EXPANDED, expanded);
    // Re-clamp: the expanded card is taller and may need to move off-screen edges.
    applyCorner(root.dataset.corner || 'br');
  }
  els.expand.addEventListener('click', function() { setExpanded(!root.classList.contains('ap-expanded')); });
  els.coverBtn.addEventListener('click', function() {
    if (dragMoved) return;
    setExpanded(!root.classList.contains('ap-expanded'));
  });

  els.title.addEventListener('click', function() {
    if (dragMoved || !track || !window.BookPopover) return;
    window.BookPopover.open(track.bookId);
  });

  if ('mediaSession' in navigator) {
    var ms = navigator.mediaSession;
    var handlers = {
      play: function() { play(); },
      pause: function() { audio.pause(); },
      stop: closePlayer,
      seekbackward: function(d) { skip(-((d && d.seekOffset) || 15)); },
      seekforward: function(d) { skip((d && d.seekOffset) || 30); },
      seekto: function(d) { if (d && isFinite(d.seekTime)) audio.currentTime = d.seekTime; }
    };
    Object.keys(handlers).forEach(function(action) {
      try { ms.setActionHandler(action, handlers[action]); } catch (e) {}
    });
  }

  // --- floating / dragging ---
  // The player is anchored to one of four corners (a CSS class each). While
  // dragging it follows the pointer via transform; on release it snaps to
  // whichever corner is nearest the drop point.
  var CORNERS = ['br', 'bl', 'tr', 'tl'];
  function applyCorner(corner) {
    if (CORNERS.indexOf(corner) === -1) corner = 'br';
    CORNERS.forEach(function(c) {
      root.classList.toggle('ap-corner-' + c, c === corner);
      document.body.classList.toggle('audio-player-' + c, c === corner && !root.hidden);
    });
    root.dataset.corner = corner;
  }

  var drag = null;
  var dragMoved = false;
  root.addEventListener('pointerdown', function(e) {
    if (e.button !== 0) return;
    // Controls stay clickable; the cover and title are tap targets but can
    // also start a drag (tap vs. drag is decided by the move threshold).
    if (e.target.closest('input, .ap-btn, .ap-speed')) return;
    var rect = root.getBoundingClientRect();
    drag = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top, w: rect.width, h: rect.height, id: e.pointerId };
    dragMoved = false;
  });
  root.addEventListener('pointermove', function(e) {
    if (!drag || e.pointerId !== drag.id) return;
    var dx = e.clientX - drag.x;
    var dy = e.clientY - drag.y;
    if (!dragMoved && Math.abs(dx) + Math.abs(dy) < 6) return;
    if (!dragMoved) {
      dragMoved = true;
      root.classList.add('ap-dragging');
      try { root.setPointerCapture(e.pointerId); } catch (err) {}
    }
    e.preventDefault();
    root.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
  });
  function endDrag(e) {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    if (dragMoved) {
      var dx = e ? e.clientX - drag.x : 0;
      var dy = e ? e.clientY - drag.y : 0;
      var cx = drag.left + dx + drag.w / 2;
      var cy = drag.top + dy + drag.h / 2;
      var corner = (cy < window.innerHeight / 2 ? 't' : 'b') + (cx < window.innerWidth / 2 ? 'l' : 'r');
      // FLIP: snap to the new corner, then animate from where it was dropped.
      var before = root.getBoundingClientRect();
      root.classList.remove('ap-dragging');
      root.style.transform = '';
      applyCorner(corner);
      store(KEY_CORNER, corner);
      var after = root.getBoundingClientRect();
      root.style.transition = 'none';
      root.style.transform = 'translate(' + (before.left - after.left) + 'px,' + (before.top - after.top) + 'px)';
      void root.offsetWidth;
      root.style.transition = '';
      root.style.transform = '';
      // Swallow the click that follows a drag so it doesn't toggle/expand.
      setTimeout(function() { dragMoved = false; }, 0);
    }
    drag = null;
  }
  root.addEventListener('pointerup', endDrag);
  root.addEventListener('pointercancel', endDrag);

  // --- restore after a full page load (paused, at the saved position) ---
  if (load(KEY_EXPANDED)) root.classList.add('ap-expanded');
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
