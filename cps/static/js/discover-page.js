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

  // --- App-wide backdrop ---
  // A single blurred backdrop behind the whole page, set once from the
  // first row's (the hero/Spotlight section's) current book and left
  // alone — it deliberately does NOT track scrolling through the hero
  // carousel or the rows below. It used to follow whichever book was
  // nearest the viewport center as you scrolled, but that read as the
  // whole page's background restlessly changing underneath you rather
  // than a calm, ambient backdrop.
  var appWrapper = document.querySelector('.app-wrapper');
  var appBackdrop = null;
  if (appWrapper) {
    appBackdrop = document.createElement('div');
    appBackdrop.className = 'discover-app-backdrop';
    appWrapper.insertBefore(appBackdrop, appWrapper.firstChild);
  }

  // Waits for the image to actually be loaded (or already cached) before
  // applying it, so the backdrop div doesn't end up with a
  // background-image the browser hasn't fetched yet and paint as nothing.
  function setBackdropImage(cssUrl) {
    if (!appBackdrop || !cssUrl) return;
    var match = /url\(["']?([^"')]+)["']?\)/.exec(cssUrl);
    var rawUrl = match ? match[1] : null;

    function apply() {
      appBackdrop.style.backgroundImage = cssUrl;
      appBackdrop.style.opacity = 1;
    }

    if (!rawUrl) { apply(); return; }
    var img = new Image();
    var done = false;
    function finish() {
      if (done) return;
      done = true;
      apply();
    }
    img.onload = finish;
    img.onerror = finish;
    img.src = rawUrl;
    if (img.complete) finish();
  }

  // --- Hero slider (Spotlight) ---
  var heroCleanup = null;
  (function() {
    var hero = document.querySelector('.discover-hero');
    if (!hero) return;
    var track = hero.querySelector('.discover-hero-track');
    var slides = hero.querySelectorAll('.discover-hero-slide');
    if (!track || !slides.length) return;

    function slideImg(i) {
      var slideBackdrop = slides[i] && slides[i].querySelector('.discover-hero-backdrop');
      return slideBackdrop ? slideBackdrop.style.backgroundImage : '';
    }
    function slideImgUrl(i) {
      var match = /url\(["']?([^"')]+)["']?\)/.exec(slideImg(i) || '');
      return match ? match[1] : null;
    }

    // Fire-and-forget preload for every slide so filter:blur()+
    // transform:scale() never has to wait on a fetch/decode once a card
    // becomes active. setBackdropImage's own load-check is what guarantees
    // correctness even if a slide hasn't finished preloading yet; this is
    // just a head start.
    slides.forEach(function(slide, i) {
      var url = slideImgUrl(i);
      if (url) {
        var preload = new Image();
        preload.src = url;
      }
    });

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
    // only moves the active-card highlight now — the app-wide backdrop is
    // set once below and doesn't follow the carousel.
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
    setBackdropImage(slideImg(0));

    heroCleanup = function() {
      track.removeEventListener('scroll', onHeroTrackScroll);
      if (supportsScrollend) track.removeEventListener('scrollend', updateActiveFromScroll);
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
      slides.forEach(function(s, i) { s.removeEventListener('click', slideHandlers[i]); });
    };
  })();

  return function destroyDiscoverPage() {
    if (popoverCleanup) popoverCleanup();
    if (heroCleanup) heroCleanup();
    if (appBackdrop) appBackdrop.remove();
    documentListeners.forEach(function(entry) {
      document.removeEventListener(entry.event, entry.handler);
    });
    documentListeners = [];
  };
};
