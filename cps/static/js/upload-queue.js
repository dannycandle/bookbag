// Upload queue for the action bar's upload button (index.html
// #upload-dropdown). Files go up one at a time, one XHR each (fetch can't
// report upload progress), to edit-book.upload, which answers XHR uploads
// with JSON. The button's ring shows overall progress; its popover lists
// every file with its own progress and status.
//
// The queue lives here, not in the DOM: the action bar's markup is replaced
// on every in-app navigation, so render() redraws into whatever
// #upload-dropdown currently exists (books-page.js calls it on init), and
// uploads keep going while you're on other pages.
(function() {
  'use strict';

  var items = [];        // { id, file, name, size, loaded, status, message, bookId, xhr, url, csrf }
  var nextId = 1;
  var runIds = [];       // items counted in the ring for the current run
  var completeTimer = null;
  var renderQueued = false;

  var STATUS_ACTIVE = { queued: 1, uploading: 1, processing: 1 };

  function els() {
    var dd = document.getElementById('upload-dropdown');
    if (!dd) return null;
    return {
      dropdown: dd,
      summary: dd.querySelector('summary'),
      popover: dd.querySelector('.upload-popover'),
      list: dd.querySelector('.upload-list'),
      empty: dd.querySelector('.upload-empty'),
      add: dd.querySelector('.upload-add'),
      title: dd.querySelector('.upload-popover-title'),
      clear: dd.querySelector('.upload-clear'),
      ringFill: dd.querySelector('.upload-ring-fill')
    };
  }

  function label(e, key, fallback) {
    return (e && e.popover && e.popover.dataset['label' + key]) || fallback;
  }

  function isActive(item) { return !!STATUS_ACTIVE[item.status]; }
  function anyActive() { return items.some(isActive); }

  function fmtSize(bytes) {
    if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  // Bytes sent are 95% of an item's share; the server adding it to the
  // library is the last 5%, so the ring doesn't sit "full" while it works.
  function itemFraction(item) {
    if (item.status === 'done' || item.status === 'error') return 1;
    if (item.status === 'processing') return 0.95;
    if (item.status === 'uploading' && item.size) return 0.95 * Math.min(1, item.loaded / item.size);
    return 0;
  }

  function overallProgress() {
    var total = 0, done = 0;
    runIds.forEach(function(id) {
      var item = find(id);
      if (!item) return;
      var weight = Math.max(item.size, 1);
      total += weight;
      done += weight * itemFraction(item);
    });
    return total ? done / total : 0;
  }

  function find(id) {
    for (var i = 0; i < items.length; i++) if (items[i].id === id) return items[i];
    return null;
  }

  // --- adding / running ---
  function add(fileList) {
    var form = document.getElementById('upload-form');
    if (!form || !fileList || !fileList.length) return;
    var csrfInput = form.querySelector('input[name="csrf_token"]');
    var meta = document.querySelector('meta[name="csrf-token"]');
    var csrf = (csrfInput && csrfInput.value) || (meta && meta.content) || '';

    if (!anyActive()) runIds = [];
    clearTimeout(completeTimer);
    Array.prototype.forEach.call(fileList, function(file) {
      var item = {
        id: nextId++, file: file, name: file.name, size: file.size, loaded: 0,
        status: 'queued', message: '', bookId: null, xhr: null,
        url: form.action, csrf: csrf
      };
      items.push(item);
      runIds.push(item.id);
    });

    var e = els();
    if (e && !e.dropdown.open) e.dropdown.open = true;
    pump();
    render();
  }

  function pump() {
    if (items.some(function(i) { return i.status === 'uploading' || i.status === 'processing'; })) return;
    var next = null;
    for (var i = 0; i < items.length; i++) {
      if (items[i].status === 'queued') { next = items[i]; break; }
    }
    if (next) {
      start(next);
    } else {
      runFinished();
    }
  }

  function start(item) {
    var body = new FormData();
    body.append('csrf_token', item.csrf);
    body.append('book_id', '-1');
    body.append('btn-upload', item.file, item.name);

    var xhr = new XMLHttpRequest();
    item.xhr = xhr;
    item.status = 'uploading';
    item.loaded = 0;
    item.message = '';
    xhr.open('POST', item.url);
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    xhr.setRequestHeader('X-CSRFToken', item.csrf);
    xhr.upload.onprogress = function(ev) {
      if (ev.lengthComputable) item.loaded = ev.loaded;
      scheduleRender();
    };
    xhr.upload.onload = function() {
      item.loaded = item.size;
      item.status = 'processing';
      scheduleRender();
    };
    xhr.onload = function() {
      item.xhr = null;
      var data = null;
      try { data = JSON.parse(xhr.responseText); } catch (err) { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && data && data.success) {
        item.status = 'done';
        item.bookId = data.books && data.books[0] ? data.books[0].id : null;
        var warn = (data.messages || []).filter(function(m) { return m.category === 'error' || m.category === 'warning'; });
        item.message = warn.map(function(m) { return m.message; }).join(' ');
      } else {
        item.status = 'error';
        if (data && data.messages && data.messages.length) {
          item.message = data.messages.map(function(m) { return m.message; }).join(' ');
        } else if (xhr.status === 413) {
          item.message = 'This file is larger than the server accepts.';
        } else if (xhr.status === 403) {
          item.message = "You don't have permission to upload.";
        } else {
          item.message = xhr.status ? 'Server error (' + xhr.status + ').' : '';
        }
      }
      render();
      pump();
    };
    xhr.onerror = function() {
      item.xhr = null;
      item.status = 'error';
      item.message = 'Connection lost.';
      render();
      pump();
    };
    xhr.onabort = function() {
      item.xhr = null;
      removeItem(item.id);
      pump();
    };
    xhr.send(body);
  }

  function runFinished() {
    var run = runIds.map(find).filter(Boolean);
    if (!run.length) { render(); return; }
    var added = run.filter(function(i) { return i.status === 'done'; }).length;
    var failed = run.filter(function(i) { return i.status === 'error'; }).length;

    // Brief "complete" ring, then hide it.
    var e = els();
    if (e) e.dropdown.classList.add('upload-complete');
    clearTimeout(completeTimer);
    completeTimer = setTimeout(function() {
      var e2 = els();
      if (e2) e2.dropdown.classList.remove('upload-complete');
      runIds = [];
      render();
    }, 1600);

    if (added) refreshGrid();
    // The list says it all if it's open; otherwise say it in a toast.
    if (!(e && e.dropdown.open)) {
      if (added) toast(added === 1 ? '1 book added' : added + ' books added', 'success');
      if (failed) toast(failed === 1 ? '1 upload failed' : failed + ' uploads failed', 'error');
    }
    render();
  }

  // New books show up without a page reload, keeping the current
  // filters/sort — but only on the books grid itself.
  function refreshGrid() {
    var grid = document.querySelector('.books-grid');
    if (!grid || !document.getElementById('upload-dropdown')) return;
    if (document.body.classList.contains('advsearch')) return;
    if (typeof window.refreshBooksGrid === 'function') {
      window.refreshBooksGrid(window.location.pathname + window.location.search, grid);
    }
  }

  function removeItem(id) {
    items = items.filter(function(i) { return i.id !== id; });
    runIds = runIds.filter(function(r) { return r !== id; });
    render();
  }

  function clearFinished() {
    items = items.filter(isActive);
    runIds = runIds.filter(function(id) { return !!find(id); });
    render();
  }

  // --- rendering ---
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(function() {
      renderQueued = false;
      render();
    });
  }

  function render() {
    var e = els();
    if (!e) return;
    var active = anyActive();
    var pct = overallProgress();
    var showRing = active || e.dropdown.classList.contains('upload-complete');

    e.dropdown.classList.toggle('uploading', showRing);
    e.dropdown.classList.toggle('has-uploads', items.length > 0);
    e.dropdown.classList.toggle('has-failed', items.some(function(i) { return i.status === 'error'; }));
    if (e.ringFill) e.ringFill.style.strokeDashoffset = String(100 - Math.round(pct * 100));

    var baseLabel = e.summary.dataset.baseLabel || e.summary.getAttribute('aria-label') || '';
    e.summary.dataset.baseLabel = baseLabel;
    e.summary.setAttribute('aria-label', active ? baseLabel + ' — ' + Math.round(pct * 100) + '%' : baseLabel);

    var run = runIds.map(find).filter(Boolean);
    var settled = run.filter(function(i) { return !isActive(i); }).length;
    if (active) {
      e.title.textContent = label(e, 'SummaryActive', 'Uploading {done} of {total}')
        .replace('{done}', Math.min(settled + 1, run.length)).replace('{total}', run.length);
    } else if (items.length) {
      e.title.textContent = label(e, 'SummaryDone', 'Uploads');
    } else {
      e.title.textContent = label(e, 'SummaryEmpty', 'Upload books');
    }
    e.clear.hidden = !items.some(function(i) { return !isActive(i); });
    // Nothing uploaded yet: the allowed formats and a big "Choose files"
    // button stand in for the list (and its small "Add more" link).
    if (e.empty) e.empty.hidden = items.length > 0;
    if (e.add) e.add.hidden = items.length === 0;
    e.list.hidden = items.length === 0;

    e.list.innerHTML = '';
    items.forEach(function(item) { e.list.appendChild(renderItem(e, item)); });
  }

  function renderItem(e, item) {
    var li = document.createElement('li');
    li.className = 'upload-item is-' + item.status;

    var row = document.createElement('div');
    row.className = 'upload-item-row';
    var name = document.createElement('span');
    name.className = 'upload-item-name';
    name.textContent = item.name;
    name.title = item.name;
    row.appendChild(name);

    var actions = document.createElement('span');
    actions.className = 'upload-item-actions';
    function action(text, cls, fn) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'upload-popover-link ' + cls;
      b.textContent = text;
      b.addEventListener('click', function(ev) { ev.preventDefault(); fn(); });
      actions.appendChild(b);
    }
    if (item.status === 'uploading') {
      action(label(e, 'Cancel', 'Cancel'), 'upload-item-cancel', function() { if (item.xhr) item.xhr.abort(); });
    } else if (item.status === 'queued') {
      action(label(e, 'Remove', 'Remove'), 'upload-item-remove', function() { removeItem(item.id); });
    } else if (item.status === 'done' && item.bookId && window.BookPopover) {
      action(label(e, 'View', 'View'), 'upload-item-view', function() {
        var dd = document.getElementById('upload-dropdown');
        if (dd) dd.open = false;
        window.BookPopover.open(item.bookId);
      });
    } else if (item.status === 'error') {
      action(label(e, 'Retry', 'Retry'), 'upload-item-retry', function() {
        item.status = 'queued';
        item.loaded = 0;
        item.message = '';
        if (!anyActive() || runIds.indexOf(item.id) === -1) {
          if (!items.some(function(i) { return i !== item && isActive(i); })) runIds = [];
          runIds.push(item.id);
        }
        clearTimeout(completeTimer);
        var dd = document.getElementById('upload-dropdown');
        if (dd) dd.classList.remove('upload-complete');
        pump();
        render();
      });
      action(label(e, 'Remove', 'Remove'), 'upload-item-remove', function() { removeItem(item.id); });
    }
    row.appendChild(actions);
    li.appendChild(row);

    var bar = document.createElement('div');
    bar.className = 'upload-item-bar';
    var fill = document.createElement('div');
    fill.className = 'upload-item-bar-fill';
    fill.style.width = Math.round(itemFraction(item) * 100) + '%';
    bar.appendChild(fill);
    li.appendChild(bar);

    var status = document.createElement('div');
    status.className = 'upload-item-status';
    var text;
    switch (item.status) {
      case 'queued': text = label(e, 'Queued', 'Waiting…') + ' · ' + fmtSize(item.size); break;
      case 'uploading':
        text = Math.round(item.size ? (item.loaded / item.size) * 100 : 0) + '% · ' +
               fmtSize(item.loaded) + ' / ' + fmtSize(item.size);
        break;
      case 'processing': text = label(e, 'Processing', 'Adding to library…'); break;
      case 'done': text = label(e, 'Done', 'Added') + (item.message ? ' — ' + item.message : ''); break;
      default: text = label(e, 'Failed', 'Failed') + (item.message ? ' — ' + item.message : '');
    }
    status.textContent = text;
    li.appendChild(status);
    return li;
  }

  function toast(message, category) {
    var container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      (document.querySelector('.app-wrapper') || document.body).appendChild(container);
    }
    var t = document.createElement('div');
    t.className = 'toast toast-' + (category || 'success');
    t.textContent = message;
    container.appendChild(t);
    setTimeout(function() {
      t.classList.add('toast-hiding');
      t.addEventListener('animationend', function() { t.remove(); });
    }, 3000);
  }

  // The hidden FAB (index.html) owns the one-time safety warning and then
  // opens the file picker; its input's change event lands in add().
  function openPicker() {
    var fab = document.getElementById('fab-upload-btn');
    if (fab) fab.click();
  }

  // --- wiring (delegated: the action bar is rebuilt on navigation) ---
  document.addEventListener('click', function(ev) {
    if (ev.target.closest('#upload-dropdown .upload-add, #upload-dropdown .upload-choose')) {
      openPicker();
      return;
    }
    if (ev.target.closest('#upload-dropdown .upload-clear')) {
      clearFinished();
      if (!items.length) {
        var dd = document.getElementById('upload-dropdown');
        if (dd) dd.open = false;
      }
    }
  });

  document.addEventListener('change', function(ev) {
    if (ev.target && ev.target.id === 'upload-file-input') {
      add(ev.target.files);
      ev.target.value = ''; // so picking the same file again still fires
    }
  });

  window.addEventListener('beforeunload', function(ev) {
    if (!anyActive()) return;
    ev.preventDefault();
    ev.returnValue = '';
  });

  window.UploadQueue = { add: add, render: render, isActive: anyActive };
})();
