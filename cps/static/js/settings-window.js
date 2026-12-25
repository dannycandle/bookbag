/*
 * Settings window: the admin settings page shown as a window over the app,
 * one section at a time, like a system settings app.
 *
 * layout.html's openOverlayPage builds the window (.settings-overlay >
 * .settings-panel holding the section list sidebar and the content area)
 * and calls SettingsWindow.open() once the page's scripts have run. This
 * file handles what happens inside it:
 *
 *   - Choosing a section in the list shows only that section.
 *   - On phones the window starts on the section list; choosing a section
 *     slides it in with a back button.
 *   - Choosing a user (or "Create User") opens their details in place,
 *     with a back button.
 *
 * Where you are is kept in the URL (/settings?section=security&user=3) and
 * in history.state ({overlay, depth, section, user}), so the browser's
 * back button steps back through the window's own levels. depth counts the
 * history entries the window has pushed; closing the window goes back by
 * that many (see closeCurrentPage in layout.html).
 */
(function () {
  'use strict';

  var SECTIONS = ['users', 'data', 'integrations', 'security', 'server', 'about'];
  var mobile = window.matchMedia('(max-width: 700px)');

  var root = null;      // .settings-overlay
  var baseUrl = null;   // /settings
  var loadedUser = null;
  var userRequest = 0;

  function $(sel) { return root ? root.querySelector(sel) : null; }
  function $$(sel) { return root ? Array.prototype.slice.call(root.querySelectorAll(sel)) : []; }
  function panel() { return $('.settings-panel'); }
  function wrapper() { return $('.admin-page-wrapper'); }

  function validSection(id) { return SECTIONS.indexOf(id) !== -1 ? id : null; }
  function validUser(id) { return id && /^(new|\d+)$/.test(id) ? id : null; }

  function currentState() {
    var s = history.state;
    return (s && s.overlay) ? s : { overlay: true, depth: 1, section: null, user: null };
  }

  function urlFor(state) {
    var params = new URLSearchParams();
    if (state.section) params.set('section', state.section);
    if (state.user) params.set('user', state.user);
    var q = params.toString();
    return baseUrl + (q ? '?' + q : '');
  }

  function toast(message, category) {
    var container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      document.body.appendChild(container);
    }
    var el = document.createElement('div');
    el.className = 'toast toast-' + (category || 'success');
    el.textContent = message;
    container.appendChild(el);
    setTimeout(function () {
      el.classList.add('toast-hiding');
      el.addEventListener('animationend', function () { el.remove(); });
    }, 3000);
  }

  function sectionTitle(id) {
    var link = $('.admin-section-link[href="#' + id + '"]');
    return link ? link.textContent.trim() : '';
  }

  // --- Showing a state ---

  function apply(state) {
    var p = panel();
    var w = wrapper();
    if (!p || !w) return;

    // Desktop always shows a section; phones show the list when none is
    // chosen.
    var shown = state.section || 'users';
    var previous = w.getAttribute('data-shown');
    // On the phone's section list nothing is selected yet.
    var selected = state.section || (mobile.matches ? null : shown);
    $$('.admin-section-link').forEach(function (a) {
      var on = a.getAttribute('href') === '#' + selected;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    Array.prototype.forEach.call(w.children, function (el) {
      if (el.classList.contains('admin-section')) {
        el.classList.toggle('is-active', el.id === shown);
      }
    });
    w.setAttribute('data-shown', shown);
    if (previous !== shown) w.scrollTop = 0;

    p.classList.toggle('show-section', !!state.section);
    p.classList.toggle('show-user', !!state.user);

    var label = $('.settings-back-label');
    if (label) label.textContent = state.user ? sectionTitle('users') : 'Settings';

    if (state.user) {
      if (loadedUser !== state.user) loadUser(state.user);
    } else {
      closeUser();
    }
  }

  // Moves to a new state: push adds a history entry (one more press of
  // the browser's back button to undo), otherwise the current entry is
  // replaced, keeping its depth.
  function go(next, push) {
    var cur = currentState();
    var state = {
      overlay: true,
      depth: push ? (cur.depth || 1) + 1 : (cur.depth || 1),
      section: next.section !== undefined ? next.section : cur.section,
      user: next.user !== undefined ? next.user : cur.user
    };
    if (push) history.pushState(state, '', urlFor(state));
    else history.replaceState(state, '', urlFor(state));
    apply(state);
  }

  // One level up: user details → users section; on phones, a section →
  // the section list. Uses the browser's history when this level has its
  // own entry, so the back button and this stay in step.
  function back() {
    var cur = currentState();
    if (!cur.user && !(cur.section && mobile.matches)) return false;
    if ((cur.depth || 1) > 1) {
      history.back();
    } else if (cur.user) {
      go({ section: 'users', user: null }, false);
    } else {
      go({ section: null }, false);
    }
    return true;
  }

  function showSection(id) {
    id = validSection(id);
    if (!id) return;
    var cur = currentState();
    // On a phone, going from the list into a section is a level deeper.
    var push = mobile.matches && !cur.section && !cur.user;
    go({ section: id, user: null }, push);
  }

  // --- User details ---

  function userCard(id) {
    return $$('.users-grid a.user-card').filter(function (a) {
      return new URL(a.href, location.origin).pathname.split('/').pop() === id;
    })[0] || null;
  }

  function detailPane() { return $('.settings-detail'); }

  function closeUser() {
    loadedUser = null;
    userRequest++;
    var pane = detailPane();
    if (pane) {
      pane.hidden = true;
      pane.innerHTML = '';
    }
  }

  function loadUser(id) {
    var card = userCard(id);
    if (!card) {
      // No such user (deleted, or a stale link): back to the list.
      go({ section: 'users', user: null }, false);
      return;
    }
    var href = card.getAttribute('href');
    var pane = detailPane();
    var request = ++userRequest;
    loadedUser = id;
    pane.innerHTML = '<div class="settings-detail-loading" aria-live="polite">Loading…</div>';
    pane.hidden = false;
    pane.scrollTop = 0;

    fetch(href, { headers: { 'X-Overlay-Request': '1' } })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (html) {
        if (request !== userRequest) return;
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var section = doc.querySelector('.admin-page-wrapper .admin-section');
        if (!section) throw new Error('No user form in response');
        // The standalone page's inline scripts (its own save and delete)
        // are replaced by the handlers below.
        Array.prototype.forEach.call(section.querySelectorAll('script'), function (s) { s.remove(); });
        section.removeAttribute('id');
        pane.innerHTML = '';
        pane.appendChild(document.adoptNode(section));
        wireUserForm(pane, href);
      })
      .catch(function (err) {
        if (request !== userRequest) return;
        console.error('Loading user failed:', err);
        toast('Could not load this user', 'error');
        back();
      });
  }

  function wireUserForm(pane, href) {
    var form = pane.querySelector('form');
    if (!form) return;
    form.setAttribute('action', href);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      saveUser(form, href);
    });

    var save = form.querySelector('.user-save-btn');
    if (save) {
      save.removeAttribute('onclick');
      save.addEventListener('click', function () { saveUser(form, href); });
    }

    var del = form.querySelector('#btn-delete-user');
    if (del) {
      del.addEventListener('click', function () { deleteUser(form, del); });
    }
  }

  function setBusy(btn, busy, text) {
    if (!btn) return;
    if (busy) {
      btn.dataset.label = btn.textContent;
      btn.textContent = text;
      btn.disabled = true;
    } else {
      btn.textContent = btn.dataset.label || btn.textContent;
      btn.disabled = false;
    }
  }

  function saveUser(form, href) {
    var btn = form.querySelector('.user-save-btn');
    setBusy(btn, true, 'Saving…');
    fetch(href, {
      method: 'POST',
      headers: { 'X-Overlay-Request': '1' },
      body: new FormData(form)
    })
      .then(function (r) { return r.text(); })
      .then(function (html) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var err = doc.querySelector('#toast-container .toast-error');
        if (err) {
          toast(err.textContent.trim(), 'error');
          setBusy(btn, false);
          return;
        }
        var ok = doc.querySelector('#toast-container .toast-success');
        toast(ok ? ok.textContent.trim() : 'Saved', 'success');
        refreshUsers().then(function () { back(); });
      })
      .catch(function () {
        toast('Failed to save user', 'error');
        setBusy(btn, false);
      });
  }

  function deleteUser(form, btn) {
    if (!confirm(btn.dataset.confirm || 'Do you really want to delete this user?')) return;
    var csrf = form.querySelector('input[name="csrf_token"]');
    setBusy(btn, true, 'Deleting…');
    fetch(btn.dataset.deleteUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRFToken': csrf ? csrf.value : ''
      },
      body: JSON.stringify({ userid: [parseInt(btn.dataset.userId, 10)] })
    })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        var results = Array.isArray(data) ? data : [data];
        var failed = results.filter(function (m) { return m && m.type === 'danger'; })[0];
        if (failed) {
          toast(failed.message || 'Error deleting user', 'error');
          setBusy(btn, false);
          return;
        }
        var ok = results.filter(function (m) { return m && m.type === 'success'; })[0];
        toast(ok && ok.message ? ok.message : 'User deleted', 'success');
        refreshUsers().then(function () { back(); });
      })
      .catch(function () {
        toast('Error deleting user', 'error');
        setBusy(btn, false);
      });
  }

  // Re-reads the users grid so names, roles, new and deleted users show.
  function refreshUsers() {
    return fetch(baseUrl, { headers: { 'X-Overlay-Request': '1' } })
      .then(function (r) { return r.text(); })
      .then(function (html) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var fresh = doc.querySelector('.users-grid');
        var grid = $('.users-grid');
        if (fresh && grid) grid.innerHTML = fresh.innerHTML;
      })
      .catch(function () { /* the old grid stays; not worth an error */ });
  }

  // --- Wiring ---

  function onClick(e) {
    if (!root || !root.contains(e.target)) return;

    var link = e.target.closest('.admin-section-link');
    if (link) {
      e.preventDefault();
      showSection(link.getAttribute('href').slice(1));
      return;
    }

    var card = e.target.closest('.users-grid a.user-card');
    if (card && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
      e.preventDefault();
      var id = new URL(card.href, location.origin).pathname.split('/').pop();
      if (validUser(id)) go({ section: 'users', user: id }, true);
      return;
    }

    if (e.target.closest('.settings-back')) {
      back();
    }
  }

  function onBreakpoint() {
    if (!root) return;
    // Phone → desktop with no section chosen: show Users rather than an
    // empty window (apply already falls back to it).
    apply(currentState());
  }

  window.SettingsWindow = {
    // Called by openOverlayPage after its history entry is pushed and the
    // page's scripts have run.
    open: function (overlayEl, url) {
      root = overlayEl;
      baseUrl = new URL(url, location.origin).pathname;
      loadedUser = null;

      var w = wrapper();
      if (w) w.classList.add('settings-paged');

      // Each entry in the section list gets its section's own icon.
      $$('.admin-section-link').forEach(function (a) {
        if (a.querySelector('svg')) return;
        var icon = $(a.getAttribute('href') + ' .admin-section-header svg');
        if (!icon) return;
        var copy = icon.cloneNode(true);
        copy.setAttribute('width', '18');
        copy.setAttribute('height', '18');
        copy.setAttribute('aria-hidden', 'true');
        a.insertBefore(copy, a.firstChild);
      });

      var area = $('.main-content-area');
      if (area && !$('.settings-topbar')) {
        var bar = document.createElement('div');
        bar.className = 'settings-topbar';
        bar.innerHTML =
          '<button type="button" class="settings-back">' +
            '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 256 256" aria-hidden="true"><path d="M165.66,202.34a8,8,0,0,1-11.32,11.32l-80-80a8,8,0,0,1,0-11.32l80-80a8,8,0,0,1,11.32,11.32L91.31,128Z"></path></svg>' +
            '<span class="settings-back-label">Settings</span>' +
          '</button>';
        area.insertBefore(bar, area.firstChild);
      }

      if (w && !$('.settings-detail')) {
        var pane = document.createElement('div');
        pane.className = 'settings-detail';
        pane.hidden = true;
        // After the settings sections, so that document.getElementById
        // in the settings page's own scripts still finds its own fields
        // first (the user form reuses some names and ids).
        w.parentNode.insertBefore(pane, w.nextSibling);
      }

      var params = new URLSearchParams(location.search);
      var user = validUser(params.get('user'));
      var section = user ? 'users' : validSection(params.get('section'));
      var state = { overlay: true, depth: currentState().depth || 1, section: section, user: user };
      history.replaceState(state, '', urlFor(state));
      apply(state);

      document.addEventListener('click', onClick);
      mobile.addEventListener('change', onBreakpoint);
    },

    // Browser back/forward within the window.
    applyState: function (state) {
      if (!root) return;
      apply(state && state.overlay ? state : currentState());
    },

    // Escape: one level up if there is one; false means close the window.
    handleEscape: function () {
      return back();
    },

    close: function () {
      document.removeEventListener('click', onClick);
      mobile.removeEventListener('change', onBreakpoint);
      closeUser();
      root = null;
      baseUrl = null;
    }
  };
})();
