window.initDiscoverPage = function() {
  var documentListeners = [];
  function addDocListener(event, handler) {
    document.addEventListener(event, handler);
    documentListeners.push({ event: event, handler: handler });
  }

  // --- Per-row prev/next scroll buttons ---
  var rowScrollCleanups = [];
  document.querySelectorAll('.discover-row-scroll').forEach(function(rowEl) {
    var track = rowEl.querySelector('.discover-row-track');
    var prev = rowEl.querySelector('.discover-scroll-prev');
    var next = rowEl.querySelector('.discover-scroll-next');
    if (!track) return;

    function scrollByCards(dir) {
      var card = track.querySelector('.discover-card');
      var cardWidth = card ? card.getBoundingClientRect().width : 160;
      var gap = 15;
      track.scrollBy({ left: dir * (cardWidth + gap) * 3, behavior: 'smooth' });
    }

    function onPrev() { scrollByCards(-1); }
    function onNext() { scrollByCards(1); }

    if (prev) prev.addEventListener('click', onPrev);
    if (next) next.addEventListener('click', onNext);

    rowScrollCleanups.push(function() {
      if (prev) prev.removeEventListener('click', onPrev);
      if (next) next.removeEventListener('click', onNext);
    });
  });

  // --- Book popover ---
  // Adapted from author.html's inline popover script. The one deliberate
  // change: click delegation is bound to the whole .discover-page root
  // rather than a single grid element, since Discover has many row
  // containers (author.html/books-page.js only ever have one grid, so their
  // single-element querySelector('.books-grid') binding works for them but
  // would silently break every row after the first here).
  var popoverCleanup = null;
  (function() {
    var popover = document.getElementById('book-popover');
    var root = document.querySelector('.discover-page');
    var overlay = document.getElementById('popover-overlay');
    if (!popover || !root || !overlay) return;

    var activeCard = null;

    function showPopover(cover) {
      if (!cover.dataset.bookId) return;
      document.querySelector('.main-content-wrapper').style.overflowY = 'hidden';
      document.getElementById('popover-title').textContent = cover.dataset.title || '';
      document.getElementById('popover-author').textContent = cover.dataset.author || '';
      var rating = cover.dataset.rating;
      document.getElementById('popover-rating').textContent = rating ? '★ ' + parseFloat(rating).toFixed(1) + ' / 5' : '';
      document.getElementById('popover-description').textContent = cover.dataset.description || '';

      var readBtn = document.getElementById('popover-read-btn');
      var detailsBtn = document.getElementById('popover-details-btn');

      var readUrl = cover.dataset.readUrl;
      if (readUrl) {
        readBtn.style.display = '';
        readBtn.onclick = function() { window.location.href = readUrl; };
      } else {
        readBtn.style.display = 'none';
      }

      detailsBtn.onclick = function() {
        var detailUrl = cover.dataset.detailUrl;
        if (detailUrl) window.location.href = detailUrl;
      };

      popover.classList.remove('arrow-right');
      popover.style.visibility = 'hidden';
      popover.style.display = 'block';

      var pw = popover.offsetWidth;
      var ph = popover.offsetHeight;
      var rect = cover.getBoundingClientRect();
      var gap = 12;

      var left = rect.right + gap;
      if (left + pw > window.innerWidth - 8) {
        left = rect.left - gap - pw;
        popover.classList.add('arrow-right');
      }

      var top = rect.top + rect.height / 2 - ph / 2;
      top = Math.max(8, Math.min(top, window.innerHeight - ph - 8));

      popover.style.top = top + 'px';
      popover.style.left = left + 'px';
      popover.style.visibility = '';
      popover.classList.remove('animating');
      void popover.offsetWidth;
      popover.classList.add('animating');

      activeCard = cover;
      overlay.style.display = 'block';
      activeCard.style.position = 'relative';
      activeCard.style.zIndex = '51';
    }

    function hidePopover() {
      document.querySelector('.main-content-wrapper').style.overflowY = '';
      popover.style.display = 'none';
      overlay.style.display = 'none';
      if (activeCard) {
        activeCard.style.position = '';
        activeCard.style.zIndex = '';
      }
      activeCard = null;
    }

    function onRootClick(e) {
      var cover = e.target.closest('.book-cover');
      if (cover) {
        if (activeCard === cover) {
          hidePopover();
        } else {
          showPopover(cover);
        }
        e.stopPropagation();
      }
    }

    function onDocClick(e) {
      if (activeCard && !popover.contains(e.target)) {
        hidePopover();
      }
    }

    function onKeydown(e) {
      if (e.key === 'Escape') hidePopover();
    }

    function onPopoverClick(e) {
      e.stopPropagation();
    }

    root.addEventListener('click', onRootClick);
    addDocListener('click', onDocClick);
    addDocListener('keydown', onKeydown);
    popover.addEventListener('click', onPopoverClick);

    var closeBtn = document.getElementById('popover-close');
    function onCloseClick(e) {
      e.stopPropagation();
      hidePopover();
    }
    if (closeBtn) closeBtn.addEventListener('click', onCloseClick);

    popoverCleanup = function() {
      hidePopover();
      root.removeEventListener('click', onRootClick);
      popover.removeEventListener('click', onPopoverClick);
      if (closeBtn) closeBtn.removeEventListener('click', onCloseClick);
    };
  })();

  // --- Hero slider (Spotlight) ---
  var heroCleanup = null;
  (function() {
    var hero = document.querySelector('.discover-hero');
    if (!hero) return;
    var track = hero.querySelector('.discover-hero-track');
    var slides = hero.querySelectorAll('.discover-hero-slide');
    var dots = hero.querySelectorAll('.discover-hero-dot');
    var prevBtn = hero.querySelector('.discover-hero-prev');
    var nextBtn = hero.querySelector('.discover-hero-next');
    if (!track) return;

    // Preload every slide's backdrop image up front. Without this, the
    // first time a given image is assigned as the app-wide backdrop's
    // background-image, the browser has to fetch/decode it before it can
    // apply filter:blur()+transform:scale() on top — and for a frame or two
    // in between, it can render at something closer to native size before
    // the blur/scale kicks in, which looks exactly like the background
    // suddenly growing then snapping back down.
    slides.forEach(function(slide) {
      var slideBackdrop = slide.querySelector('.discover-hero-backdrop');
      if (!slideBackdrop) return;
      var match = /url\(["']?([^"')]+)["']?\)/.exec(slideBackdrop.style.backgroundImage);
      if (match) {
        var preload = new Image();
        preload.src = match[1];
      }
    });

    // Full-screen height is measured off the real scroll container rather
    // than a CSS percentage, since the flex-based ancestor chain
    // (.main-content-area -> .main-content-wrapper) has no definite height
    // to resolve a height:100% chain against.
    var wrapperEl = document.querySelector('.main-content-wrapper');
    function syncHeroHeight() {
      if (wrapperEl) hero.style.height = wrapperEl.clientHeight + 'px';
    }
    syncHeroHeight();
    // Debounced: mobile browsers fire several 'resize' events in a row while
    // the address bar animates show/hide during scroll (the viewport shrinks
    // then grows back within about a second). Applying every intermediate
    // event directly made the hero — and its background — visibly jump and
    // then snap back; waiting for the events to settle applies only the
    // final size.
    var resizeDebounce = null;
    function onWindowResize() {
      if (resizeDebounce) clearTimeout(resizeDebounce);
      resizeDebounce = setTimeout(syncHeroHeight, 150);
    }
    window.addEventListener('resize', onWindowResize);

    // App-wide backdrop: injected into .app-wrapper (shared layout markup
    // that navigateAjax never touches) so it must be explicitly removed in
    // heroCleanup or it will silently persist on other pages. Two stacked
    // layers, with opacity driven directly off the hero track's live
    // scrollLeft on every 'scroll' event — not a fixed-duration CSS
    // transition triggered after the fact. A CSS-timed crossfade runs on its
    // own clock, independent of however long the actual slide transition
    // takes (native smooth-scroll, a fast flick, or a slow drag), which is
    // why it always felt a beat behind. Tying opacity to scrollLeft directly
    // means the backdrop is, frame for frame, exactly as far through the
    // transition as the slide itself.
    var appWrapper = document.querySelector('.app-wrapper');
    var appBackdropA = null;
    var appBackdropB = null;
    if (appWrapper) {
      appBackdropA = document.createElement('div');
      appBackdropA.className = 'discover-app-backdrop';
      appBackdropB = document.createElement('div');
      appBackdropB.className = 'discover-app-backdrop';
      appWrapper.insertBefore(appBackdropB, appWrapper.firstChild);
      appWrapper.insertBefore(appBackdropA, appWrapper.firstChild);
    }

    function slideImg(i) {
      var slideBackdrop = slides[i] && slides[i].querySelector('.discover-hero-backdrop');
      return slideBackdrop ? slideBackdrop.style.backgroundImage : '';
    }

    var loadedA = -1;
    var loadedB = -1;
    function syncAppBackdropToScroll() {
      if (!appBackdropA) return;
      var max = slides.length - 1;
      var progress = max > 0 ? track.scrollLeft / track.clientWidth : 0;
      progress = Math.max(0, Math.min(progress, max));
      var from = Math.floor(progress);
      var to = Math.min(from + 1, max);
      var frac = progress - from;

      if (loadedA !== from) { appBackdropA.style.backgroundImage = slideImg(from); loadedA = from; }
      if (loadedB !== to) { appBackdropB.style.backgroundImage = slideImg(to); loadedB = to; }
      appBackdropA.style.opacity = 1 - frac;
      appBackdropB.style.opacity = frac;
    }
    syncAppBackdropToScroll();

    if (slides.length < 2) {
      heroCleanup = function() {
        window.removeEventListener('resize', onWindowResize);
        if (resizeDebounce) clearTimeout(resizeDebounce);
        if (appBackdropA) appBackdropA.remove();
        if (appBackdropB) appBackdropB.remove();
      };
      return;
    }

    var current = 0;
    var autoplayTimer = null;
    var resumeTimer = null;

    function setActiveDot(i) {
      dots.forEach(function(d, idx) { d.classList.toggle('active', idx === i); });
    }

    function goToSlide(i) {
      current = (i + slides.length) % slides.length;
      track.scrollTo({ left: current * track.clientWidth, behavior: 'smooth' });
      setActiveDot(current);
    }

    function startAutoplay() {
      stopAutoplay();
      autoplayTimer = setInterval(function() { goToSlide(current + 1); }, 6000);
    }
    function stopAutoplay() {
      if (autoplayTimer) clearInterval(autoplayTimer);
      autoplayTimer = null;
    }
    function pauseThenResume() {
      stopAutoplay();
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = setTimeout(startAutoplay, 8000);
    }

    function onDotClick(i) { return function() { goToSlide(i); pauseThenResume(); }; }
    var dotHandlers = [];
    dots.forEach(function(d, i) {
      var handler = onDotClick(i);
      dotHandlers.push(handler);
      d.addEventListener('click', handler);
    });

    function onPrev() { goToSlide(current - 1); pauseThenResume(); }
    function onNext() { goToSlide(current + 1); pauseThenResume(); }
    if (prevBtn) prevBtn.addEventListener('click', onPrev);
    if (nextBtn) nextBtn.addEventListener('click', onNext);

    var scrollTimer = null;
    function onTrackScroll() {
      pauseThenResume();
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(function() {
        current = Math.round(track.scrollLeft / track.clientWidth);
        setActiveDot(current);
      }, 100);
    }
    track.addEventListener('scroll', onTrackScroll);
    // Unlike onTrackScroll (debounced, waits for the scroll to settle before
    // updating the active dot), the backdrop runs on every single scroll
    // frame so it visually tracks the slide in real time.
    track.addEventListener('scroll', syncAppBackdropToScroll);

    setActiveDot(0);
    startAutoplay();

    heroCleanup = function() {
      stopAutoplay();
      if (resumeTimer) clearTimeout(resumeTimer);
      if (scrollTimer) clearTimeout(scrollTimer);
      track.removeEventListener('scroll', onTrackScroll);
      track.removeEventListener('scroll', syncAppBackdropToScroll);
      dots.forEach(function(d, i) { d.removeEventListener('click', dotHandlers[i]); });
      if (prevBtn) prevBtn.removeEventListener('click', onPrev);
      if (nextBtn) nextBtn.removeEventListener('click', onNext);
      window.removeEventListener('resize', onWindowResize);
      if (resizeDebounce) clearTimeout(resizeDebounce);
      if (appBackdropA) appBackdropA.remove();
      if (appBackdropB) appBackdropB.remove();
    };
  })();

  return function destroyDiscoverPage() {
    rowScrollCleanups.forEach(function(cleanup) { cleanup(); });
    rowScrollCleanups = [];
    if (popoverCleanup) popoverCleanup();
    if (heroCleanup) heroCleanup();
    documentListeners.forEach(function(entry) {
      document.removeEventListener(entry.event, entry.handler);
    });
    documentListeners = [];
  };
};
