window.initDiscoverPage = function() {
  var documentListeners = [];
  function addDocListener(event, handler) {
    document.addEventListener(event, handler);
    documentListeners.push({ event: event, handler: handler });
  }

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
        if (!detailUrl) return;
        if (window.openOverlayPage) {
          window.openOverlayPage(detailUrl);
        } else {
          window.location.href = detailUrl;
        }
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
