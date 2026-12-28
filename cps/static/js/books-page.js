// Books page initialization — called on full page load and after AJAX navigation
window.initBooksPage = function() {
  var documentListeners = [];

  function addDocListener(event, handler, capture) {
    document.addEventListener(event, handler, capture);
    documentListeners.push({ event: event, handler: handler, capture: capture });
  }

  // --- Infinite Scroll, Filters, Sort ---
  (function() {
    var grid = document.querySelector('.books-grid');
    var wrapper = document.querySelector('.main-content');
    var spinner = document.getElementById('books-loading');
        var filterContainer = document.getElementById('sidebar-filters');
    var searchInput = document.getElementById('live-search');
    var sortDropdown = document.querySelector('.sort-dropdown');
    var sortPopover = document.querySelector('.sort-popover');
    var filtersToggleBtn = document.getElementById('mobile-filters-toggle');
    var viewToggle = document.getElementById('books-view-toggle');
    if (!grid || !wrapper || !spinner) return;

    var loading = false;
    var currentSort = sortDropdown ? (sortDropdown.dataset.currentSort || 'new') : 'new';
    // Reassigned below if the sort dropdown exists; kept as a no-op
    // otherwise so fetchFiltered() can always call it safely.
    var updateActiveOption = function() {};

    var statusText = document.getElementById('books-status-text');
    var statusClear = document.getElementById('books-status-clear');

    function updateFiltersIndicator(active) {
      if (filtersToggleBtn) filtersToggleBtn.classList.toggle('has-active-filters', !!active);
    }

    // "Remove Filters" shows while any filter checkbox or search term is applied.
    function updateStatusClear() {
      var active = (filterContainer && filterContainer.querySelector('input[type="checkbox"]:checked')) ||
                   (searchInput && searchInput.value.trim());
      if (statusClear) statusClear.hidden = !active;
    }
    if (statusClear) statusClear.addEventListener('click', clearAllFilters);

    // The status line is "typed" in when the page appears (first load or
    // arriving from another page): the filter name, then the count, each
    // revealed left to right in one step per character. Later updates (a
    // filter change) just swap the text.
    (function() {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var PER_CHAR = 28;   // ms per character
      var delay = 350;     // after the action bar has started fading in
      [document.getElementById('books-status-label'), statusText].forEach(function(el) {
        var n = el ? (el.textContent || '').trim().length : 0;
        if (!n) return;
        el.style.setProperty('--type-n', n);
        el.style.setProperty('--type-ms', (n * PER_CHAR) + 'ms');
        el.style.setProperty('--type-delay', delay + 'ms');
        el.classList.add('status-typing');
        el.addEventListener('animationend', function done() {
          el.classList.remove('status-typing');
          el.removeEventListener('animationend', done);
        });
        delay += n * PER_CHAR;
      });
    })();

    // --- Grid/Table view toggle ---
    var VIEW_KEY = 'booksView';

    // An explicit ?view= in the URL always wins over localStorage — that's
    // what makes a bookmarked/shared link reproduce the exact view it was
    // saved with, rather than whatever view the visiting browser last used.
    function viewFromUrl() {
      var v = new URLSearchParams(window.location.search).get('view');
      return (v === 'list' || v === 'grid') ? v : null;
    }

    function applyView(view) {
      grid.classList.toggle('view-list', view === 'list');
      if (viewToggle) {
        viewToggle.dataset.view = view;
        viewToggle.querySelectorAll('.view-toggle-btn').forEach(function(btn) {
          btn.setAttribute('aria-pressed', btn.dataset.view === view ? 'true' : 'false');
        });
      }
      localStorage.setItem(VIEW_KEY, view);

      // Keep the URL's own ?view= in sync (preserving any existing sort/
      // filter/search params) so the address bar always reflects exactly
      // what's on screen, ready to bookmark at any point — not just right
      // after clicking the toggle.
      var params = new URLSearchParams(window.location.search);
      params.set('view', view);
      var newUrl = window.location.pathname + '?' + params.toString();
      if (newUrl !== window.location.pathname + window.location.search) {
        history.replaceState(null, '', newUrl);
      }
    }
    applyView(viewFromUrl() || localStorage.getItem(VIEW_KEY) || 'grid');

    if (viewToggle) {
      // The whole control is one target: a click anywhere on it (either
      // icon, or the pill around them) flips to the other view.
      viewToggle.addEventListener('click', function() {
        applyView(grid.classList.contains('view-list') ? 'grid' : 'list');
      });

      // Keyboard: "V" flips between grid and list (not while typing, and
      // not with Ctrl/Cmd/Alt held).
      addDocListener('keydown', function(e) {
        if (e.key.toLowerCase() !== 'v' || e.ctrlKey || e.metaKey || e.altKey) return;
        var t = e.target;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        e.preventDefault();
        applyView(grid.classList.contains('view-list') ? 'grid' : 'list');
      });
    }

    // List-view column headers: every column sorts. The first click uses
    // the column's usual order (A–Z, newest, most progress...), each
    // click after that reverses it. Same currentSort/fetchFiltered flow as
    // the Sort menu; delegated on grid since the header row (like every
    // book row) gets replaced wholesale by fetchFiltered().
    grid.addEventListener('click', function(e) {
      var headerBtn = e.target.closest('.col-sort');
      if (!headerBtn) return;
      var first = headerBtn.dataset.sortFirst;
      var second = headerBtn.dataset.sortSecond;
      currentSort = currentSort === first ? second : first;
      if (sortDropdown) sortDropdown.dataset.currentSort = currentSort;
      updateActiveOption();
      fetchFiltered();
    });

    initListColumns(grid);
    var selection = initSelection(grid);

    // --- Infinite Scroll ---
    function loadMore(callback) {
      var nextUrl = grid.dataset.nextUrl;
      if (!nextUrl || loading) { if (callback) callback(false); return; }

      loading = true;
      spinner.style.display = 'flex';

      fetch(nextUrl)
        .then(function(r) { return r.text(); })
        .then(function(html) {
          var doc = new DOMParser().parseFromString(html, 'text/html');
          var newGrid = doc.querySelector('.books-grid');
          if (!newGrid) { done(false); return; }

          newGrid.querySelectorAll('.book-cover').forEach(function(cover) {
            grid.appendChild(cover);
          });
          selection.sync();

          var newNext = newGrid.dataset.nextUrl;
          if (newNext) {
            grid.dataset.nextUrl = newNext;
          } else {
            delete grid.dataset.nextUrl;
          }
          done(true);
        })
        .catch(function() { done(false); });

      function done(loaded) {
        spinner.style.display = 'none';
        loading = false;
        if (callback) callback(loaded);
      }
    }

    wrapper.addEventListener('scroll', function() {
      if (wrapper.scrollHeight - wrapper.scrollTop - wrapper.clientHeight < 300) {
        loadMore();
      }
    });

    // Action bar: clear buttons with theme-contrast ink while the grid is
    // scrolled to the very top (they sit straight on the theme color
    // there), back to the frosted pills once covers pass under them.
    var contentArea = wrapper.closest('.main-content-area');
    var actionBar = contentArea && contentArea.querySelector(':scope > .action-bar');
    if (actionBar) {
      var syncActionBarTop = function() {
        actionBar.classList.toggle('at-top', wrapper.scrollTop <= 2);
      };
      wrapper.addEventListener('scroll', syncActionBarTop, { passive: true });
      syncActionBarTop();
    }

    // Pre-check filter checkboxes from URL params
    if (filterContainer) {
      var urlParams = new URLSearchParams(window.location.search);
      filterContainer.querySelectorAll('input[type="checkbox"]').forEach(function(cb) {
        var type = cb.dataset.filterType;
        var paramVal = urlParams.get(type);
        if (!paramVal) return;
        var values = paramVal.split(',');
        var cbVal = cb.dataset.filterId || cb.dataset.filterValue;
        if (values.indexOf(cbVal) !== -1) {
          cb.checked = true;
        }
      });
      var hasChecked = filterContainer.querySelector('input[type="checkbox"]:checked');
      updateFiltersIndicator(hasChecked);
      // Applied filters first (layout.html reorderFilters).
      if (window.reorderFilters) window.reorderFilters(filterContainer);
    }

    updateStatusClear();

    // --- Filter Logic ---
    function getActiveFilters() {
      var filters = {};
      if (!filterContainer) return filters;
      var checked = filterContainer.querySelectorAll('input[type="checkbox"]:checked');
      checked.forEach(function(cb) {
        var type = cb.dataset.filterType;
        var val = cb.dataset.filterId || cb.dataset.filterValue;
        if (!filters[type]) filters[type] = [];
        filters[type].push(val);
      });
      return filters;
    }

    function buildFilterUrl(sortParam) {
      var filters = getActiveFilters();
      var params = [];
      if (sortParam) params.push('sort=' + sortParam);
      for (var type in filters) {
        params.push(type + '=' + filters[type].join(','));
      }
      var term = searchInput ? searchInput.value.trim() : '';
      if (term) params.push('query=' + encodeURIComponent(term));
      // Always explicit (not just when 'list') so a bookmarked grid-view
      // link can't get reinterpreted as list view by some other device's
      // localStorage — see viewFromUrl()/applyView() above.
      params.push('view=' + (grid.classList.contains('view-list') ? 'list' : 'grid'));
      return '/books?' + params.join('&');
    }

    var activeController = null;

    function fetchFiltered() {
      var hasFilters = Object.keys(getActiveFilters()).length > 0;
      updateStatusClear();
      updateFiltersIndicator(hasFilters);
      if (spinner) spinner.style.display = 'flex';

      if (activeController) activeController.abort();
      activeController = new AbortController();

      var filterUrl = buildFilterUrl(currentSort);
      if (location.pathname + location.search !== filterUrl) history.pushState(null, '', filterUrl);
      fetch(filterUrl, { signal: activeController.signal })
        .then(function(r) { return r.text(); })
        .then(function(html) {
          var doc = new DOMParser().parseFromString(html, 'text/html');
          var newGrid = doc.querySelector('.books-grid');
          if (!newGrid) return;

          var newStatus = doc.getElementById('books-status-text');
          if (newStatus && statusText) statusText.textContent = newStatus.textContent;
          var newLabel = doc.getElementById('books-status-label');
          var statusLabel = document.getElementById('books-status-label');
          if (newLabel && statusLabel) statusLabel.textContent = newLabel.textContent;
          updateStatusClear();

          grid.style.transition = 'opacity 0.15s ease';
          grid.style.opacity = '0';

          setTimeout(function() {
            grid.innerHTML = newGrid.innerHTML;

            var newNext = newGrid.dataset.nextUrl;
            if (newNext) {
              grid.dataset.nextUrl = newNext;
            } else {
              delete grid.dataset.nextUrl;
            }

            var saved = localStorage.getItem('bookbag.coverSize');
            if (saved) grid.style.setProperty('--cover-size', saved + 'px');

            // The header row (like every book row) was just replaced by
            // the innerHTML swap above — re-mark whichever column is
            // active on the fresh DOM, and which books are checked.
            updateActiveOption();
            selection.sync();

            grid.style.opacity = '1';
            setTimeout(function() { grid.style.transition = ''; }, 150);
            if (spinner) spinner.style.display = 'none';
          }, 150);
        })
        .catch(function() {
          if (spinner) spinner.style.display = 'none';
        });
    }

    // Empty shelf dialog
    var emptyShelfDialog = document.getElementById('empty-shelf-dialog');
    var emptyShelfHeading = document.getElementById('empty-shelf-heading');

    function showEmptyShelfDialog(name) {
      if (!emptyShelfDialog) return;
      emptyShelfHeading.textContent = '"' + name + '" is empty';
      emptyShelfDialog.style.display = '';
    }

    function hideEmptyShelfDialog() {
      if (emptyShelfDialog) emptyShelfDialog.style.display = 'none';
    }

    if (emptyShelfDialog) {
      emptyShelfDialog.querySelector('.dialog-close').addEventListener('click', hideEmptyShelfDialog);
      emptyShelfDialog.addEventListener('click', function(e) {
        if (e.target === emptyShelfDialog) hideEmptyShelfDialog();
      });
      addDocListener('keydown', function(e) {
        if (e.key === 'Escape' && emptyShelfDialog.style.display !== 'none') hideEmptyShelfDialog();
      });
    }

    // Listen for checkbox changes
    if (filterContainer) {
      filterContainer.addEventListener('change', function(e) {
        if (e.target.matches('input[type="checkbox"]')) {
          // Check if an empty shelf was just checked
          if (e.target.checked && e.target.dataset.filterType === 'shelf' && e.target.dataset.bookCount === '0') {
            e.target.checked = false;
            showEmptyShelfDialog(e.target.dataset.filterValue);
            return;
          }
          fetchFiltered();
        }
      });
    }

    // Live search (server-side with debounce)
    if (searchInput) {
      var searchTimer;
      searchInput.addEventListener('input', function() {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function() {
          fetchFiltered();
        }, 150);
      });
    }

    // --- Search collapses to an icon, expands on click / focus / "/" ---
    // Desktop: grows into a pill in place, and only collapses again when
    // it's empty (so an active search never hides its own text); the ×
    // clears it and collapses. Mobile: expands into a bar over the whole
    // action bar and collapses on blur either way (a dot on the icon then
    // shows a search is still applied).
    var searchForm = document.querySelector('.search-form');
    if (searchForm && searchInput) {
      var isMobile = function() { return window.innerWidth <= 700; };

      var syncQuery = function() {
        searchForm.classList.toggle('has-query', searchInput.value.trim() !== '');
      };
      window.__syncSearchQuery = function() {
        syncQuery();
        if (!isMobile() && document.activeElement !== searchInput && !searchInput.value) {
          searchForm.classList.remove('search-expanded');
        }
      };
      syncQuery();
      if (searchInput.value) searchForm.classList.add('search-expanded');
      searchInput.addEventListener('input', syncQuery);

      function expandSearch() {
        if (!searchForm.classList.contains('search-expanded')) {
          searchForm.classList.add('search-expanded');
        }
        if (document.activeElement !== searchInput) searchInput.focus();
      }

      searchForm.addEventListener('click', function(e) {
        if (e.target.closest('.search-close-btn')) return;
        expandSearch();
      });
      // Tabbing onto the (collapsed, invisible) input opens it too.
      searchInput.addEventListener('focus', function() {
        searchForm.classList.add('search-expanded');
      });

      // Navbar "Search" button (mobile only) — same trigger, same target.
      var navSearchBtn = document.getElementById('nav-search-toggle');
      if (navSearchBtn) navSearchBtn.addEventListener('click', expandSearch);

      searchInput.addEventListener('blur', function() {
        if (isMobile() || !searchInput.value) searchForm.classList.remove('search-expanded');
      });

      // Desktop ×: clear the search (re-running the grid without it) and
      // collapse. Mobile keeps it inert — see below.
      var closeBtn = searchForm.querySelector('.search-close-btn');
      if (closeBtn) {
        closeBtn.addEventListener('mousedown', function(e) {
          // Keep focus in the input until the click decides what to do.
          if (!isMobile()) e.preventDefault();
        });
        closeBtn.addEventListener('click', function(e) {
          if (isMobile()) return;
          e.stopPropagation();
          if (searchInput.value) {
            searchInput.value = '';
            searchInput.dispatchEvent(new Event('input', { bubbles: true }));
          }
          searchInput.blur();
          searchForm.classList.remove('search-expanded');
        });
      }

      // On mobile #search-close-btn is intentionally inert — closing happens via blur
      // (tapping away or the magnifying glass) or Escape, handled elsewhere.

      // Tapping outside the expanded search bar should just close it, not
      // also activate whatever's underneath (e.g. opening a book whose
      // cover happens to be where the tap landed). pointerdown and click are
      // two separate events — stopping the pointerdown doesn't touch the
      // click that follows it, and by the time that click fires, blur()
      // has already removed search-expanded, so re-checking state at click
      // time is too late to tell it apart from a normal tap. suppressNextClick
      // instead captures the decision at pointerdown, before anything
      // changes, and the click listener just acts on that regardless of
      // what the DOM looks like by then.
      var suppressNextClick = false;
      addDocListener('pointerdown', function(e) {
        if (window.innerWidth > 700) return;
        if (!searchForm.classList.contains('search-expanded')) return;
        if (searchForm.contains(e.target)) return;
        suppressNextClick = true;
        e.preventDefault();
        e.stopPropagation();
        searchInput.blur();
      }, true);
      addDocListener('click', function(e) {
        if (!suppressNextClick) return;
        suppressNextClick = false;
        e.preventDefault();
        e.stopPropagation();
      }, true);
    }

    // // Client-side search (commented out — may revisit for hybrid approach)
    // if (searchInput) {
    //   var searchTimer;
    //   searchInput.addEventListener('input', function() {
    //     clearTimeout(searchTimer);
    //     searchTimer = setTimeout(function() {
    //       var term = searchInput.value.trim().toLowerCase();
    //       grid.querySelectorAll('.book-cover').forEach(function(cover) {
    //         if (!term) { cover.style.display = ''; return; }
    //         var title = (cover.dataset.title || '').toLowerCase();
    //         var author = (cover.dataset.author || '').toLowerCase();
    //         cover.style.display = (title.indexOf(term) !== -1 || author.indexOf(term) !== -1) ? '' : 'none';
    //       });
    //     }, 150);
    //   });
    // }

    function clearAllFilters() {
      if (filterContainer) {
        filterContainer.querySelectorAll('input[type="checkbox"]:checked').forEach(function(cb) {
          cb.checked = false;
        });
      }
      if (searchInput) {
        searchInput.value = '';
        if (window.__syncSearchQuery) window.__syncSearchQuery();
      }
      if (window.reorderFilters) window.reorderFilters(filterContainer);
      fetchFiltered();
    }
    // The navbar's Books button (layout.html) calls this when you're already
    // on the page, at the top: back to the plain, unfiltered book list.
    window.clearBooksFilters = clearAllFilters;

    // --- Sort Handler ---
    // The Sort pill reads "<arrow> <name>" (e.g. "↓ Last Read"). Clicking
    // the arrow flips the direction straight away: it switches to the
    // other option with the same short name (data-short); clicking the
    // name opens the menu.
    if (sortDropdown && sortPopover) {
      var sortButtonLabel = sortDropdown.querySelector('.sort-button');

      function oppositeOf(sort) {
        var current = sortPopover.querySelector('.sort-option[data-sort="' + sort + '"]');
        if (!current || !current.dataset.short) return null;
        var match = null;
        sortPopover.querySelectorAll('.sort-option').forEach(function(btn) {
          if (btn !== current && btn.dataset.short === current.dataset.short) match = btn;
        });
        return match;
      }

      updateActiveOption = function() {
        var activeShort = 'Sort';
        var activeArrow = '';
        sortPopover.querySelectorAll('.sort-option').forEach(function(btn) {
          var isActive = btn.dataset.sort === currentSort;
          btn.style.display = isActive ? 'none' : '';
          if (isActive) {
            activeShort = btn.dataset.short || btn.textContent.trim();
            activeArrow = btn.dataset.dir === 'up' ? '↑' : btn.dataset.dir === 'down' ? '↓' : '';
          }
        });
        if (sortButtonLabel) {
          sortButtonLabel.textContent = '';
          var opposite = oppositeOf(currentSort);
          if (activeArrow) {
            var dir = document.createElement('span');
            dir.className = 'sort-dir';
            dir.textContent = activeArrow;
            if (opposite) {
              // A span, not a <button>: buttons aren't allowed inside
              // <summary>. Focusable and keyboard-operable by hand.
              dir.classList.add('sort-dir-toggle');
              dir.setAttribute('role', 'button');
              dir.setAttribute('tabindex', '0');
              var label = 'Reverse order: ' + opposite.textContent.trim();
              dir.setAttribute('aria-label', label);
              dir.title = label;
            }
            sortButtonLabel.appendChild(dir);
          }
          var nameEl = document.createElement('span');
          nameEl.className = 'sort-name';
          nameEl.textContent = activeShort;
          sortButtonLabel.appendChild(nameEl);
        }

        // Table-view sortable column headers mirror the same active state —
        // reusing activeArrow (derived from the matching .sort-option's own
        // data-dir above) rather than assuming asc=up/desc=down, so the
        // header arrow always agrees with the Sort dropdown's own label.
        grid.querySelectorAll('.col-sort').forEach(function(btn) {
          var cell = btn.closest('.books-grid-header-cell');
          var arrowEl = btn.querySelector('.sort-arrow');
          var isActive = btn.dataset.sortFirst === currentSort || btn.dataset.sortSecond === currentSort;
          cell.classList.toggle('sort-active', isActive);
          if (isActive) cell.setAttribute('aria-sort', activeArrow === '↑' ? 'ascending' : 'descending');
          else cell.removeAttribute('aria-sort');
          if (arrowEl) arrowEl.textContent = isActive ? activeArrow : '';
        });
      };
      updateActiveOption();

      function applySort(newSort) {
        if (!newSort || newSort === currentSort) return;
        sortDropdown.removeAttribute('open');
        currentSort = newSort;
        sortDropdown.dataset.currentSort = newSort;
        updateActiveOption();
        fetchFiltered();
      }

      sortPopover.addEventListener('click', function(e) {
        var btn = e.target.closest('.sort-option');
        if (btn) applySort(btn.dataset.sort);
      });

      function reverseSort() {
        var opposite = oppositeOf(currentSort);
        if (opposite) applySort(opposite.dataset.sort);
      }

      if (sortButtonLabel) {
        // preventDefault keeps the <summary> from toggling the menu;
        // stopPropagation keeps the popover manager's summary-click
        // handler out of it.
        sortButtonLabel.addEventListener('click', function(e) {
          if (!e.target.closest('.sort-dir-toggle')) return;
          e.preventDefault();
          e.stopPropagation();
          reverseSort();
        });
        sortButtonLabel.addEventListener('keydown', function(e) {
          if (!e.target.closest('.sort-dir-toggle')) return;
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          e.stopPropagation();
          reverseSort();
          // The label was rebuilt; keep focus on the new arrow.
          var again = sortButtonLabel.querySelector('.sort-dir-toggle');
          if (again) again.focus();
        });
        // Space on a focused <summary> toggles it on keyup in some browsers.
        sortButtonLabel.addEventListener('keyup', function(e) {
          if (e.target.closest('.sort-dir-toggle') && e.key === ' ') e.preventDefault();
        });
      }
    }
  })();


  // --- Book Popover ---
  // The popover itself is global (static/js/book-popover.js); this just
  // opens it for covers in the grid. In grid view on desktop it's anchored
  // beside the cover (scrolled to the middle first so it has room); in list
  // view and on mobile it opens centered / as a bottom sheet.
  (function() {
    var grid = document.querySelector('.books-grid');
    if (!grid || !window.BookPopover) return;

    // Scroll just enough that the enlarged cover (a two-by-two or
    // three-by-three block of the grid, growing down from the cover or up
    // from it — see
    // book-popover.js zoomTarget) fits on screen, so it lines up exactly
    // with the rows it covers.
    function scrollToCover(cover, callback) {
      var wrapper = document.querySelector('.main-content');
      if (!wrapper) { callback(); return; }
      var EDGE = 8;
      var card = cover.getBoundingClientRect();
      var visual = cover.querySelector('img, .book-cover-fallback');
      var rect = visual ? visual.getBoundingClientRect() : card;
      var rowGap = parseFloat(getComputedStyle(grid).rowGap) || 0;
      var span = window.BookPopover.zoomSpan ? window.BookPopover.zoomSpan(cover) : 2;
      var blockH = rect.height + (span - 1) * (card.height + rowGap);
      var wr = wrapper.getBoundingClientRect();
      // The enlarged cover (and the popover beside it) stay below the
      // action bar (book-popover.js topLimit), so count only the area
      // under it as visible.
      var bar = document.querySelector('.app-wrapper > .main-content-area > .action-bar');
      var barRect = bar && bar.getBoundingClientRect();
      var topLimit = barRect && barRect.height ? Math.max(EDGE, barRect.bottom) : EDGE;
      var visTop = Math.max(wr.top, topLimit);
      var visBottom = Math.min(wr.bottom, window.innerHeight);
      var vh = window.innerHeight;

      function fitsAfter(off) {
        var top = rect.top - off;
        var bottom = rect.bottom - off;
        if (top < visTop || bottom > visBottom) return false; // cover itself on screen
        return top + blockH <= vh - EDGE || bottom - blockH >= topLimit;
      }

      var offset = 0;
      if (!fitsAfter(0)) {
        var down = rect.top + blockH - (vh - EDGE);   // align so it grows down
        var up = rect.bottom - blockH - topLimit;     // align so it grows up
        var options = [down, up].filter(fitsAfter);
        if (options.length) {
          offset = options.reduce(function(a, b) { return Math.abs(a) <= Math.abs(b) ? a : b; });
        } else {
          // Block taller than the screen: just center the cover.
          offset = (rect.top + rect.height / 2) - (wr.top + wr.height / 2);
        }
      }

      if (Math.abs(offset) < 1) {
        callback();
        return;
      }

      var duration = 75;
      var start = wrapper.scrollTop;
      var startTime = null;

      function step(time) {
        if (!startTime) startTime = time;
        var t = Math.min((time - startTime) / duration, 1);
        var ease = t * (2 - t); // ease-out
        wrapper.scrollTop = start + offset * ease;
        if (t < 1) {
          requestAnimationFrame(step);
        } else {
          requestAnimationFrame(callback);
        }
      }
      requestAnimationFrame(step);
    }

    // Event delegation - works for covers loaded by infinite scroll too
    grid.addEventListener('click', function(e) {
      // The checkbox column selects; it doesn't open the book.
      if (e.target.closest('.book-row-select')) return;
      var cover = e.target.closest('.book-cover');
      if (!cover || !cover.dataset.bookId) return;
      e.stopPropagation();
      if (window.BookPopover.isOpenFor(cover)) {
        window.BookPopover.close();
        return;
      }
      var opts = {
        preview: { title: cover.dataset.title, author: cover.dataset.author },
        // List view: shown beside the popover straight away, from the
        // row's thumbnail, while the full cover loads.
        coverFrom: cover
      };
      if (window.innerWidth <= 700 || grid.classList.contains('view-list')) {
        window.BookPopover.open(cover.dataset.bookId, opts);
        return;
      }
      opts.anchor = cover;
      scrollToCover(cover, function() { window.BookPopover.open(cover.dataset.bookId, opts); });
    });
  })();


  // Covers fade in as they load (instead of popping in one by one as the
  // images arrive): the stylesheet hides covers only once .fade-covers is
  // set here, and each image gets .img-in when it has loaded.
  (function() {
    var grid = document.querySelector('.books-grid');
    if (!grid) return;
    // Only while the document is still loading (the app's first load): moving
    // between pages (Books <-> Explore) shows covers as they are, with no
    // hide-then-fade flicker.
    if (document.readyState === 'complete') return;
    function reveal(img) { img.classList.add('img-in'); }
    function check(root) {
      var imgs = root.tagName === 'IMG' ? [root] : root.querySelectorAll ? root.querySelectorAll('img') : [];
      for (var i = 0; i < imgs.length; i++) {
        if (imgs[i].complete && imgs[i].naturalWidth) reveal(imgs[i]);
      }
    }
    // Image load events don't bubble; capture them on the grid.
    grid.addEventListener('load', function(e) {
      if (e.target && e.target.tagName === 'IMG') reveal(e.target);
    }, true);
    // Rows added by infinite scroll or a filter change; any that are
    // already cached won't fire load again.
    new MutationObserver(function(muts) {
      muts.forEach(function(m) {
        for (var i = 0; i < m.addedNodes.length; i++) {
          if (m.addedNodes[i].nodeType === 1) check(m.addedNodes[i]);
        }
      });
    }).observe(grid, { childList: true, subtree: true });
    check(grid);
    grid.classList.add('fade-covers');
  })();

  // Upload: handled by the global upload queue (static/js/upload-queue.js).
  // This page's action bar was just (re)built — draw any uploads in
  // progress or finished into it.
  if (window.UploadQueue) window.UploadQueue.render();


  // Cover Size Slider
  (function() {
    var slider = document.getElementById('cover-size-slider');
    var grid = document.querySelector('.books-grid');
    if (!slider || !grid) return;

    // Sizes saved under the old key were picked against the old, larger
    // range and default — drop them so everyone starts from the new default.
    try { localStorage.removeItem('coverSize'); } catch (e) {}

    var saved = localStorage.getItem('bookbag.coverSize');
    if (saved) {
      slider.value = saved;
      grid.style.setProperty('--cover-size', saved + 'px');
    }

    slider.addEventListener('input', function() {
      grid.style.setProperty('--cover-size', this.value + 'px');
    });

    slider.addEventListener('change', function() {
      localStorage.setItem('bookbag.coverSize', this.value);
    });

    // − / + step the slider the same way dragging it does.
    function stepCoverSize(dir) {
      slider.value = Math.min(+slider.max, Math.max(+slider.min, +slider.value + dir * 30));
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    }
    document.querySelectorAll('.cover-size-step').forEach(function(btn) {
      btn.addEventListener('click', function() {
        stepCoverSize(parseInt(btn.dataset.step, 10));
      });
    });

    // Keyboard: "+" / "=" bigger, "-" smaller. Grid view only (the slider is
    // hidden in list view), never while typing, and leaves Ctrl/Cmd +/-
    // alone so browser zoom still works.
    addDocListener('keydown', function(e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      var dir = (e.key === '+' || e.key === '=') ? 1 : (e.key === '-' || e.key === '_') ? -1 : 0;
      if (!dir) return;
      var t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) && t !== slider) return;
      if (grid.classList.contains('view-list') || slider.offsetParent === null) return;
      e.preventDefault();
      stepCoverSize(dir);
    });
  })();


  // --- Pin Filters to Sidebar ---
  (function() {
    var pinBtn = document.getElementById('filter-pin-btn');
    var closeBtn = document.getElementById('mobile-filters-close');
    var filterDetails = document.querySelector('.filter-options-dropdown');
    var popover = filterDetails ? filterDetails.querySelector('.filter-options-popover') : null;
    var sidebar = document.getElementById('page-sidebar');
    var sidebarMount = document.getElementById('sidebar-filters-mount');
    var content = document.getElementById('filter-content-mount');
    if (!pinBtn || !closeBtn || !filterDetails || !popover || !sidebar || !sidebarMount || !content) return;

    // Applied filters move to the top of their lists (layout.html
    // reorderFilters), but only while nobody is clicking in them: when the
    // popover closes, or the mouse leaves the pinned sidebar. Touch
    // pointers "leave" the moment a finger lifts, so they're ignored.
    function reorder() {
      if (window.reorderFilters) window.reorderFilters(document.getElementById('sidebar-filters'));
    }
    filterDetails.addEventListener('toggle', function() {
      if (!filterDetails.open) reorder();
    });
    var mouseInside = false;
    content.addEventListener('pointerenter', function(e) {
      if (e.pointerType === 'mouse') mouseInside = true;
    });
    content.addEventListener('pointerleave', function(e) {
      if (e.pointerType !== 'mouse') return;
      mouseInside = false;
      if (sidebar.classList.contains('sidebar-open')) reorder();
    });
    // Keyboard: tabbing out of the pinned sidebar. (Clicking blank space
    // inside it also blurs, hence the mouseInside check.)
    content.addEventListener('focusout', function(e) {
      if (!mouseInside && sidebar.classList.contains('sidebar-open') && !content.contains(e.relatedTarget)) reorder();
    });

    function pin() {
      filterDetails.removeAttribute('open');
      filterDetails.style.display = 'none';
      sidebarMount.appendChild(content);
      sidebar.classList.add('sidebar-open');
    }

    function unpin() {
      sidebar.classList.remove('sidebar-open');
      popover.appendChild(content);
      filterDetails.style.display = '';
      reorder();
    }

    pinBtn.addEventListener('click', function(e) {
      e.preventDefault();
      pin();
    });

    closeBtn.addEventListener('click', unpin);
  })();


  // Keyboard shortcuts
  addDocListener('keydown', function(e) {
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      var tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
      e.preventDefault();
      var si = document.getElementById('live-search');
      if (si) {
        var sf = document.querySelector('.search-form');
        if (sf) sf.classList.add('search-expanded');
        si.focus();
      }
    }
    if (e.key === 'Escape' && e.target.id === 'live-search') {
      // The blur handler collapses it (on desktop only when it's empty).
      e.target.blur();
    }
  });


  // --- List view columns ---
  // Which columns are shown and how wide they are (books_columns.html
  // lists them; the Columns menu in the action bar picks them). Saved on
  // this device. The table always fills the width, like the grid: until a
  // column is resized, Title and Author share the spare width; after
  // that, every column keeps its share (a column twice as wide as another
  // stays twice as wide as the window changes). Only when the columns
  // don't fit at their saved widths does the table scroll sideways.
  // Applied as a <style> (grid track list plus rules hiding the other
  // columns), so rows added later by infinite scroll or a new search
  // follow it with no extra work.
  function initListColumns(grid) {
    var KEY = 'bookbag.listColumns';
    var MIN_W = 56;
    var MAX_W = 800;
    var GAP = 12;
    var chooser = document.getElementById('columns-dropdown');
    var inputs = chooser ? Array.prototype.slice.call(chooser.querySelectorAll('input[data-col]')) : [];
    // The checkbox and cover columns have fixed widths; the rest come
    // from books_columns.html.
    var defs = inputs.filter(function(i) { return i.dataset.col !== 'select' && i.dataset.col !== 'cover'; }).map(function(i) {
      return { key: i.dataset.col, width: parseInt(i.dataset.width, 10) || 140, shown: i.defaultChecked, fixed: i.disabled };
    });
    if (!defs.length) return {};

    var state = { cols: {}, widths: {} };
    try {
      var saved = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (saved && typeof saved === 'object') {
        state.cols = saved.cols && typeof saved.cols === 'object' ? saved.cols : {};
        state.widths = saved.widths && typeof saved.widths === 'object' ? saved.widths : {};
      }
    } catch (e) {}

    function save() {
      try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
    }

    function isShown(key) {
      if (key === 'title') return true;
      if (key in state.cols) return !!state.cols[key];
      if (key === 'select' || key === 'cover') return true;
      var def = defs.filter(function(d) { return d.key === key; })[0];
      return def ? def.shown : false;
    }

    function clampWidth(w) { return Math.max(MIN_W, Math.min(MAX_W, w)); }

    var styleEl = document.getElementById('books-columns-style');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'books-columns-style';
      document.head.appendChild(styleEl);
    }

    function render() {
      var frozen = Object.keys(state.widths).length > 0;
      var tracks = [];
      var hidden = [];
      var min = 32; // the rows' side padding
      var count = 0;
      function add(track, width) { tracks.push(track); min += width; count++; }
      if (isShown('select')) add('28px', 28); else hidden.push('select');
      if (isShown('cover')) add('44px', 44); else hidden.push('cover');
      defs.forEach(function(d) {
        if (!isShown(d.key)) { hidden.push(d.key); return; }
        var w = clampWidth(state.widths[d.key] || d.width);
        // At least its width; any spare width shared in proportion to it
        // (or, before any resizing, to Title and Author only).
        if (frozen) add('minmax(' + w + 'px, ' + w + 'fr)', w);
        else if (d.key === 'title') add('minmax(' + w + 'px, 2.2fr)', w);
        else if (d.key === 'author') add('minmax(' + w + 'px, 1.4fr)', w);
        else add(w + 'px', w);
      });
      min += GAP * (count - 1);
      var css = '@media (min-width: 701px) {\n' +
        '  .books-grid.view-list { --table-columns: ' + tracks.join(' ') + ' !important; --table-min: ' + min + 'px; }\n';
      if (hidden.length) {
        var selectors = hidden.map(function(k) {
          return '.books-grid.view-list [data-col="' + k + '"]';
        });
        // The cover in each row is the image itself (or the stand-in shown
        // when it fails to load), which has no data-col.
        if (hidden.indexOf('cover') !== -1) {
          selectors.push('.books-grid.view-list .book-cover > img',
                         '.books-grid.view-list .book-cover > .book-cover-fallback');
        }
        css += '  ' + selectors.join(',\n  ') + ' { display: none !important; }\n';
      }
      styleEl.textContent = css + '}\n';
      inputs.forEach(function(i) { i.checked = isShown(i.dataset.col); });
    }
    render();

    if (chooser) {
      chooser.addEventListener('change', function(e) {
        var input = e.target.closest('input[data-col]');
        if (!input || input.disabled) return;
        state.cols[input.dataset.col] = input.checked;
        save();
        render();
      });
      var reset = chooser.querySelector('.columns-reset');
      if (reset) reset.addEventListener('click', function() {
        state = { cols: {}, widths: {} };
        save();
        render();
      });
    }

    // --- Resizing: drag a column's right edge, arrow keys on it, or
    // double-click it to fit the column to its contents. ---
    function headerCell(key) { return grid.querySelector('.books-grid-header [data-col="' + key + '"]'); }

    function shownKeys() { return defs.filter(function(d) { return isShown(d.key); }).map(function(d) { return d.key; }); }

    // The on-screen width of every shown column, taken when a resize
    // starts; each step of it is worked out from this.
    function snapshot() {
      var widths = {};
      shownKeys().forEach(function(key) {
        var cell = headerCell(key);
        widths[key] = cell ? cell.getBoundingClientRect().width : clampWidth(state.widths[key] || 140);
      });
      return {
        widths: widths,
        // The table fills the width exactly (rather than overflowing it).
        fits: grid.scrollWidth <= grid.clientWidth + 1
      };
    }

    // Grows (or shrinks) a column by `delta` px from the snapshot. While
    // the table fits the window, the column to its right gives up (or
    // takes) the same width, so the edge follows the pointer and the
    // table still fills the width. When it already overflows, or for the
    // last column, the column alone changes and the table grows or
    // shrinks (scrolling sideways when wider than the window).
    function resize(key, delta, snap) {
      var keys = shownKeys();
      var i = keys.indexOf(key);
      var next = keys[i + 1];
      var widths = {};
      keys.forEach(function(k) { widths[k] = snap.widths[k]; });
      if (snap.fits && next) {
        delta = Math.max(MIN_W - widths[key], Math.min(delta, widths[next] - MIN_W));
        widths[next] -= delta;
      }
      widths[key] = Math.max(MIN_W, widths[key] + delta);
      // Rounded down to 0.1px so the widths never add up to more than the
      // room there is (which would scroll the table by a hair).
      keys.forEach(function(k) { state.widths[k] = Math.floor(widths[k] * 10) / 10; });
      render();
    }

    function fitWidth(key) {
      var widest = 0;
      var label = headerCell(key);
      var btn = label && label.querySelector('.col-sort');
      if (btn) widest = btn.scrollWidth + 16; // room for a sort arrow
      grid.querySelectorAll('.book-cover [data-col="' + key + '"]').forEach(function(cell) {
        widest = Math.max(widest, cell.scrollWidth + 2);
      });
      return Math.max(MIN_W, Math.min(widest, 600));
    }

    grid.addEventListener('pointerdown', function(e) {
      var handle = e.target.closest('.col-resize');
      if (!handle || e.button !== 0) return;
      e.preventDefault();
      var key = handle.parentElement.dataset.col;
      var snap = snapshot();
      var startX = e.clientX;
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('dragging');
      document.body.classList.add('col-resizing');
      function move(ev) { resize(key, ev.clientX - startX, snap); }
      function end() {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', end);
        handle.removeEventListener('pointercancel', end);
        handle.classList.remove('dragging');
        document.body.classList.remove('col-resizing');
        save();
      }
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
    });

    grid.addEventListener('dblclick', function(e) {
      var handle = e.target.closest('.col-resize');
      if (!handle) return;
      var key = handle.parentElement.dataset.col;
      var snap = snapshot();
      resize(key, fitWidth(key) - snap.widths[key], snap);
      save();
    });

    grid.addEventListener('keydown', function(e) {
      var handle = e.target.closest('.col-resize');
      if (!handle || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      e.preventDefault();
      var step = (e.shiftKey ? 48 : 16) * (e.key === 'ArrowLeft' ? -1 : 1);
      resize(handle.parentElement.dataset.col, step, snapshot());
      save();
    });

    return { render: render };
  }

  // --- Selecting books (list view checkboxes) ---
  // Selected books are remembered by id while on this page, so they stay
  // checked through a new sort, filter or search and as more rows load.
  // Shift-click checks or unchecks the whole run from the last one
  // clicked. The header checkbox covers the rows loaded so far. The
  // action bar shows how many are selected, with a button to clear.
  function initSelection(grid) {
    var selected = new Set();
    var pill = document.getElementById('selection-pill');
    var countEl = pill && pill.querySelector('.selection-count');
    var lastRow = null;
    var shiftHeld = false;

    function rows() { return Array.prototype.slice.call(grid.querySelectorAll('.book-cover[data-book-id]')); }

    function sync() {
      var all = rows();
      var onPage = 0;
      all.forEach(function(row) {
        var on = selected.has(row.dataset.bookId);
        var cb = row.querySelector('.book-select');
        if (cb) cb.checked = on;
        row.classList.toggle('is-selected', on);
        if (on) onPage++;
      });
      var head = grid.querySelector('.book-select-all');
      if (head) {
        head.checked = all.length > 0 && onPage === all.length;
        head.indeterminate = onPage > 0 && onPage < all.length;
      }
      if (pill) {
        pill.hidden = selected.size === 0;
        if (countEl) {
          countEl.textContent = selected.size === 1
            ? pill.dataset.labelOne
            : (pill.dataset.labelMany || '{n} selected').replace('{n}', selected.size);
        }
      }
    }

    // The click that toggles a checkbox carries the Shift key; the change
    // event that follows doesn't.
    grid.addEventListener('click', function(e) {
      if (e.target.closest('.book-row-select')) shiftHeld = e.shiftKey;
    }, true);

    grid.addEventListener('change', function(e) {
      if (e.target.classList.contains('book-select-all')) {
        var on = e.target.checked;
        rows().forEach(function(row) {
          if (on) selected.add(row.dataset.bookId); else selected.delete(row.dataset.bookId);
        });
        lastRow = null;
        sync();
        return;
      }
      if (!e.target.classList.contains('book-select')) return;
      var row = e.target.closest('.book-cover');
      var on2 = e.target.checked;
      var all = rows();
      var targets = [row];
      if (shiftHeld && lastRow && lastRow.isConnected) {
        var a = all.indexOf(lastRow);
        var b = all.indexOf(row);
        if (a !== -1 && b !== -1) targets = all.slice(Math.min(a, b), Math.max(a, b) + 1);
      }
      targets.forEach(function(r) {
        if (on2) selected.add(r.dataset.bookId); else selected.delete(r.dataset.bookId);
      });
      lastRow = row;
      shiftHeld = false;
      sync();
    });

    if (pill) {
      var clear = pill.querySelector('.selection-clear');
      if (clear) clear.addEventListener('click', function() {
        selected.clear();
        lastRow = null;
        sync();
      });
    }

    sync();
    return { sync: sync, ids: function() { return Array.from(selected); } };
  }

  // --- Cleanup function (called before AJAX page swap) ---
  var destroyBooksPage = function destroyBooksPage() {
    // Remove document-level listeners
    documentListeners.forEach(function(entry) {
      document.removeEventListener(entry.event, entry.handler, entry.capture);
    });
    documentListeners = [];

    // The action bar element outlives the page (only its contents are
    // swapped), so don't leave the at-top look on the next page.
    document.querySelectorAll('.action-bar.at-top').forEach(function(bar) {
      bar.classList.remove('at-top');
    });

    if (window.BookPopover) window.BookPopover.close();
  };

  // Leaving for Explore keeps this page alive (hidden) so coming back is
  // instant: its document-level listeners are switched off meanwhile and
  // back on when it returns (see slideToPage in layout.html).
  destroyBooksPage.suspend = function() {
    documentListeners.forEach(function(entry) {
      document.removeEventListener(entry.event, entry.handler, entry.capture);
    });
    if (window.BookPopover) window.BookPopover.close();
  };
  destroyBooksPage.resume = function() {
    documentListeners.forEach(function(entry) {
      document.addEventListener(entry.event, entry.handler, entry.capture);
    });
  };
  return destroyBooksPage;
};
