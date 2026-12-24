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

  function highlightAnchor(on) {
    if (!state.anchor) return;
    state.anchor.style.position = on ? 'relative' : '';
    state.anchor.style.zIndex = on ? '51' : '';
  }

  function position() {
    if (!state.open) return;
    var mode = pickMode(state.anchor);
    if (mode !== state.mode) {
      if (state.mode === 'anchored') highlightAnchor(false);
      state.mode = mode;
      popover.classList.remove('bp-mode-anchored', 'bp-mode-center', 'bp-mode-sheet');
      popover.classList.add('bp-mode-' + mode);
      overlay.classList.toggle('dim', mode !== 'anchored');
      if (mode === 'anchored') highlightAnchor(true);
    }

    popover.style.top = '';
    popover.style.left = '';
    popover.classList.remove('arrow-right');
    if (mode !== 'anchored') return; // center/sheet are pure CSS

    var pw = popover.offsetWidth;
    var ph = popover.offsetHeight;
    var rect = state.anchor.getBoundingClientRect();

    // Right of the cover; flip left if it would overflow.
    var left = rect.right + GAP;
    if (left + pw > window.innerWidth - EDGE) {
      left = rect.left - GAP - pw;
      popover.classList.add('arrow-right');
    }
    left = Math.max(EDGE, left);

    // Vertically centered on the cover, clamped to the viewport.
    var coverMid = rect.top + rect.height / 2;
    var top = coverMid - ph / 2;
    top = Math.max(EDGE, Math.min(top, window.innerHeight - ph - EDGE));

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
    var cover = document.createElement('div');
    cover.className = 'bp-cover bp-shimmer';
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
    header.appendChild(cover);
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
    if (state.mode === 'anchored') highlightAnchor(false);

    state.open = true;
    state.bookId = bookId;
    state.anchor = opts.anchor || null;
    state.mode = null;

    content.innerHTML = '';
    content.appendChild(skeleton(opts.preview));
    popover.style.display = 'flex';
    overlay.style.display = 'block';
    if (!state.lockedScrollers.length) lockScroll();
    position();
    animateIn();

    var requestId = ++state.requestId;
    fetch(detailUrl(bookId), {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin'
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
        content.innerHTML = '';
        content.appendChild(document.adoptNode(panel));
        position();
        state.panelCleanup = initPanel(panel, opts);
      })
      .catch(function(err) {
        if (err && err.message === 'redirected') return;
        if (requestId !== state.requestId) return;
        console.error('Book popover failed to load:', err);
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
    if (state.mode === 'anchored') highlightAnchor(false);
    state.open = false;
    state.anchor = null;
    state.mode = null;
    state.bookId = null;
    popover.style.display = 'none';
    popover.style.transform = '';
    popover.classList.remove('bp-mode-anchored', 'bp-mode-center', 'bp-mode-sheet', 'arrow-right', 'animating');
    overlay.style.display = 'none';
    overlay.classList.remove('dim');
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
    if (state.open) position();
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

    // Description: clamp with Read more/less.
    var desc = $('#book-description');
    var descToggle = $('#description-toggle');
    if (desc && descToggle) {
      var checkTruncation = function() {
        if (desc.classList.contains('expanded')) return;
        var clipped = desc.scrollHeight > desc.clientHeight + 2;
        descToggle.style.display = clipped ? '' : 'none';
        desc.classList.toggle('truncated', clipped);
      };
      checkTruncation();
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(checkTruncation);
      descToggle.addEventListener('click', function() {
        var expanded = desc.classList.toggle('expanded');
        descToggle.textContent = expanded ? descToggle.dataset.labelLess : descToggle.dataset.labelMore;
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
      shelvesRow.insertBefore(tag, shelfDropdown);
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
    }

    if (showCreateBtn && createForm) {
      showCreateBtn.addEventListener('click', function(e) {
        e.preventDefault();
        listView.style.display = 'none';
        createForm.style.display = '';
        createInput.focus();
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
    isOpenFor: function(anchor) { return state.open && !!anchor && state.anchor === anchor; }
  };
})();
