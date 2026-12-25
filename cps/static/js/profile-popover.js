// Profile popover (the action bar's profile menu): shows the username and
// email, and "Edit Profile" swaps the menu in place for an editor —
// profile_edit.html, fetched from /me — the same way the book popover
// edits book details. Saves post back to /me and get JSON.
//
// The menu lives inside .action-bar, whose markup is replaced on every
// in-app navigation, so everything here is delegated from document and
// nothing holds on to a particular menu element.
(function() {
  'use strict';

  function menuFor(el) { return el && el.closest('.user-popover-menu'); }

  function csrfToken(scope) {
    var input = scope && scope.querySelector('input[name="csrf_token"]');
    if (input) return input.value;
    var meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.content : '';
  }

  function showToast(message, category) {
    var container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      (document.querySelector('.app-wrapper') || document.body).appendChild(container);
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

  function showMessages(form, messages) {
    var box = form.querySelector('.bp-edit-messages');
    if (!box) return;
    box.innerHTML = '';
    (messages || []).forEach(function(m) {
      var div = document.createElement('div');
      var cat = m.category === 'danger' ? 'error' : (m.category || 'success');
      div.className = 'bp-edit-message bp-edit-message-' + cat;
      div.textContent = m.message;
      box.appendChild(div);
    });
    if (box.firstChild) box.scrollIntoView({ block: 'nearest' });
  }

  // --- edit mode ---
  function setEditing(menu, on) {
    menu.classList.toggle('is-editing', on);
    if (!on) {
      // Drop the form so the next Edit starts from the saved values.
      var slot = menu.querySelector('.up-edit');
      if (slot) slot.innerHTML = '';
    }
  }

  function openEditor(menu) {
    var slot = menu.querySelector('.up-edit');
    if (!slot) return;
    setEditing(menu, true);
    slot.innerHTML = '<div class="up-edit-loading"><div class="bp-shimmer bp-line"></div><div class="bp-shimmer bp-line"></div><div class="bp-shimmer bp-line"></div></div>';
    fetch(slot.dataset.src, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
      cache: 'no-store'
    })
      .then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function(html) {
        if (!menu.classList.contains('is-editing')) return; // closed meanwhile
        slot.innerHTML = html;
        var form = slot.querySelector('form.up-edit-form');
        if (!form) throw new Error('no form');
        initEditor(menu, form);
        var first = form.querySelector('input:not([type="hidden"]), select');
        // Don't pop the keyboard up on phones just for opening the editor.
        if (first && window.matchMedia('(hover: hover)').matches) first.focus();
      })
      .catch(function() {
        setEditing(menu, false);
        showToast(slot.dataset.errorLabel || "Couldn't load your profile", 'error');
      });
  }

  function initEditor(menu, form) {
    form.addEventListener('submit', function(e) {
      e.preventDefault();
      save(menu, form);
    });
    form.querySelector('.up-edit-cancel').addEventListener('click', function() {
      setEditing(menu, false);
    });
    initKobo(form);
  }

  function save(menu, form) {
    var btn = form.querySelector('.up-edit-save');
    var label = btn.textContent;
    btn.disabled = true;
    btn.textContent = btn.dataset.labelSaving || label;
    showMessages(form, []);

    fetch(form.action, {
      method: 'POST',
      body: new FormData(form),
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': csrfToken(form) }
    })
      .then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function(data) {
        if (!data.success) {
          showMessages(form, data.messages);
          return;
        }
        if (data.reload) {
          // App language changed — every label on the page is stale.
          window.location.reload();
          return;
        }
        var name = menu.querySelector('.up-name');
        if (name && data.name) name.textContent = data.name;
        var email = menu.querySelector('.up-email');
        if (data.email) {
          if (!email) {
            email = document.createElement('div');
            email.className = 'up-email';
            menu.querySelector('.up-identity').appendChild(email);
          }
          email.textContent = data.email;
        }
        (data.messages || []).forEach(function(m) { showToast(m.message, m.category); });
        setEditing(menu, false);
      })
      .catch(function() {
        showMessages(form, [{ category: 'error', message: "Couldn't save your profile. Please try again." }]);
      })
      .finally(function() {
        btn.disabled = false;
        btn.textContent = label;
      });
  }

  // --- Kobo sync token ---
  function initKobo(form) {
    var box = form.querySelector('.up-kobo');
    if (!box) return;
    var showBtn = box.querySelector('.up-kobo-show');
    var delBtn = box.querySelector('.up-kobo-delete');
    var syncBtn = box.querySelector('.up-kobo-fullsync');
    var setup = box.querySelector('.up-kobo-setup');
    var text = box.querySelector('.up-kobo-text');
    var endpointRow = box.querySelector('.up-kobo-endpoint-row');
    var endpoint = box.querySelector('.up-kobo-endpoint');
    var copyBtn = box.querySelector('.up-kobo-copy');

    var showLabel = showBtn.querySelector('.up-kobo-show-label');
    var loaded = false;

    function syncShowBtn() {
      var open = !setup.hidden;
      showBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      showBtn.classList.toggle('is-open', open);
      showLabel.textContent = open ? showBtn.dataset.labelHide
        : (box.dataset.hasToken ? showBtn.dataset.labelShow : showBtn.dataset.labelSetup);
    }

    function setHasToken(has) {
      box.dataset.hasToken = has ? '1' : '';
      delBtn.hidden = !has;
      syncBtn.hidden = !has;
      syncShowBtn();
    }

    // generate_auth_token creates the token if there isn't one and returns
    // the setup instructions (generate_kobo_auth_url.html) — pull the text
    // out and put the api_endpoint line in a copyable box. Once loaded, the
    // same button collapses and re-expands it.
    showBtn.addEventListener('click', function() {
      if (!setup.hidden) {
        setup.hidden = true;
        syncShowBtn();
        return;
      }
      if (loaded) {
        setup.hidden = false;
        syncShowBtn();
        return;
      }
      showBtn.disabled = true;
      fetch(showBtn.dataset.url, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, credentials: 'same-origin' })
        .then(function(r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.text();
        })
        .then(function(html) {
          var doc = new DOMParser().parseFromString(html, 'text/html');
          var well = doc.querySelector('.well') || doc.body;
          var raw = (well.textContent || '').replace(/[ \t]+/g, ' ').trim();
          var m = /api_endpoint=\S+/.exec(raw);
          var intro = m ? raw.slice(0, m.index).trim() : raw;
          text.textContent = intro;
          endpointRow.hidden = !m;
          if (m) endpoint.textContent = m[0];
          loaded = true;
          setup.hidden = false;
          setHasToken(true);
        })
        .catch(function() { showToast("Couldn't load the Kobo setup", 'error'); })
        .finally(function() { showBtn.disabled = false; });
    });

    copyBtn.addEventListener('click', function() {
      var value = endpoint.textContent;
      var done = function() {
        var label = copyBtn.textContent;
        copyBtn.textContent = copyBtn.dataset.labelCopied || 'Copied';
        setTimeout(function() { copyBtn.textContent = label; }, 1500);
      };
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(value).then(done, function() { selectText(endpoint); });
      } else {
        // Plain-http LAN access has no async clipboard — select it instead.
        selectText(endpoint);
      }
    });

    delBtn.addEventListener('click', function() {
      if (!window.confirm(delBtn.dataset.confirm)) return;
      post(delBtn.dataset.url, form).then(function() {
        // The shown endpoint contained the old token — a new one is made
        // on the next "Set up Kobo", so force a refetch.
        loaded = false;
        setup.hidden = true;
        setHasToken(false);
      }).catch(function() { showToast("Couldn't remove the Kobo token", 'error'); });
    });

    syncBtn.addEventListener('click', function() {
      if (!window.confirm(syncBtn.dataset.confirm)) return;
      post(syncBtn.dataset.url, form)
        .then(function(r) { return r.json(); })
        .then(function(data) { if (data && data.message) showToast(data.message, data.type); })
        .catch(function() { showToast("Couldn't start a full sync", 'error'); });
    });
  }

  function post(url, form) {
    var body = new FormData();
    body.append('csrf_token', csrfToken(form));
    return fetch(url, {
      method: 'POST',
      body: body,
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': csrfToken(form) }
    }).then(function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r;
    });
  }

  function selectText(el) {
    var range = document.createRange();
    range.selectNodeContents(el);
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // --- wiring ---
  document.addEventListener('click', function(e) {
    var open = e.target.closest('.up-edit-open');
    if (open) {
      var menu = menuFor(open);
      if (menu) {
        e.preventDefault();
        openEditor(menu);
      }
    }
  });

  // Closing the profile menu leaves edit mode (unsaved edits are dropped,
  // like the book popover's editor). `toggle` doesn't bubble, so listen in
  // the capture phase.
  document.addEventListener('toggle', function(e) {
    var d = e.target;
    if (!d.classList || !d.classList.contains('user-popover') || d.open) return;
    var menu = d.querySelector('.user-popover-menu');
    if (menu && menu.classList.contains('is-editing')) setEditing(menu, false);
  }, true);

  // /me (old links, OAuth link/unlink) redirects to /books?profile=edit —
  // open the profile menu straight into the editor.
  function openFromUrl() {
    var params = new URLSearchParams(window.location.search);
    if (params.get('profile') !== 'edit') return;
    params.delete('profile');
    var qs = params.toString();
    history.replaceState(history.state, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
    var details = document.querySelector('details.user-popover');
    var menu = details && details.querySelector('.user-popover-menu');
    if (!menu || !menu.querySelector('.up-edit')) return;
    if (!details.open) details.querySelector('summary').click();
    openEditor(menu);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', openFromUrl);
  } else {
    openFromUrl();
  }
})();
