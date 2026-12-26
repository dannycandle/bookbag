// Book popover — the app's single book-details UI (it replaced the old
// standalone details page).
//
// One global shell (#book-popover in layout.html) shared by every page. Its
// body is fetched from /book/<id> (show_book only answers XHR requests with
// the detail.html fragment; plain page loads redirect to /books?book=<id>,
// which this script turns back into an open popover).
//
// Three presentations, picked per open:
//   anchored — desktop grid: beside the clicked cover, arrow pointing at it
//   center   — desktop with no on-screen cover (list view, links, ?book=)
//   sheet    — mobile: bottom sheet, swipe the grabber down to dismiss
//
// Public API (window.BookPopover):
//   open(bookId, {anchor, listen, preview: {title, author}})
//   close()
//   isOpenFor(anchorEl)
(function() {
  var popover = document.getElementById('book-popover');
  var content = document.getElementById('book-popover-content');
  var overlay = document.getElementById('popover-overlay');
  if (!popover || !content || !overlay || window.BookPopover) return;

  var arrow = document.getElementById('book-popover-arrow');
  var closeBtn = document.getElementById('popover-close');
  var AUDIO_FORMATS = ['mp3', 'mp4', 'ogg', 'opus', 'wav', 'flac', 'm4a', 'm4b'];
  var GAP = 12;
  var EDGE = 8;

  var state = {
    open: false,
    bookId: null,
    anchor: null,
    coverFrom: null,
    side: null,
    mode: null,
    requestId: 0,
    panelCleanup: null,
    lockedScrollers: []
  };

  var closer = window.Popovers
    ? window.Popovers.register(function() { close(); }, popover)
    : null;

  // url_for('web.show_book', book_id=0) rendered into the shell by the
  // server would be nicer, but the books-nav button's URL already carries
  // any reverse-proxy prefix: ".../books" -> "...".
  function appRoot() {
    var nav = document.getElementById('nav-books');
    var url = nav && nav.dataset.booksUrl;
    if (url) return url.replace(/\/books\/?$/, '');
    return '';
  }

  function detailUrl(bookId) { return appRoot() + '/book/' + encodeURIComponent(bookId); }

  function csrfToken() {
    var input = content.querySelector('input[name="csrf_token"]');
    if (input) return input.value;
    var meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.content : '';
  }

  function showToast(message, category) {
    var container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      document.querySelector('.app-wrapper').appendChild(container);
    }
    var toast = document.createElement('div');
    toast.className = 'toast toast-' + (category === 'danger' ? 'error' : (category || 'success'));
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(function() {
      toast.classList.add('toast-hiding');
      toast.addEventListener('animationend', function() { toast.remove(); });
    }, 3000);
  }

  // --- presentation ---
  function pickMode(anchor) {
    if (window.innerWidth <= 700) return 'sheet';
    if (anchor && anchor.isConnected && !anchor.closest('.view-list')) {
      var r = anchor.getBoundingClientRect();
      if (r.width && r.bottom > 0 && r.top < window.innerHeight) return 'anchored';
    }
    return 'center';
  }

  function lockScroll() {
    state.lockedScrollers = [];
    document.querySelectorAll('.main-content, .main-content-wrapper').forEach(function(el) {
      state.lockedScrollers.push([el, el.style.overflowY]);
      el.style.overflowY = 'hidden';
    });
  }

  function unlockScroll() {
    state.lockedScrollers.forEach(function(pair) { pair[0].style.overflowY = pair[1]; });
    state.lockedScrollers = [];
  }

  // --- Enlarged cover (anchored mode) ---
  // Clicking a cover in the grid makes that cover itself grow so it's
  // easier to look at: an enlarged copy floats above the grid (outside the
  // scroll container, so nothing clips it) and the popover sits beside it.
  // On close it shrinks back onto the original.
  var ZOOM_MS = 220;
  var scrimTimer = null;

  function coverVisual(anchor) {
    var img = anchor.querySelector('img');
    if (img && img.style.display !== 'none' && img.naturalWidth) return img;
    return anchor.querySelector('.book-cover-fallback') || img;
  }

  // The enlarged size: exactly `span` covers wide (two, or three when the
  // covers are small: see gridMetrics) so it fully hides the neighbours it
  // grows over, and in a grid as many rows tall for the same reason.
  // Measured from the live layout, so it follows the cover-size slider.
  // Outside a grid (Discover's single-row strips) the height just keeps the
  // cover's proportions.
  function zoomSize(anchor, rect, span) {
    var container = anchor.parentElement;
    var cs = container ? getComputedStyle(container) : null;
    var colGap = cs ? parseFloat(cs.columnGap) || 0 : 0;
    var rowGap = cs ? parseFloat(cs.rowGap) || 0 : 0;
    var card = anchor.getBoundingClientRect();
    var more = (span || 2) - 1;
    var w = rect.width + more * (card.width + colGap);
    var h = (cs && cs.display.indexOf('grid') !== -1)
      ? rect.height + more * (card.height + rowGap)
      : w * rect.height / rect.width;
    return { width: w, height: h };
  }

  // Where the enlarged cover goes. It grows from a corner, not the center:
  //  - horizontally, the edge facing the popover stays put and the cover
  //    grows away from it (so the popover doesn't have to move) — unless
  //    there's no room that way (cover near the screen edge), in which case
  //    it grows toward the popover and the popover shifts over;
  //  - vertically, the top edge stays put and it grows down, or near the
  //    bottom of the screen the bottom edge stays put and it grows up.
  // If the full size can't fit on screen it's scaled down to fit.
  function zoomTarget(rect, size, pw, b) {
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var minLeft = b.minLeft;
    var maxRight = b.maxRight;
    var GAP = b.gap;

    // Popover side: right of the cover if it fits there, else left.
    var popRight;
    if (rect.right + GAP + pw <= maxRight) popRight = true;
    else if (rect.left - GAP - pw >= minLeft) popRight = false;
    else popRight = rect.left + rect.width / 2 < vw / 2;

    // Widest each growth direction allows, popover included.
    var awayMax, towardMax;
    if (popRight) {
      awayMax = rect.right - minLeft;                    // right edge fixed
      towardMax = maxRight - GAP - pw - rect.left;       // left edge fixed
    } else {
      awayMax = maxRight - rect.left;                    // left edge fixed
      towardMax = rect.right - GAP - pw - minLeft;       // right edge fixed
    }
    var growAway = awayMax >= size.width || awayMax >= towardMax;

    // Shrink proportionally only if the full size doesn't fit.
    var k = Math.min(1, (growAway ? awayMax : towardMax) / size.width, (vh - EDGE - b.topLimit) / size.height);
    var w = Math.max(rect.width, size.width * k);
    var h = Math.max(rect.height, size.height * k);

    var fixedLeftEdge = popRight ? !growAway : growAway;
    var left = fixedLeftEdge ? rect.left : rect.right - w;

    var top;
    if (rect.top + h <= vh - EDGE) top = rect.top;                 // grow down
    else if (rect.bottom - h >= b.topLimit) top = rect.bottom - h; // grow up
    else top = Math.max(b.topLimit, Math.min(rect.top, vh - EDGE - h));

    return { left: left, top: top, width: w, height: h, right: left + w, popRight: popRight };
  }

  // Nothing (popover or enlarged cover) goes above the bottom edge of the
  // books page's action bar.
  function topLimit() {
    var bar = document.querySelector('.app-wrapper > .main-content-area > .action-bar');
    var r = bar && bar.getBoundingClientRect();
    return r && r.height ? Math.max(EDGE, r.bottom) : EDGE;
  }

  // In the books grid the popover is snapped to whole grid cells (whole
  // columns wide, whole rows tall, edges in the gaps), so it never covers
  // part of a cover and leaves a sliver of it showing. Null elsewhere
  // (list view, Discover's single-row strips).
  function gridMetrics(anchor) {
    var grid = anchor && anchor.parentElement;
    if (!grid || !grid.classList.contains('books-grid') || grid.classList.contains('view-list')) return null;
    var cs = getComputedStyle(grid);
    if (cs.display.indexOf('grid') === -1) return null;
    var card = anchor.getBoundingClientRect();
    if (!card.width || !card.height) return null;
    var gr = grid.getBoundingClientRect();
    var colGap = parseFloat(cs.columnGap) || 0;
    var rowGap = parseFloat(cs.rowGap) || 0;
    var left = gr.left + (parseFloat(cs.paddingLeft) || 0);
    var right = gr.right - (parseFloat(cs.paddingRight) || 0);
    var pitchX = card.width + colGap;
    var pitchY = card.height + rowGap;
    var cols = Math.max(1, Math.round((right - left + colGap) / pitchX));
    // Popover width: the whole number of columns closest to its usual
    // 440px, at least 320px, leaving room for the enlarged cover's columns.
    var widthBeside = function(span) {
      var best = null;
      for (var n = 1; n <= Math.max(1, cols - span); n++) {
        var w = n * pitchX - colGap;
        if (w > 640 && best) break;
        if (w >= 320 && (!best || Math.abs(w - 440) < Math.abs(best - 440))) best = w;
      }
      return best;
    };
    // The enlarged cover is two covers square, or three when the covers are
    // small enough that two would look lost: when three rows fit in 85% of
    // the height below the action bar (so two would fill under about 57%)
    // and the popover still fits beside three columns.
    var room = window.innerHeight - EDGE - topLimit();
    var span = (3 * pitchY - rowGap <= room * 0.85 && widthBeside(3)) ? 3 : 2;
    var best = widthBeside(span);
    if (!best) return null;
    return {
      card: card, colGap: colGap, rowGap: rowGap,
      pitchY: pitchY, span: span,
      left: Math.max(EDGE, left), right: Math.min(window.innerWidth - EDGE, right),
      width: best
    };
  }

  function bounds(g) {
    return g
      ? { minLeft: g.left, maxRight: g.right, gap: g.colGap, topLimit: topLimit() }
      : { minLeft: EDGE, maxRight: window.innerWidth - EDGE, gap: GAP, topLimit: topLimit() };
  }

  function zoomIn() {
    var anchor = state.anchor;
    var visual = anchor && coverVisual(anchor);
    if (!visual) return;
    var rect = visual.getBoundingClientRect();
    var cs = getComputedStyle(visual);

    var el = document.createElement('div');
    el.className = 'bp-zoom-cover';
    el.style.borderRadius = cs.borderRadius;
    var copy = visual.cloneNode(true);
    copy.removeAttribute('loading');
    copy.removeAttribute('onerror');
    copy.removeAttribute('style');
    if (copy.tagName === 'IMG') {
      copy.removeAttribute('srcset');
      copy.src = visual.currentSrc || visual.src;
      // Swap in the full-size cover once it's loaded (the grid often shows
      // a smaller srcset candidate).
      var full = visual.getAttribute('src');
      if (full && full !== copy.src) {
        var pre = new Image();
        pre.onload = function() {
          if (state.zoom && state.zoom.copy === copy && !state.zoom.preview) copy.src = full;
        };
        pre.src = full;
      }
    }
    el.appendChild(copy);
    el.addEventListener('click', function(e) {
      e.stopPropagation();
      close();
    });
    document.querySelector('.app-wrapper').appendChild(el);
    anchor.classList.add('bp-zoom-source');
    state.zoom = { el: el, copy: copy, anchor: anchor, visual: visual, preview: null, target: null };
    layoutZoom(true);
  }

  function setBox(el, r) {
    el.style.left = r.left + 'px';
    el.style.top = r.top + 'px';
    el.style.width = r.width + 'px';
    el.style.height = r.height + 'px';
  }

  // The box itself grows (not a uniform scale): a square block of the
  // grid isn't quite the cover's proportions, and the image fills the box
  // with object-fit: cover instead of stretching.
  function layoutZoom(animate) {
    var z = state.zoom;
    if (!z) return;
    var rect = z.visual.getBoundingClientRect();
    z.rect = rect;
    var g = gridMetrics(z.anchor);
    var t = zoomTarget(rect, zoomSize(z.anchor, rect, g ? g.span : 2), g ? g.width : (popover.offsetWidth || 440), bounds(g));
    z.target = t;
    if (animate) {
      z.el.style.transition = 'none';
      setBox(z.el, rect);
      void z.el.offsetWidth; // start from the original size
      z.el.style.transition = '';
    } else {
      z.el.style.transition = 'none';
    }
    setBox(z.el, t);
  }

  function zoomOut() {
    var z = state.zoom;
    if (!z) return;
    state.zoom = null;
    var finish = function() {
      z.el.remove();
      z.anchor.classList.remove('bp-zoom-source');
    };
    z.el.style.pointerEvents = 'none';
    z.el.style.transition = '';
    if (!z.anchor.isConnected) {
      z.el.style.opacity = '0';
    } else {
      setBox(z.el, z.visual.getBoundingClientRect());
    }
    setTimeout(finish, ZOOM_MS);
  }

  // Temporarily show another image on the enlarged cover (the editor's
  // cover-upload preview); null restores the real cover.
  function previewZoomCover(src) {
    var side = state.side;
    if (side) {
      if (src) {
        side.preview = src;
        side.failed = false;
        side.img.src = src;
      } else if (side.preview) {
        side.preview = null;
        if (side.src) side.img.src = side.src;
      }
    }
    var z = state.zoom;
    if (!z || z.copy.tagName !== 'IMG') return;
    if (src) {
      if (!z.preview) z.preview = z.copy.src;
      z.copy.src = src;
    } else if (z.preview) {
      z.copy.src = z.preview;
      z.preview = null;
    }
  }

  // --- Cover beside the centered popover ---
  // Opened from the list view (or the upload list, the audio player...) the
  // popover is centered with no grid cover to grow, so the cover is shown
  // to its left instead, the pair centered together. It appears straight
  // away from the clicked row's thumbnail when there is one, else once the
  // panel has loaded, and switches to the full-size image when it can.
  // Left out when the window is too narrow for both.
  var SIDE_W = 260;
  var SIDE_GAP = 16;
  var SIDE_MIN = 140;

  function sideSource() {
    var panel = content.querySelector('.bp:not(.bp-skeleton)');
    var full = panel && panel.dataset.coverUrl;
    var from = state.coverFrom && state.coverFrom.querySelector('img');
    var thumb = from && from.style.display !== 'none' && from.complete && from.naturalWidth
      ? (from.currentSrc || from.src) : null;
    return { thumb: thumb, full: full };
  }

  function layoutSideCover() {
    var src = sideSource();
    var side = state.side;
    if (!side && !src.thumb && !src.full) return;
    if (!side) {
      var el = document.createElement('div');
      el.className = 'bp-side-cover';
      var pic = document.createElement('img');
      pic.alt = '';
      // Its proportions are known once it loads; a missing cover hides it.
      pic.addEventListener('load', function() { if (state.side && state.side.img === pic) position(); });
      pic.addEventListener('error', function() {
        if (!state.side || state.side.img !== pic) return;
        state.side.failed = true;
        position();
      });
      el.appendChild(pic);
      el.addEventListener('click', function(e) {
        e.stopPropagation();
        close();
      });
      document.querySelector('.app-wrapper').appendChild(el);
      side = state.side = { el: el, img: pic, src: null, preview: null, failed: false };
    }
    // Thumbnail first, full size once it's loaded (no blank flash).
    if (!side.preview) {
      if (!side.src && (src.thumb || src.full)) {
        side.src = src.thumb || src.full;
        side.img.src = side.src;
      }
      if (src.full && side.src !== src.full && !side.loadingFull) {
        side.loadingFull = true;
        var pre = new Image();
        pre.onload = function() {
          if (state.side !== side || side.preview) return;
          side.src = src.full;
          side.failed = false;
          side.img.src = src.full;
        };
        pre.src = src.full;
      }
    }

    var img = side.img;
    var aspect = img.naturalWidth ? img.naturalHeight / img.naturalWidth : 1.5;
    aspect = Math.max(1, Math.min(1.8, aspect));
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var pw = popover.offsetWidth;
    var w = Math.floor(Math.min(SIDE_W, vw - 32 - pw - SIDE_GAP, (vh - 48) / aspect));
    if (side.failed || w < SIDE_MIN) {
      side.el.style.display = 'none';
      popover.style.left = '';
      return;
    }
    var h = w * aspect;
    var shift = (w + SIDE_GAP) / 2;
    popover.style.left = 'calc(50% + ' + shift + 'px)';
    side.el.style.display = '';
    setBox(side.el, {
      left: vw / 2 + shift - pw / 2 - SIDE_GAP - w,
      top: (vh - h) / 2,
      width: w,
      height: h
    });
  }

  function removeSideCover() {
    var side = state.side;
    if (!side) return;
    state.side = null;
    side.el.style.pointerEvents = 'none';
    side.el.classList.add('leaving');
    setTimeout(function() { side.el.remove(); }, ZOOM_MS);
  }

  // --- Description sizing (anchored grid popover) ---
  // The popover is snapped to whole rows (at least the enlarged cover's
  // height: two or three), so there's usually room to spare; the description
  // grows into it, in whole lines, before any is left over (which is then
  // split above and below the content: .bp-snapped centers it).
  function descParts() {
    var desc = content.querySelector('#book-description');
    var toggle = content.querySelector('#description-toggle');
    return desc && toggle ? { desc: desc, toggle: toggle } : null;
  }

  // Back to the plain five-line state, unless the reader expanded it.
  function resetDescription(d) {
    d.desc.style.maxHeight = '';
    if (d.desc.classList.contains('expanded') || !d.desc.offsetParent) return;
    d.desc.classList.add('truncated');
    var clipped = d.desc.scrollHeight > d.desc.clientHeight + 2;
    d.desc.classList.toggle('truncated', clipped);
    d.toggle.style.display = clipped ? '' : 'none';
  }

  // Grows a truncated description by up to `room` px (whole lines) while
  // the popover's natural height stays within `limit`.
  function fillDescription(d, room, limit) {
    var desc = d.desc;
    if (room < 1 || !desc.offsetParent || !desc.classList.contains('truncated') ||
        desc.classList.contains('expanded')) return;
    var lineH = parseFloat(getComputedStyle(desc).lineHeight) || 22;
    var shown = desc.clientHeight;
    var full = desc.scrollHeight; // paragraph gaps dropped while truncated
    var lines = Math.floor((shown + room) / lineH + 0.01);
    if (lines * lineH >= full - 1) {
      // It all fits: show it whole. Paragraph gaps come back then, so
      // check it really still fits; if not, stop a line short of the end.
      desc.classList.remove('truncated');
      d.toggle.style.display = 'none';
      if (popover.offsetHeight <= limit + 0.5) return;
      desc.classList.add('truncated');
      d.toggle.style.display = '';
      lines = Math.max(5, Math.floor(full / lineH) - 1);
    }
    desc.style.maxHeight = lines * lineH + 'px';
  }

  // `relayout` re-measures the enlarged cover too (window resize); plain
  // repositioning (content loaded, edit mode) leaves its animation alone.
  function position(relayout) {
    if (!state.open) return;
    var mode = pickMode(state.anchor);
    if (mode !== state.mode) {
      if (state.mode === 'anchored') zoomOut();
      state.mode = mode;
      popover.classList.remove('bp-mode-anchored', 'bp-mode-center', 'bp-mode-sheet');
      popover.classList.add('bp-mode-' + mode);
      // The same light scrim in every mode (it used to be off beside a grid
      // cover); the enlarged cover sits above it (z-index), undimmed.
      overlay.classList.add('dim');
    }

    popover.style.top = '';
    popover.style.left = '';
    popover.style.width = '';
    popover.style.height = '';
    popover.style.maxHeight = '';
    popover.classList.remove('arrow-right', 'bp-snapped');
    var descP = descParts();
    if (descP) resetDescription(descP);
    if (mode === 'center') layoutSideCover();
    else removeSideCover();
    if (mode !== 'anchored') return; // otherwise center/sheet are pure CSS

    var g = gridMetrics(state.anchor);
    var b = bounds(g);
    var vh = window.innerHeight;
    // Width first (the height depends on it), and never taller than the
    // room below the action bar.
    if (g) popover.style.width = g.width + 'px';
    popover.style.maxHeight = (vh - EDGE - b.topLimit) + 'px';

    if (!state.zoom) zoomIn();
    else if (relayout === true) layoutZoom(false);

    var pw = popover.offsetWidth;
    var ph = popover.offsetHeight;
    var rect = state.zoom ? state.zoom.target : state.anchor.getBoundingClientRect();
    var preferRight = state.zoom ? state.zoom.target.popRight : true;
    var gap = b.gap;

    var left = preferRight ? rect.right + gap : rect.left - gap - pw;
    if (!preferRight) popover.classList.add('arrow-right');
    if (preferRight && left + pw > b.maxRight) {
      left = rect.left - gap - pw;
      popover.classList.add('arrow-right');
    } else if (!preferRight && left < b.minLeft) {
      left = rect.right + gap;
      popover.classList.remove('arrow-right');
    }
    left = Math.max(b.minLeft, Math.min(left, b.maxRight - pw));

    var coverMid = rect.top + rect.height / 2;
    var top = null;
    if (g) {
      // Whole rows: the fewest that fit the content, starting level with
      // the enlarged cover's top and moving up a row at a time if it would
      // run off the bottom. Rows are counted from the clicked cover's own
      // row (row 0); none may start above the action bar.
      var rowTop = function(j) { return g.card.top + j * g.pitchY; };
      var rowsTall = function(m) { return m * g.pitchY - g.rowGap; };
      var maxRows = function(j) { return Math.floor((vh - EDGE - rowTop(j) + g.rowGap) / g.pitchY); };
      var jMin = Math.ceil((b.topLimit - g.card.top) / g.pitchY - 0.001);
      var j0 = Math.max(jMin, Math.round((rect.top - g.card.top) / g.pitchY));
      // At least as many rows as the enlarged cover is tall.
      var need = Math.max(g.span, Math.ceil((ph + g.rowGap) / g.pitchY - 0.001));
      var j = j0;
      while (j > jMin && maxRows(j) < need) j--;
      var m = Math.min(need, maxRows(j));
      if (m >= 1) {
        top = rowTop(j);
        var snapped = rowsTall(m);
        if (descP) fillDescription(descP, snapped - ph, snapped);
        popover.style.height = snapped + 'px';
        popover.classList.add('bp-snapped');
        ph = snapped;
      }
    }
    if (top === null) {
      // Vertically centered on the cover, kept between the action bar and
      // the bottom of the window.
      top = coverMid - ph / 2;
      top = Math.max(b.topLimit, Math.min(top, vh - ph - EDGE));
    }

    // The popover may have moved up whole rows to fit: keep the enlarged
    // cover level with it.
    if (g && state.zoom && state.zoom.target && Math.abs(state.zoom.target.top - top) > 0.5) {
      state.zoom.target.top = top;
      state.zoom.el.style.top = top + 'px';
      coverMid = top + state.zoom.target.height / 2;
    }

    popover.style.top = top + 'px';
    popover.style.left = left + 'px';
    arrow.style.top = Math.max(16, Math.min(coverMid - top - 8, ph - 32)) + 'px';
  }

  function animateIn() {
    popover.classList.remove('animating');
    void popover.offsetWidth; // restart the animation
    popover.classList.add('animating');
  }

  function skeleton(preview) {
    var wrap = document.createElement('div');
    wrap.className = 'bp bp-skeleton';
    var top = document.createElement('div');
    top.className = 'bp-top';
    var header = document.createElement('div');
    header.className = 'bp-header';
    var heading = document.createElement('div');
    heading.className = 'bp-heading';
    var title = document.createElement('h3');
    title.className = 'bp-title';
    title.id = 'book-popover-title';
    title.textContent = (preview && preview.title) || '';
    var author = document.createElement('div');
    author.className = 'bp-authors';
    author.textContent = (preview && preview.author) || '';
    heading.appendChild(title);
    heading.appendChild(author);
    header.appendChild(heading);
    top.appendChild(header);
    var body = document.createElement('div');
    body.className = 'bp-body';
    for (var i = 0; i < 4; i++) {
      var line = document.createElement('div');
      line.className = 'bp-line bp-shimmer';
      body.appendChild(line);
    }
    wrap.appendChild(top);
    wrap.appendChild(body);
    return wrap;
  }

  // --- open / close ---
  function open(bookId, opts) {
    opts = opts || {};
    bookId = String(bookId);
    if (window.Popovers && closer) window.Popovers.closeAll(closer);

    if (state.open) teardownPanel();
    zoomOut();

    state.open = true;
    state.bookId = bookId;
    state.anchor = opts.anchor || null;
    state.coverFrom = opts.coverFrom || opts.anchor || null;
    state.mode = null;
    removeSideCover();

    content.innerHTML = '';
    content.appendChild(skeleton(opts.preview));
    popover.style.display = 'flex';
    clearTimeout(scrimTimer);
    overlay.classList.remove('scrim-leaving');
    overlay.style.display = 'block';
    if (!state.lockedScrollers.length) lockScroll();
    position();
    animateIn();

    loadPanel(bookId, opts);
  }

  // Fetches the popover body and swaps it in. `silent` keeps the current
  // panel on screen while loading (used to refresh after an edit) instead
  // of showing the skeleton.
  function loadPanel(bookId, opts, silent) {
    var requestId = ++state.requestId;
    return fetch(detailUrl(bookId), {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
      cache: 'no-store'
    })
      .then(function(res) {
        // Session expired etc. — the server redirected somewhere that isn't
        // the fragment; follow it as a real navigation.
        if (res.redirected && !/\/book\/\d+\/?$/.test(new URL(res.url).pathname)) {
          window.location.href = res.url;
          throw new Error('redirected');
        }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function(html) {
        if (requestId !== state.requestId || !state.open) return;
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var panel = doc.querySelector('.bp');
        if (!panel) {
          // Book unavailable — show_book falls back to the library with a
          // flash message, which arrives here as a full page.
          close();
          showToast(popover.dataset.errorLabel || 'This book is unavailable.', 'error');
          return;
        }
        if (silent) teardownPanel();
        content.innerHTML = '';
        content.appendChild(document.adoptNode(panel));
        position();
        state.panelCleanup = initPanel(panel, opts || {});
        return panel;
      })
      .catch(function(err) {
        if (err && err.message === 'redirected') return;
        if (requestId !== state.requestId) return;
        console.error('Book popover failed to load:', err);
        if (silent) return;
        close();
        showToast(popover.dataset.errorLabel || 'This book is unavailable.', 'error');
      });
  }

  function teardownPanel() {
    if (state.panelCleanup) {
      try { state.panelCleanup(); } catch (e) { console.error(e); }
      state.panelCleanup = null;
    }
  }

  function close() {
    if (!state.open) return;
    state.requestId++;
    teardownPanel();
    zoomOut();
    removeSideCover();
    state.open = false;
    state.anchor = null;
    state.coverFrom = null;
    state.mode = null;
    state.bookId = null;
    popover.style.display = 'none';
    popover.style.transform = '';
    popover.classList.remove('bp-mode-anchored', 'bp-mode-center', 'bp-mode-sheet', 'arrow-right', 'animating');
    // Fade the scrim out alongside the cover shrinking back, then hide it.
    overlay.classList.add('scrim-leaving');
    clearTimeout(scrimTimer);
    scrimTimer = setTimeout(function() {
      overlay.style.display = 'none';
      overlay.classList.remove('dim', 'scrim-leaving');
    }, ZOOM_MS);
    content.innerHTML = '';
    unlockScroll();
  }

  closeBtn.addEventListener('click', function(e) {
    e.stopPropagation();
    close();
  });
  // Clicks inside shouldn't reach page-level "click outside" handlers.
  popover.addEventListener('click', function(e) { e.stopPropagation(); });

  // The entrance animations fill forwards, and a filling animation beats
  // inline styles — drop the class once it's done so the sheet's drag
  // transform (below) can take effect.
  popover.addEventListener('animationend', function(e) {
    if (e.target === popover) popover.classList.remove('animating');
  });

  window.addEventListener('resize', function() {
    if (state.open) position(true);
  });

  // Mobile sheet: drag the grabber down to dismiss.
  (function() {
    var grabber = popover.querySelector('.book-popover-grabber');
    if (!grabber) return;
    var startY = null;
    var dy = 0;
    grabber.addEventListener('pointerdown', function(e) {
      if (state.mode !== 'sheet') return;
      startY = e.clientY;
      dy = 0;
      grabber.setPointerCapture(e.pointerId);
      popover.style.transition = 'none';
    });
    grabber.addEventListener('pointermove', function(e) {
      if (startY === null) return;
      dy = Math.max(0, e.clientY - startY);
      popover.style.transform = 'translateY(' + dy + 'px)';
    });
    function end() {
      if (startY === null) return;
      startY = null;
      popover.style.transition = '';
      if (dy > 90) {
        close();
      } else {
        popover.style.transform = '';
      }
    }
    grabber.addEventListener('pointerup', end);
    grabber.addEventListener('pointercancel', end);
  })();

  // After an inline edit, update this book's cards on the page underneath
  // (title/author text, the data the popover preview uses, and the cover).
  function refreshCards(panel) {
    var id = panel.dataset.bookId;
    var coverUrl = panel.dataset.coverUrl;
    if (state.zoom && state.zoom.copy.tagName === 'IMG' && coverUrl) {
      state.zoom.preview = null;
      state.zoom.copy.src = coverUrl;
    }
    if (state.side && coverUrl) {
      state.side.preview = null;
      state.side.failed = false;
      state.side.src = coverUrl;
      state.side.img.src = coverUrl;
    }
    document.querySelectorAll('.book-cover[data-book-id="' + id + '"]').forEach(function(card) {
      card.dataset.title = panel.dataset.title;
      card.dataset.author = panel.dataset.author;
      var t = card.querySelector('.book-row-title');
      if (t) t.textContent = panel.dataset.title;
      var a = card.querySelector('.book-row-author');
      if (a) a.textContent = panel.dataset.author;
      var img = card.querySelector('img');
      if (img && coverUrl && img.getAttribute('src') !== coverUrl) {
        img.removeAttribute('srcset');
        img.src = coverUrl;
        img.style.display = '';
      }
    });
  }

  // --- panel behaviour (formerly details.js) ---
  function initPanel(panel, opts) {
    var cleanups = [];
    var bookId = panel.dataset.bookId;
    var token = csrfToken();
    var $ = function(sel) { return panel.querySelector(sel); };

    function post(url, body) {
      return fetch(url, {
        method: 'POST',
        headers: { 'X-CSRFToken': token, 'X-Requested-With': 'XMLHttpRequest' },
        body: body || null,
        credentials: 'same-origin'
      });
    }

    function formWithToken() {
      var fd = new FormData();
      fd.append('csrf_token', token);
      return fd;
    }

    function closeMenus() {
      panel.querySelectorAll('details[open]').forEach(function(d) { d.removeAttribute('open'); });
    }

    // One menu open at a time inside the panel. (Deliberately not
    // registered with window.Popovers: the panel is rebuilt on every open,
    // and its closers would pile up there.)
    panel.addEventListener('click', function(e) {
      var summary = e.target.closest('summary');
      if (!summary) return;
      var own = summary.parentElement;
      panel.querySelectorAll('details[open]').forEach(function(d) {
        if (d !== own && !d.contains(own)) d.removeAttribute('open');
      });
    });

    // Description: five lines, then "Read more" on the end of the fifth
    // line (CSS: .truncated). Expanded, "Read less" goes at the end of the
    // last paragraph so it reads as part of the text.
    var desc = $('#book-description');
    var descToggle = $('#description-toggle');
    if (desc && descToggle) {
      var descWrap = descToggle.parentNode;
      var lastTextBlock = function() {
        var el = desc;
        while (el.lastElementChild && /^(P|DIV|UL|OL|LI|BLOCKQUOTE|SECTION|ARTICLE)$/.test(el.lastElementChild.tagName)) {
          el = el.lastElementChild;
        }
        return el;
      };
      var checkTruncation = function() {
        if (desc.classList.contains('expanded')) return;
        // Measure with the five-line limit applied, then keep it only if
        // something is actually cut off.
        desc.classList.add('truncated');
        var clipped = desc.scrollHeight > desc.clientHeight + 2;
        desc.classList.toggle('truncated', clipped);
        descToggle.style.display = clipped ? '' : 'none';
      };
      checkTruncation();
      // The popover was positioned before this ran; again now, so the
      // description can grow into any spare room (descParts/fillDescription).
      position();
      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(function() { checkTruncation(); position(); });
      }
      descToggle.addEventListener('click', function() {
        var expanded = desc.classList.toggle('expanded');
        desc.style.maxHeight = '';
        descToggle.textContent = expanded ? descToggle.dataset.labelLess : descToggle.dataset.labelMore;
        if (expanded) {
          var block = lastTextBlock();
          block.appendChild(document.createTextNode(' '));
          block.appendChild(descToggle);
        } else {
          var space = descToggle.previousSibling;
          if (space && space.nodeType === 3 && space.nodeValue === ' ') space.remove();
          descWrap.appendChild(descToggle);
        }
        // Re-snap: expanded may need more rows; collapsed fits the rows again.
        position();
        // Back to the top of the description, not wherever "Read less"
        // was at the end of it.
        if (!expanded) desc.scrollIntoView({ block: 'nearest' });
        descToggle.focus({ preventScroll: true });
      });
    }

    // Mark read/unread.
    var readToggle = $('#toggle-read-btn');
    if (readToggle) {
      var readIcons = {
        unread: '<svg width="16" height="16" viewBox="0 0 256 256"><path d="M208,24H72A32,32,0,0,0,40,56V224a8,8,0,0,0,8,8H192a8,8,0,0,0,0-16H56a16,16,0,0,1,16-16H208a8,8,0,0,0,8-8V32A8,8,0,0,0,208,24Zm-8,160H72a31.82,31.82,0,0,0-16,4.29V56A16,16,0,0,1,72,40H200Z"></path></svg>',
        read: '<svg width="16" height="16" viewBox="0 0 256 256"><path d="M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z"></path></svg>'
      };
      readToggle.addEventListener('click', function(e) {
        e.preventDefault();
        var isRead = readToggle.dataset.read === 'true';
        post(readToggle.dataset.href).then(function(res) {
          if (!res.ok) throw new Error('Failed');
          var nowRead = !isRead;
          readToggle.dataset.read = nowRead ? 'true' : 'false';
          readToggle.innerHTML = (nowRead ? readIcons.unread : readIcons.read) + '<span></span>';
          readToggle.querySelector('span').textContent = nowRead
            ? (popover.dataset.labelMarkUnread || 'Mark As Unread')
            : (popover.dataset.labelMarkRead || 'Mark As Read');
          closeMenus();
        }).catch(function() { console.error('Failed to toggle read status'); });
      });
    }

    // Hide/unhide (archive).
    var archiveToggle = $('#toggle-archive-btn');
    if (archiveToggle) {
      archiveToggle.addEventListener('click', function(e) {
        e.preventDefault();
        var archived = archiveToggle.dataset.archived === 'true';
        post(archiveToggle.dataset.href).then(function(res) {
          if (!res.ok) throw new Error('Failed');
          var nowArchived = !archived;
          archiveToggle.dataset.archived = nowArchived ? 'true' : 'false';
          var label = archiveToggle.querySelector('span');
          label.textContent = nowArchived ? label.dataset.labelUnhide : label.dataset.labelHide;
          closeMenus();
        }).catch(function() { console.error('Failed to toggle hidden status'); });
      });
    }

    // Send to eReader.
    panel.querySelectorAll('.sendbtn-form').forEach(function(link) {
      link.addEventListener('click', function(e) {
        e.preventDefault();
        closeMenus();
        post(link.dataset.href).then(function(res) { return res.json(); }).then(function(data) {
          (Array.isArray(data) ? data : [data]).forEach(function(msg) {
            if (msg && msg.message) showToast(msg.message, msg.type);
          });
        }).catch(function() { showToast('Failed to send book', 'error'); });
      });
    });

    // --- Shelves ---
    var shelvesRow = $('#book-detail-shelves');
    var shelfDropdown = $('#shelf-actions');
    var listView = $('#shelf-list-view');
    var createForm = $('#create-shelf-form');
    var showCreateBtn = $('#show-create-shelf');
    var createInput = $('#new-shelf-name');
    var createPublic = $('#new-shelf-public');
    var createKobo = $('#new-shelf-kobo');
    var createSubmit = $('#create-shelf-submit');
    var createError = $('#create-shelf-error');
    var removeIcon = '<svg width="14" height="14" fill="currentColor" viewBox="0 0 256 256"><path d="M168.49,104.49,145,128l23.52,23.51a12,12,0,0,1-17,17L128,145l-23.51,23.52a12,12,0,0,1-17-17L111,128,87.51,104.49a12,12,0,0,1,17-17L128,111l23.51-23.52a12,12,0,0,1,17,17ZM236,128A108,108,0,1,1,128,20,108.12,108.12,0,0,1,236,128Zm-24,0a84,84,0,1,0-84,84A84.09,84.09,0,0,0,212,128Z"></path></svg>';

    function addShelfOption(name, addUrl) {
      if (!listView) return;
      var link = document.createElement('a');
      link.dataset.href = addUrl;
      link.dataset.shelfAction = 'add';
      link.className = 'detail-action-popover-item';
      link.textContent = name;
      listView.insertBefore(link, showCreateBtn);
    }

    function addShelfTag(name, shelfId, removeUrl) {
      var tag = document.createElement('span');
      tag.className = 'book-detail-shelf-tag';
      var a = document.createElement('a');
      a.href = appRoot() + '/books?shelf=' + shelfId;
      a.textContent = name;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'book-detail-shelf-remove';
      btn.dataset.href = removeUrl;
      btn.dataset.shelfName = name;
      btn.innerHTML = removeIcon;
      tag.appendChild(a);
      tag.appendChild(btn);
      shelvesRow.insertBefore(tag, shelvesRow.querySelector('.bp-chips-empty'));
      checkChipRows();
    }

    if (listView) {
      listView.addEventListener('click', function(e) {
        var link = e.target.closest('[data-shelf-action="add"]');
        if (!link) return;
        e.preventDefault();
        var url = link.dataset.href;
        post(url, formWithToken()).then(function(res) {
          if (!res.ok) throw new Error('Failed');
          var m = url.match(/\/shelf\/add\/(\d+)\//);
          var name = link.textContent.trim();
          link.remove();
          addShelfTag(name, m ? m[1] : '', url.replace('/shelf/add/', '/shelf/remove/'));
          shelfDropdown.removeAttribute('open');
        }).catch(function() { console.error('Failed to add to shelf'); });
      });
    }

    if (shelvesRow) {
      shelvesRow.addEventListener('click', function(e) {
        var btn = e.target.closest('.book-detail-shelf-remove');
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        var dialog = document.getElementById('remove-shelf-dialog');
        var shelfName = btn.dataset.shelfName;
        document.getElementById('remove-shelf-heading').textContent =
          (popover.dataset.labelRemoveShelf || 'Remove Book from "%s"?').replace('%s', shelfName);
        dialog.style.display = '';
        var closeDialog = function() { dialog.style.display = 'none'; };
        document.getElementById('remove-shelf-cancel').onclick = closeDialog;
        dialog.querySelector('.dialog-close').onclick = closeDialog;
        dialog.onclick = function(ev) { if (ev.target === dialog) closeDialog(); };
        document.getElementById('remove-shelf-confirm').onclick = function() {
          closeDialog();
          var url = btn.dataset.href;
          post(url, formWithToken()).then(function(res) {
            if (!res.ok) throw new Error('Failed');
            btn.closest('.book-detail-shelf-tag').remove();
            checkChipRows();
            addShelfOption(shelfName, url.replace('/shelf/remove/', '/shelf/add/'));
          }).catch(function() { console.error('Failed to remove from shelf'); });
        };
      });
    }

    function resetCreateForm() {
      if (!createForm) return;
      createForm.style.display = 'none';
      listView.style.display = '';
      createInput.value = '';
      if (createError) createError.textContent = '';
      if (createPublic) createPublic.checked = false;
      if (createKobo) createKobo.checked = false;
    }

    if (shelfDropdown) {
      var onDocClick = function(e) {
        if (!shelfDropdown.contains(e.target)) {
          shelfDropdown.removeAttribute('open');
          resetCreateForm();
        }
      };
      // Capture phase: the popover stops click propagation at its root.
      document.addEventListener('click', onDocClick, true);
      cleanups.push(function() { document.removeEventListener('click', onDocClick, true); });

      // The shelves sit in the scrolling body, which would clip this menu,
      // so it's pinned with position:fixed while open. The popover's
      // backdrop-filter/transform make *it* the box fixed children are
      // placed against — rather than assume that, measure where (0,0) lands
      // and offset from there. Opens below the + button if it fits, else
      // above. It follows the + button when the body scrolls or the window
      // resizes (e.g. a phone keyboard opening for "New shelf"), and closes
      // once the button scrolls out of view.
      var shelfMenu = shelfDropdown.querySelector('.detail-action-popover');
      var shelfSummary = shelfDropdown.querySelector('summary');
      var bodyEl = panel.querySelector('.bp-body');
      var closeShelfMenu = function() {
        if (!shelfDropdown.open) return;
        shelfDropdown.removeAttribute('open');
        resetCreateForm();
      };
      var placeShelfMenu = function() {
        if (!shelfMenu || !shelfDropdown.open) return;
        var st = shelfMenu.style;
        st.position = 'fixed';
        st.margin = '0';
        st.maxHeight = '';
        st.overflowY = '';
        st.bottom = 'auto';
        st.left = '0px';
        st.top = '0px';
        var origin = shelfMenu.getBoundingClientRect();
        var sr = shelfSummary.getBoundingClientRect();
        var mw = shelfMenu.offsetWidth;
        var mh = shelfMenu.offsetHeight;
        var EDGE = 8;
        var below = window.innerHeight - sr.bottom - 4 - EDGE;
        var above = sr.top - 4 - EDGE;
        var left = Math.max(EDGE, Math.min(sr.left, window.innerWidth - mw - EDGE));
        var top;
        if (mh <= below || below >= above) {
          top = sr.bottom + 4;
          if (mh > below) st.maxHeight = below + 'px';
        } else {
          var h = Math.min(mh, above);
          top = sr.top - 4 - h;
          if (mh > above) st.maxHeight = above + 'px';
        }
        if (st.maxHeight) st.overflowY = 'auto';
        st.left = (left - origin.left) + 'px';
        st.top = (top - origin.top) + 'px';
      };
      var followShelfButton = function() {
        if (!shelfDropdown.open) return;
        if (bodyEl) {
          var br = bodyEl.getBoundingClientRect();
          var sr = shelfSummary.getBoundingClientRect();
          if (sr.bottom < br.top || sr.top > br.bottom) { closeShelfMenu(); return; }
        }
        placeShelfMenu();
      };
      shelfDropdown.addEventListener('toggle', placeShelfMenu);
      if (bodyEl) bodyEl.addEventListener('scroll', followShelfButton, { passive: true });
      window.addEventListener('resize', followShelfButton);
      cleanups.push(function() { window.removeEventListener('resize', followShelfButton); });
    }

    if (showCreateBtn && createForm) {
      showCreateBtn.addEventListener('click', function(e) {
        e.preventDefault();
        listView.style.display = 'none';
        createForm.style.display = '';
        if (typeof placeShelfMenu === 'function') placeShelfMenu(); // it changed size
        createInput.focus({ preventScroll: true });
      });
      createSubmit.addEventListener('click', function() {
        var name = createInput.value.trim();
        if (!name) return;
        var fd = formWithToken();
        fd.append('title', name);
        if (createPublic && createPublic.checked) fd.append('is_public', 'on');
        if (createKobo && createKobo.checked) fd.append('kobo_sync', 'on');
        post(appRoot() + '/shelf/ajax-create', fd).then(function(res) {
          return res.json().then(function(data) {
            if (!res.ok || data.error) {
              if (createError) createError.textContent = data.error || 'Failed to create shelf';
              return;
            }
            addShelfOption(name, appRoot() + '/shelf/add/' + data.id + '/' + bookId);
            resetCreateForm();
          });
        }).catch(function() { console.error('Failed to create shelf'); });
      });
      createInput.addEventListener('keydown', function(e) { if (e.key === 'Enter') createSubmit.click(); });
      createInput.addEventListener('input', function() { if (createError) createError.textContent = ''; });
    }

    // --- Listen / Continue (hands off to the floating player) ---
    var listenBtn = $('.bp-listen-btn');
    function trackFrom(el) {
      return {
        bookId: bookId,
        format: el.dataset.format,
        src: el.dataset.src,
        position: parseFloat(el.dataset.position) || 0,
        title: panel.dataset.title,
        author: panel.dataset.author,
        cover: panel.dataset.coverUrl
      };
    }
    function syncListenBtn() {
      if (!listenBtn) return;
      var label = listenBtn.querySelector('.bp-listen-label');
      var player = window.AudioPlayer;
      var current = player && player.isCurrent(bookId, listenBtn.dataset.format);
      var playing = current && player.isPlaying();
      listenBtn.classList.toggle('is-playing', !!playing);
      if (playing) label.textContent = label.dataset.labelPause;
      else if (current) label.textContent = label.dataset.labelResume;
      else label.textContent = (parseFloat(listenBtn.dataset.position) > 5) ? label.dataset.labelContinue : label.dataset.labelListen;
    }
    function listen(el) {
      var player = window.AudioPlayer;
      if (!player) return;
      if (player.isCurrent(bookId, el.dataset.format)) player.toggle();
      else player.play(trackFrom(el));
    }
    if (listenBtn) {
      listenBtn.addEventListener('click', function() { listen(listenBtn); });
      panel.querySelectorAll('.bp-listen-alt').forEach(function(alt) {
        alt.addEventListener('click', function(e) {
          e.preventDefault();
          closeMenus();
          // Promote the chosen format onto the main button so it reflects
          // what's playing.
          ['format', 'src', 'position'].forEach(function(k) {
            var tmp = listenBtn.dataset[k];
            listenBtn.dataset[k] = alt.dataset[k];
            alt.dataset[k] = tmp;
          });
          var altLabel = alt.lastChild;
          if (altLabel && altLabel.nodeType === 3) {
            altLabel.textContent = altLabel.textContent.replace(/\(([^)]*)\)\s*$/, '(' + alt.dataset.format + ')');
          }
          listen(listenBtn);
        });
      });
      document.addEventListener('audioplayer:state', syncListenBtn);
      cleanups.push(function() { document.removeEventListener('audioplayer:state', syncListenBtn); });
      syncListenBtn();

      if (opts.listen) {
        var wanted = String(opts.listen).toLowerCase();
        var target = listenBtn.dataset.format === wanted ? listenBtn
          : panel.querySelector('.bp-listen-alt[data-format="' + wanted + '"]');
        if (target === listenBtn) listen(listenBtn);
        else if (target) target.click();
      }
    }

    // --- One-line chip rows (shelves, tags) with "Show all" ---
    function checkChipRows() {
      panel.querySelectorAll('.bp-chip-row').forEach(function(row) {
        var chips = row.querySelector('.bp-chips');
        var btn = row.querySelector('.bp-show-all');
        if (!chips || !btn) return;
        if (row.classList.contains('expanded')) {
          // Collapse again if it no longer needs more than a line.
          row.classList.remove('expanded');
          var stillOverflows = chips.scrollHeight > chips.clientHeight + 2;
          row.classList.toggle('expanded', stillOverflows);
          btn.hidden = !stillOverflows;
          btn.textContent = stillOverflows ? btn.dataset.labelLess : btn.dataset.labelMore;
          return;
        }
        btn.hidden = !(chips.scrollHeight > chips.clientHeight + 2);
        btn.textContent = btn.dataset.labelMore;
      });
    }
    panel.querySelectorAll('.bp-show-all').forEach(function(btn) {
      btn.addEventListener('click', function() {
        var row = btn.closest('.bp-chip-row');
        var expanded = row.classList.toggle('expanded');
        btn.textContent = expanded ? btn.dataset.labelLess : btn.dataset.labelMore;
        position();
      });
    });
    checkChipRows();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(checkChipRows);
    window.addEventListener('resize', checkChipRows);
    cleanups.push(function() { window.removeEventListener('resize', checkChipRows); });

    // --- Inline editing ---
    var editForm = panel.querySelector('.bp-edit');
    if (editForm) initEditor(editForm);

    function setEditing(on) {
      panel.classList.toggle('is-editing', on);
      closeMenus();
      if (on) {
        var first = editForm.querySelector('input[name="title"]');
        if (first) first.focus({ preventScroll: true });
        editForm.querySelector('.bp-edit-body').scrollTop = 0;
      }
      position();
    }

    panel.querySelectorAll('.bp-edit-open').forEach(function(link) {
      link.addEventListener('click', function(e) {
        if (!editForm) return; // no inline editor rendered: fall back to the page
        e.preventDefault();
        setEditing(true);
      });
    });

    function initEditor(form) {
      var messages = form.querySelector('.bp-edit-messages');
      var saveBtn = form.querySelector('.bp-edit-save');
      var saveLabel = saveBtn.textContent;

      form.querySelector('.bp-edit-cancel').addEventListener('click', function() {
        form.reset();
        resetRich();
        previewZoomCover(null);
        var nameEl = form.querySelector('.bp-edit-cover-name');
        if (nameEl) nameEl.textContent = '';
        messages.innerHTML = '';
        setEditing(false);
      });

      // Star rating: click a star to set, click the current one to clear.
      var ratingInput = form.querySelector('input[name="rating"]');
      var stars = form.querySelectorAll('.bp-edit-star');
      function paintStars(value) {
        stars.forEach(function(star) {
          var v = parseInt(star.dataset.value, 10);
          star.classList.toggle('filled', v <= value);
          star.setAttribute('aria-checked', v === value ? 'true' : 'false');
        });
      }
      stars.forEach(function(star) {
        star.addEventListener('click', function() {
          var v = parseInt(star.dataset.value, 10);
          var cur = parseInt(ratingInput.value, 10) || 0;
          var next = v === cur ? 0 : v;
          ratingInput.value = next ? String(next) : '';
          paintStars(next);
        });
      });
      var initialRating = ratingInput.value;

      // Description: rich text edited in place; only copied into the form
      // if actually changed.
      var rich = form.querySelector('.bp-edit-rich');
      var commentsInput = form.querySelector('input[name="comments"]');
      var initialRich = rich ? rich.innerHTML : '';
      var richDirty = false;
      if (rich) rich.addEventListener('input', function() { richDirty = true; });
      function resetRich() {
        if (rich) rich.innerHTML = initialRich;
        richDirty = false;
        ratingInput.value = initialRating;
        paintStars(parseInt(initialRating, 10) || 0);
      }

      // Identifiers: add/remove rows.
      var idList = form.querySelector('.bp-edit-identifiers');
      var addIdBtn = form.querySelector('.bp-edit-add-identifier');
      idList.addEventListener('click', function(e) {
        var rm = e.target.closest('.bp-edit-remove');
        if (rm) rm.closest('.bp-edit-identifier').remove();
      });
      addIdBtn.addEventListener('click', function() {
        var row = document.createElement('div');
        row.className = 'bp-edit-identifier';
        var t = document.createElement('input');
        t.type = 'text';
        t.className = 'bp-edit-field bp-edit-id-type';
        t.placeholder = addIdBtn.dataset.placeholderType;
        var v = document.createElement('input');
        v.type = 'text';
        v.className = 'bp-edit-field bp-edit-id-val';
        v.placeholder = addIdBtn.dataset.placeholderVal;
        var rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'bp-edit-remove';
        rm.setAttribute('aria-label', addIdBtn.dataset.labelRemove);
        rm.innerHTML = '&times;';
        row.appendChild(t);
        row.appendChild(v);
        row.appendChild(rm);
        idList.appendChild(row);
        t.focus();
      });

      // Cover file: preview it on the enlarged grid cover, name it here.
      var coverFile = form.querySelector('input[name="btn-upload-cover"]');
      var coverName = form.querySelector('.bp-edit-cover-name');
      if (coverFile) {
        coverFile.addEventListener('change', function() {
          var file = coverFile.files && coverFile.files[0];
          if (coverName) coverName.textContent = file ? file.name : '';
          if (!file) { previewZoomCover(null); return; }
          var reader = new FileReader();
          reader.onload = function(ev) { previewZoomCover(ev.target.result); };
          reader.readAsDataURL(file);
        });
      }

      function showMessages(list) {
        messages.innerHTML = '';
        list.forEach(function(m) {
          var div = document.createElement('div');
          div.className = 'bp-edit-message bp-edit-message-' + (m.category === 'danger' ? 'error' : m.category);
          div.textContent = m.message;
          messages.appendChild(div);
        });
        if (list.length) messages.scrollIntoView({ block: 'nearest' });
      }

      form.addEventListener('submit', function(e) {
        e.preventDefault();
        if (saveBtn.disabled) return;

        // Identifier inputs are named after their type, which may have
        // been edited; rename from the current values (blank rows skipped).
        idList.querySelectorAll('.bp-edit-identifier').forEach(function(row) {
          var t = row.querySelector('.bp-edit-id-type');
          var v = row.querySelector('.bp-edit-id-val');
          var type = t.value.trim();
          if (type && v.value.trim()) {
            t.name = 'identifier-type-' + type;
            v.name = 'identifier-val-' + type;
          } else {
            t.removeAttribute('name');
            v.removeAttribute('name');
          }
        });
        if (rich && richDirty) commentsInput.value = rich.innerHTML;

        saveBtn.disabled = true;
        saveBtn.textContent = saveBtn.dataset.labelSaving;
        messages.innerHTML = '';

        fetch(form.action, {
          method: 'POST',
          body: new FormData(form),
          headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': token },
          credentials: 'same-origin'
        })
          .then(function(res) {
            var type = res.headers.get('Content-Type') || '';
            if (type.indexOf('application/json') === -1) throw new Error('HTTP ' + res.status);
            return res.json();
          })
          .then(function(data) {
            var list = (data && data.messages) || [];
            if (!data || !data.success) {
              showMessages(list.length ? list : [{ category: 'error', message: 'Could not save changes.' }]);
              return;
            }
            list.forEach(function(m) { showToast(m.message, m.category); });
            return loadPanel(bookId, {}, true).then(function(newPanel) {
              if (newPanel) refreshCards(newPanel);
            });
          })
          .catch(function(err) {
            console.error('Saving book failed:', err);
            showMessages([{ category: 'error', message: 'Could not save changes.' }]);
          })
          .then(function() {
            if (saveBtn.isConnected) {
              saveBtn.disabled = false;
              saveBtn.textContent = saveLabel;
            }
          });
      });
    }

    // In-app library links (author, series, tags, shelves, language): while
    // audio is playing, navigate in place so playback isn't cut off by a
    // full page load.
    panel.addEventListener('click', function(e) {
      var a = e.target.closest('a[href]');
      if (!a || a.target === '_blank' || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      var url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin || !/\/books\/?$/.test(url.pathname)) return;
      if (!(window.AudioPlayer && window.AudioPlayer.isPlaying() && window.navigateAjax)) return;
      e.preventDefault();
      close();
      window.navigateAjax(url.pathname + url.search);
    });

    return function() { cleanups.forEach(function(fn) { fn(); }); };
  }

  // --- Global entry points ---

  // Any in-app link to /book/<id> (Discover's Details buttons, toasts after
  // upload, etc.) opens the popover instead; audio "read" links start the
  // player. Edit-page links (/admin/book/<id>) are left alone.
  document.addEventListener('click', function(e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target.closest('a[href]');
    if (!a || (a.target && a.target !== '_self')) return;
    var url;
    try { url = new URL(a.href, window.location.href); } catch (err) { return; }
    if (url.origin !== window.location.origin) return;
    var path = url.pathname;
    // On the full edit page, its close/cancel links point at /book/<id>
    // meaning "leave this page": let them navigate (the server sends them
    // to the library with this book's popover open) instead of stacking a
    // popover on top of the editor.
    if (document.getElementById('book_edit_frm') && !popover.contains(a)) return;
    var m = path.match(/\/book\/(\d+)\/?$/);
    if (m && !/\/admin\/book\//.test(path)) {
      e.preventDefault();
      open(m[1]);
      return;
    }
    var r = path.match(/\/read\/(\d+)\/([^\/]+)\/?$/);
    if (r && AUDIO_FORMATS.indexOf(r[2].toLowerCase()) !== -1) {
      e.preventDefault();
      open(r[1], { listen: r[2].toLowerCase() });
    }
  });

  // /books?book=<id>[&listen=<fmt>] — where /book/<id> page loads and
  // audio read links redirect to. Strip the params right away (before the
  // page's own scripts sync ?view= etc. into the URL) and open the popover.
  (function() {
    var params = new URLSearchParams(window.location.search);
    var id = params.get('book');
    if (!id || !/^\d+$/.test(id)) return;
    var listenFmt = params.get('listen');
    params.delete('book');
    params.delete('listen');
    var qs = params.toString();
    history.replaceState(history.state, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
    open(id, { listen: listenFmt });
  })();

  window.BookPopover = {
    open: open,
    close: close,
    isOpenFor: function(anchor) { return state.open && !!anchor && state.anchor === anchor; },
    // How many covers square the enlarged cover will be for this grid
    // cover (2 or 3), so the books page can scroll it into view first.
    zoomSpan: function(anchor) { var g = gridMetrics(anchor); return g ? g.span : 2; }
  };
})();
