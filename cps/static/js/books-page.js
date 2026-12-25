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
    var clearBtn = document.getElementById('clear-filters');
    var filterContainer = document.getElementById('sidebar-filters');
    var searchInput = document.getElementById('live-search');
    var sortDropdown = document.querySelector('.sort-dropdown');
    var sortPopover = document.querySelector('.sort-popover');
    var filtersToggleBtn = document.getElementById('mobile-filters-toggle');
    var viewSwitch = document.getElementById('books-view-switch');
    if (!grid || !wrapper || !spinner) return;

    var loading = false;
    var currentSort = sortDropdown ? (sortDropdown.dataset.currentSort || 'new') : 'new';
    // Reassigned below if the sort dropdown exists; kept as a no-op
    // otherwise so fetchFiltered() can always call it safely.
    var updateActiveOption = function() {};

    function updateFiltersIndicator(active) {
      if (filtersToggleBtn) filtersToggleBtn.classList.toggle('has-active-filters', !!active);
    }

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
      if (viewSwitch) {
        // The switch names (and shows the icon of) the view it goes to.
        var target = view === 'list' ? viewSwitch.dataset.labelGrid : viewSwitch.dataset.labelList;
        viewSwitch.setAttribute('aria-label', target);
        viewSwitch.title = target;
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

    if (viewSwitch) {
      viewSwitch.addEventListener('click', function() {
        applyView(grid.classList.contains('view-list') ? 'grid' : 'list');
      });
    }

    // Sortable table-view column headers (Title/Author/Date Added) reuse
    // the exact same currentSort/fetchFiltered/updateActiveOption flow as
    // the Sort dropdown — delegated on grid since the header row (like
    // every book row) gets replaced wholesale by fetchFiltered().
    grid.addEventListener('click', function(e) {
      var headerBtn = e.target.closest('.books-grid-header-title, .books-grid-header-author, .books-grid-header-date');
      if (!headerBtn) return;
      var ascSort = headerBtn.dataset.sortAsc;
      var descSort = headerBtn.dataset.sortDesc;
      currentSort = currentSort === ascSort ? descSort : ascSort;
      if (sortDropdown) sortDropdown.dataset.currentSort = currentSort;
      updateActiveOption();
      fetchFiltered();
    });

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
      if (clearBtn) clearBtn.style.display = hasChecked ? '' : 'none';
      updateFiltersIndicator(hasChecked);
      // Applied filters first (layout.html reorderFilters).
      if (window.reorderFilters) window.reorderFilters(filterContainer);
    }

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
      if (clearBtn) clearBtn.style.display = hasFilters ? '' : 'none';
      updateFiltersIndicator(hasFilters);
      if (spinner) spinner.style.display = 'flex';

      if (activeController) activeController.abort();
      activeController = new AbortController();

      var filterUrl = buildFilterUrl(currentSort);
      history.pushState(null, '', filterUrl);
      fetch(filterUrl, { signal: activeController.signal })
        .then(function(r) { return r.text(); })
        .then(function(html) {
          var doc = new DOMParser().parseFromString(html, 'text/html');
          var newGrid = doc.querySelector('.books-grid');
          if (!newGrid) return;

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
            // active on the fresh DOM.
            updateActiveOption();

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
      document.addEventListener('keydown', function(e) {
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

    // Clear filters button
    if (clearBtn) {
      clearBtn.addEventListener('click', function() {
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
      });
    }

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
            sortButtonLabel.appendChild(document.createTextNode(' '));
          }
          sortButtonLabel.appendChild(document.createTextNode(activeShort));
        }

        // Table-view sortable column headers mirror the same active state —
        // reusing activeArrow (derived from the matching .sort-option's own
        // data-dir above) rather than assuming asc=up/desc=down, so the
        // header arrow always agrees with the Sort dropdown's own label.
        grid.querySelectorAll('.books-grid-header-cell[data-sort-asc]').forEach(function(cell) {
          var arrowEl = cell.querySelector('.sort-arrow');
          var isActive = cell.dataset.sortAsc === currentSort || cell.dataset.sortDesc === currentSort;
          cell.classList.toggle('sort-active', isActive);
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

    // Scroll just enough that the enlarged cover (a two-by-two block of
    // the grid, growing down from the cover or up from it — see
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
      var blockH = rect.height + card.height + rowGap;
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
      var cover = e.target.closest('.book-cover');
      if (!cover || !cover.dataset.bookId) return;
      e.stopPropagation();
      if (window.BookPopover.isOpenFor(cover)) {
        window.BookPopover.close();
        return;
      }
      var opts = {
        preview: { title: cover.dataset.title, author: cover.dataset.author }
      };
      if (window.innerWidth <= 700 || grid.classList.contains('view-list')) {
        window.BookPopover.open(cover.dataset.bookId, opts);
        return;
      }
      opts.anchor = cover;
      scrollToCover(cover, function() { window.BookPopover.open(cover.dataset.bookId, opts); });
    });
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


  // --- Cleanup function (called before AJAX page swap) ---
  return function destroyBooksPage() {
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
};
