window.initDiscoverPage = function() {
  var documentListeners = [];
  function addDocListener(event, handler) {
    document.addEventListener(event, handler);
    documentListeners.push({ event: event, handler: handler });
  }

  // Assigned by the hero IIFE below if a Spotlight hero exists on this page;
  // stay as no-ops otherwise. Called by the vertical section-paging block
  // further down whenever the hero scrolls into/out of view, so the
  // app-wide backdrop only shows while the hero itself is the active slide.
  var showHeroBackdrop = function() {};
  var hideHeroBackdrop = function() {};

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
      // One card at a time — matches the track's scroll-snap-type: x
      // mandatory, so a click always lands cleanly on the next snap point.
      track.scrollBy({ left: dir * (cardWidth + gap), behavior: 'smooth' });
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
    var prevBtn = hero.querySelector('.discover-hero-prev');
    var nextBtn = hero.querySelector('.discover-hero-next');
    if (!track || !slides.length) return;

    function slideImgUrl(i) {
      var slideBackdrop = slides[i] && slides[i].querySelector('.discover-hero-backdrop');
      if (!slideBackdrop) return null;
      var match = /url\(["']?([^"')]+)["']?\)/.exec(slideBackdrop.style.backgroundImage);
      return match ? match[1] : null;
    }

    // Preload every slide's backdrop image up front, slide 0 excepted (see
    // below) — without this, the first time a given image is assigned as
    // the app-wide backdrop's background-image, the browser has to
    // fetch/decode it before it can apply filter:blur()+transform:scale()
    // on top, and for a frame or two in between it can render at something
    // closer to native size before the blur/scale kicks in.
    slides.forEach(function(slide, i) {
      if (i === 0) return;
      var url = slideImgUrl(i);
      if (url) {
        var preload = new Image();
        preload.src = url;
      }
    });

    // Full-screen height is handled generically for every .discover-slide
    // (including this hero) by the vertical section-paging block below —
    // no hero-specific height sync needed here any more.

    // App-wide backdrop: injected into .app-wrapper (shared layout markup
    // that navigateAjax never touches) so it must be explicitly removed in
    // heroCleanup or it will silently persist on other pages. Two stacked
    // layers, crossfaded via the CSS opacity transition on
    // .discover-app-backdrop, kicked off the moment the closest card
    // changes during a live 'scroll' event — not gated behind waiting for
    // the scroll to fully stop, which is what made this feel sluggish
    // before (that, and the backdrop having no transition of its own to
    // begin with).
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

    // Discrete crossfade: with 2-3 cards visible at once there's no single
    // clean "from/to" pair to interpolate continuously the way there was
    // when exactly one slide filled the whole track — instead this just
    // fades from whichever card was previously active to whichever one
    // goToSlide() just made active. `instant` skips that fade for the very
    // first reveal (see below) — fading in from nothing over 0.35s on a
    // fresh page load reads as "still not showing the cover", not as a
    // smooth transition, since there's no previous cover it's visibly
    // replacing yet.
    var frontLayer = null;
    function setBackdropTo(i, instant) {
      if (!appBackdropA) return;
      var incoming = frontLayer === appBackdropA ? appBackdropB : appBackdropA;
      var outgoing = frontLayer === appBackdropA ? appBackdropA : appBackdropB;
      if (instant) incoming.style.transition = 'none';
      incoming.style.backgroundImage = slideImg(i);
      incoming.style.opacity = 1;
      outgoing.style.opacity = 0;
      if (instant) {
        void incoming.offsetWidth;
        incoming.style.transition = '';
      }
      frontLayer = incoming;
    }

    // The very first reveal waits for slide 0's image to actually be loaded
    // (or already cached) before showing it — unlike every later crossfade,
    // it has had zero head start preloading, since it's the one shown
    // immediately on page load. Without this, setBackdropTo(0) would assign
    // a background-image the browser hasn't fetched yet, so the backdrop
    // div paints as nothing and the page's plain background color shows
    // through until the fetch finishes on its own.
    var firstUrl = slideImgUrl(0);
    if (firstUrl) {
      var firstImg = new Image();
      var firstRevealed = false;
      function revealFirstBackdrop() {
        if (firstRevealed) return;
        firstRevealed = true;
        setBackdropTo(0, true);
      }
      firstImg.onload = revealFirstBackdrop;
      firstImg.onerror = revealFirstBackdrop;
      firstImg.src = firstUrl;
      if (firstImg.complete) revealFirstBackdrop();
    } else {
      setBackdropTo(0, true);
    }

    // Exposed to the vertical section-paging block below, so it can hide
    // this backdrop when the hero scrolls out of view and restore it when
    // scrolled back to it — without re-triggering a crossfade, since the
    // active card (and therefore the image) hasn't necessarily changed.
    hideHeroBackdrop = function() {
      if (frontLayer) frontLayer.style.opacity = 0;
    };
    showHeroBackdrop = function() {
      if (frontLayer) frontLayer.style.opacity = 1;
    };

    if (slides.length < 2) {
      heroCleanup = function() {
        if (appBackdropA) appBackdropA.remove();
        if (appBackdropB) appBackdropB.remove();
      };
      return;
    }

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

    function onPrev() { goToSlide(current - 1); }
    function onNext() { goToSlide(current + 1); }
    if (prevBtn) prevBtn.addEventListener('click', onPrev);
    if (nextBtn) nextBtn.addEventListener('click', onNext);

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
    // coalesced, not debounced) so the highlight and backdrop update the
    // moment the closest card changes — while the scroll/snap is still
    // moving, not after it settles. scrollend is a cheap correctness
    // backstop for browsers that support it, not what drives the visible
    // update.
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
      setBackdropTo(current);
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
      if (prevBtn) prevBtn.removeEventListener('click', onPrev);
      if (nextBtn) nextBtn.removeEventListener('click', onNext);
      if (appBackdropA) appBackdropA.remove();
      if (appBackdropB) appBackdropB.remove();
    };
  })();

  // --- Hero backdrop visibility ---
  // Only the hero -> first row transition snaps now (see .discover-hero +
  // .discover-row.discover-slide in style.css); everything after that
  // scrolls freely, and the right-edge page-dot nav is gone entirely. What's
  // left here is just fading the hero's app-wide backdrop out once the hero
  // itself scrolls out of view, and back in when scrolled back to it.
  //
  // Watches only the hero, not every .discover-slide — a previous version
  // observed all of them and decided show/hide per entry ("is this the hero
  // that just crossed 50%, or some other section?"). That worked when every
  // section was forced to fill the whole viewport, since only one could
  // ever be >50% visible at a time. Now that sections size to their own
  // content, the hero and the row right after it can both be on screen at
  // once, so both could cross 50% in the same observer batch — hero fires
  // showHeroBackdrop(), then the row fires hideHeroBackdrop() right after,
  // whichever order the browser happens to report them in. Watching only
  // the hero's own ratio removes the other section from the decision
  // entirely.
  var sectionObserver = null;
  (function() {
    var wrapperEl = document.querySelector('.main-content-wrapper');
    var heroSection = document.querySelector('.discover-hero');
    if (!wrapperEl || !heroSection) return;

    sectionObserver = new IntersectionObserver(function(entries) {
      entries.forEach(function(entry) {
        if (entry.intersectionRatio > 0.5) {
          showHeroBackdrop();
        } else {
          hideHeroBackdrop();
        }
      });
    }, { root: wrapperEl, threshold: 0.5 });
    sectionObserver.observe(heroSection);
  })();

  return function destroyDiscoverPage() {
    rowScrollCleanups.forEach(function(cleanup) { cleanup(); });
    rowScrollCleanups = [];
    if (popoverCleanup) popoverCleanup();
    if (heroCleanup) heroCleanup();
    if (sectionObserver) sectionObserver.disconnect();
    documentListeners.forEach(function(entry) {
      document.removeEventListener(entry.event, entry.handler);
    });
    documentListeners = [];
  };
};
