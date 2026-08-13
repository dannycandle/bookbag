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
    var viewToggle = document.getElementById('books-view-toggle');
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
      if (viewToggle) {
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
      viewToggle.addEventListener('click', function(e) {
        var btn = e.target.closest('.view-toggle-btn');
        if (!btn) return;
        applyView(btn.dataset.view);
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

            var saved = localStorage.getItem('coverSize');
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

    // --- Mobile: search collapses to an icon, expands to a full bar on tap ---
    var searchForm = document.querySelector('.search-form');
    if (searchForm && searchInput) {
      function expandSearch() {
        if (window.innerWidth > 700) return;
        if (!searchForm.classList.contains('search-expanded')) {
          searchForm.classList.add('search-expanded');
          searchInput.focus();
        }
      }

      searchForm.addEventListener('click', expandSearch);

      // Navbar "Search" button (mobile only) — same trigger, same target.
      var navSearchBtn = document.getElementById('nav-search-toggle');
      if (navSearchBtn) navSearchBtn.addEventListener('click', expandSearch);

      searchInput.addEventListener('blur', function() {
        if (window.innerWidth > 700) return;
        searchForm.classList.remove('search-expanded');
      });

      // #search-close-btn is intentionally inert — closing happens via blur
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
        if (searchInput) searchInput.value = '';
        fetchFiltered();
      });
    }

    // --- Sort Handler ---
    if (sortDropdown && sortPopover) {
      var sortButtonLabel = sortDropdown.querySelector('.sort-button');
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
        if (sortButtonLabel) sortButtonLabel.textContent = (activeArrow ? activeArrow + ' ' : '') + activeShort;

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

      sortPopover.addEventListener('click', function(e) {
        var btn = e.target.closest('.sort-option');
        if (!btn) return;

        var newSort = btn.dataset.sort;
        if (newSort === currentSort) return;

        sortDropdown.removeAttribute('open');

        currentSort = newSort;
        sortDropdown.dataset.currentSort = newSort;
        updateActiveOption();

        fetchFiltered();
      });
    }
  })();


  // --- Book Popover ---
  var bookPopoverClose = null;
  (function() {
    var popover = document.getElementById('book-popover');
    var grid = document.querySelector('.books-grid');
    var overlay = document.getElementById('popover-overlay');
    if (!popover || !grid) return;

    var activeCard = null;

    // Register book popover with unified manager
    bookPopoverClose = window.Popovers.register(function() { hidePopover(); });

    function showPopover(cover) {
      // Close all other popovers (sort, user settings, etc.)
      window.Popovers.closeAll(bookPopoverClose);

      document.querySelector('.main-content').style.overflowY = 'hidden';
      document.getElementById('popover-title').textContent = cover.dataset.title || '';
      document.getElementById('popover-author').textContent = cover.dataset.author || '';
      var rating = cover.dataset.rating;
      document.getElementById('popover-rating').textContent = rating ? '\u2605 ' + parseFloat(rating).toFixed(1) + ' / 5' : '';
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
        if (detailUrl) {
          if (window.openOverlayPage) {
            window.openOverlayPage(detailUrl);
          } else {
            window.location.href = detailUrl;
          }
        }
      };

      // Measure height before positioning (hidden so no flash)
      popover.classList.remove('arrow-right');
      popover.style.visibility = 'hidden';
      popover.style.display = 'block';

      var pw = popover.offsetWidth;
      var ph = popover.offsetHeight;
      var rect = cover.getBoundingClientRect();
      var gap = 12;

      // Try placing to the right; flip left if it would overflow
      var left = rect.right + gap;
      if (left + pw > window.innerWidth - 8) {
        left = rect.left - gap - pw;
        popover.classList.add('arrow-right');
      }

      // Vertically center on the cover, clamped to viewport
      var top = rect.top + rect.height / 2 - ph / 2;
      top = Math.max(8, Math.min(top, window.innerHeight - ph - 8));

      popover.style.top = top + 'px';
      popover.style.left = left + 'px';
      popover.style.visibility = '';
      popover.classList.remove('animating');
      void popover.offsetWidth; // forces the browser to reflow so the animation replays
      popover.classList.add('animating');

      activeCard = cover;
      overlay.style.display = 'block';
      activeCard.style.position = 'relative';
      activeCard.style.zIndex = '51';
    }

    function hidePopover() {
      document.querySelector('.main-content').style.overflowY = '';
      popover.style.display = 'none';
      overlay.style.display = 'none';
      if (activeCard) {
        activeCard.style.position = '';
        activeCard.style.zIndex = '';
      }
      activeCard = null;
    }

    function scrollToCover(cover, callback) {
      var wrapper = document.querySelector('.main-content');
      var rect = cover.getBoundingClientRect();
      var wrapperRect = wrapper.getBoundingClientRect();
      var coverCenter = rect.top + rect.height / 2;
      var wrapperCenter = wrapperRect.top + wrapperRect.height / 2;
      var offset = coverCenter - wrapperCenter;

      if (Math.abs(offset) < 20) {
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
      if (cover) {
        // On mobile, or in list view, skip the popover (whose positioning
        // math is built around a card grid, not table rows) and go
        // straight to the detail page.
        if (window.innerWidth <= 700 || grid.classList.contains('view-list')) {
          var detailUrl = cover.dataset.detailUrl;
          if (detailUrl) {
            if (window.openOverlayPage) {
              window.openOverlayPage(detailUrl);
            } else {
              window.location.href = detailUrl;
            }
          }
          e.stopPropagation();
          return;
        }
        if (activeCard === cover) {
          hidePopover();
        } else {
          scrollToCover(cover, function() { showPopover(cover); });
        }
        e.stopPropagation();
      }
    });

    // Click outside closes book popover
    addDocListener('click', function(e) {
      if (activeCard && !popover.contains(e.target) && !e.target.closest('.book-cover')) {
        hidePopover();
      }
    });

    // Close button
    document.getElementById('popover-close').addEventListener('click', function(e) {
      e.stopPropagation();
      hidePopover();
    });

    // Clicks inside the popover don't bubble up and close it
    popover.addEventListener('click', function(e) {
      e.stopPropagation();
    });
  })();


  // Upload
  var uploadInput = document.getElementById('upload-file-input');
  if (uploadInput) {
    uploadInput.addEventListener('change', function() {
      if (this.files.length > 0) {
        var form = document.getElementById('upload-form');
        var formData = new FormData(form);
        var fab = document.querySelector('.fab-button');
        if (fab) { fab.disabled = true; fab.style.opacity = '0.5'; }

        fetch(form.action, { method: 'POST', body: formData })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            if (data.location) {
              window.location.href = data.location;
            } else {
              window.location.reload();
            }
          })
          .catch(function() {
            window.location.reload();
          });
      }
    });
  }


  // Cover Size Slider
  (function() {
    var slider = document.getElementById('cover-size-slider');
    var grid = document.querySelector('.books-grid');
    if (!slider || !grid) return;

    var saved = localStorage.getItem('coverSize');
    if (saved) {
      slider.value = saved;
      grid.style.setProperty('--cover-size', saved + 'px');
    }

    slider.addEventListener('input', function() {
      grid.style.setProperty('--cover-size', this.value + 'px');
    });

    slider.addEventListener('change', function() {
      localStorage.setItem('coverSize', this.value);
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
        if (sf && window.innerWidth <= 700) sf.classList.add('search-expanded');
        si.focus();
      }
    }
    if (e.key === 'Escape' && e.target.id === 'live-search') {
      e.target.blur();
      var sf2 = document.querySelector('.search-form');
      if (sf2) sf2.classList.remove('search-expanded');
    }
  });


  // --- Cleanup function (called before AJAX page swap) ---
  return function destroyBooksPage() {
    // Remove document-level listeners
    documentListeners.forEach(function(entry) {
      document.removeEventListener(entry.event, entry.handler, entry.capture);
    });
    documentListeners = [];

    // Unregister book popover from Popovers manager
    if (bookPopoverClose && window.Popovers && window.Popovers.unregister) {
      window.Popovers.unregister(bookPopoverClose);
    }
  };
};
