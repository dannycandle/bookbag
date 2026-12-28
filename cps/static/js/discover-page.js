window.initDiscoverPage = function() {
  var documentListeners = [];
  function addDocListener(event, handler) {
    document.addEventListener(event, handler);
    documentListeners.push({ event: event, handler: handler });
  }

  // --- Book popover ---
  // The popover itself is global (static/js/book-popover.js). Delegated on
  // the whole .discover-page root since Discover has many row containers.
  var popoverCleanup = null;
  (function() {
    var root = document.querySelector('.discover-page');
    if (!root || !window.BookPopover) return;

    function onRootClick(e) {
      var cover = e.target.closest('.book-cover');
      if (!cover || !cover.dataset.bookId) return;
      e.stopPropagation();
      if (window.BookPopover.isOpenFor(cover)) {
        window.BookPopover.close();
        return;
      }
      window.BookPopover.open(cover.dataset.bookId, {
        anchor: cover,
        preview: { title: cover.dataset.title, author: cover.dataset.author }
      });
    }

    root.addEventListener('click', onRootClick);
    popoverCleanup = function() {
      window.BookPopover.close();
      root.removeEventListener('click', onRootClick);
    };
  })();

  // --- Covers fade in as they load ---
  // Same approach as the books grid (books-page.js): .fade-covers hides
  // covers (style.css) and each image gets .img-in once it has loaded.
  (function() {
    var root = document.querySelector('.discover-page');
    if (!root) return;
    // Only during the app's first load (see books-page.js).
    if (document.readyState === 'complete') return;
    function reveal(img) { img.classList.add('img-in'); }
    function check(node) {
      var imgs = node.tagName === 'IMG' ? [node] : node.querySelectorAll ? node.querySelectorAll('img') : [];
      for (var i = 0; i < imgs.length; i++) {
        if (imgs[i].complete && imgs[i].naturalWidth) reveal(imgs[i]);
      }
    }
    root.addEventListener('load', function(e) {
      if (e.target && e.target.tagName === 'IMG') reveal(e.target);
    }, true);
    check(root);
    root.classList.add('fade-covers');
  })();

  // --- Hero slider (Spotlight) ---
  var heroCleanup = null;
  (function() {
    var hero = document.querySelector('.discover-hero');
    if (!hero) return;
    var track = hero.querySelector('.discover-hero-track');
    var slides = hero.querySelectorAll('.discover-hero-slide');
    if (!track || !slides.length) return;

    var current = 0;

    function setActiveSlide(i) {
      slides.forEach(function(s, idx) { s.classList.toggle('active', idx === i); });
    }

    // Movement is native scroll-snap again — the browser owns touch,
    // trackpad, mouse-wheel, momentum, and interrupted gestures, all of
    // which we'd been reimplementing by hand (and re-breaking) one input
    // device at a time. goToSlide() only asks the browser to scroll there;
    // it deliberately does NOT set `current` itself. See updateActiveFromScroll
    // below for why — setting it here would make that function's
    // already-there guard clause skip applying the update.
    function goToSlide(i) {
      var target = (i + slides.length) % slides.length;
      slides[target].scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }

    // Clicking an inactive card brings it into focus. The active card's own
    // Read Now / Details links handle themselves normally — this handler
    // only acts while the card it's on isn't already active, so it never
    // interferes with using those.
    var slideHandlers = [];
    slides.forEach(function(s, i) {
      var handler = function(e) {
        if (s.classList.contains('active')) return;
        e.preventDefault();
        goToSlide(i);
      };
      slideHandlers.push(handler);
      s.addEventListener('click', handler);
    });

    // Which card counts as "active" is whichever one's center is closest to
    // the track's center, checked live on every 'scroll' event (rAF-
    // coalesced, not debounced) so the highlight updates the moment the
    // closest card changes — while the scroll/snap is still moving, not
    // after it settles. scrollend is a cheap correctness backstop for
    // browsers that support it, not what drives the visible update. This
    // only moves the active-card highlight now.
    function updateActiveFromScroll() {
      var trackRect = track.getBoundingClientRect();
      var trackCenter = trackRect.left + trackRect.width / 2;
      var closestIndex = current;
      var closestDist = Infinity;
      slides.forEach(function(s, i) {
        var r = s.getBoundingClientRect();
        var dist = Math.abs((r.left + r.width / 2) - trackCenter);
        if (dist < closestDist) {
          closestDist = dist;
          closestIndex = i;
        }
      });
      if (closestIndex === current) return;
      current = closestIndex;
      setActiveSlide(current);
    }

    var scrollRaf = null;
    function onHeroTrackScroll() {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(function() {
        scrollRaf = null;
        updateActiveFromScroll();
      });
    }
    track.addEventListener('scroll', onHeroTrackScroll);
    var supportsScrollend = 'onscrollend' in window;
    if (supportsScrollend) track.addEventListener('scrollend', updateActiveFromScroll);

    setActiveSlide(0);

    heroCleanup = function() {
      track.removeEventListener('scroll', onHeroTrackScroll);
      if (supportsScrollend) track.removeEventListener('scrollend', updateActiveFromScroll);
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
      slides.forEach(function(s, i) { s.removeEventListener('click', slideHandlers[i]); });
    };
  })();

  var destroyDiscoverPage = function destroyDiscoverPage() {
    if (popoverCleanup) popoverCleanup();
    if (heroCleanup) heroCleanup();
    documentListeners.forEach(function(entry) {
      document.removeEventListener(entry.event, entry.handler);
    });
    documentListeners = [];
  };

  // Kept alive (hidden) while on another page; see books-page.js.
  destroyDiscoverPage.suspend = function() {
    documentListeners.forEach(function(entry) {
      document.removeEventListener(entry.event, entry.handler);
    });
    if (window.BookPopover) window.BookPopover.close();
  };
  destroyDiscoverPage.resume = function() {
    documentListeners.forEach(function(entry) {
      document.addEventListener(entry.event, entry.handler);
    });
  };
  return destroyDiscoverPage;
};
