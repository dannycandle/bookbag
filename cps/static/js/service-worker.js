// Bookbag service worker: makes the site installable, gives it an offline
// page, and keeps the app's files and book covers on the device so they
// show up fast:
//  - pages always come from the network when it's there (offline page if not)
//  - static files (CSS/JS/fonts): network first, but if the network takes
//    longer than a moment (slow connection) the cached copy is used, so the
//    app still opens quickly. Updates are never held back for long.
//  - covers: cache first. Cover URLs carry the book's last-modified stamp
//    (?c=...), so an edited cover is a new URL and is fetched fresh. The
//    cache is capped and survives app updates.
//  - the page can also ask this worker to warm the cache with covers it
//    expects to need soon ({type: 'prefetch-covers', urls: [...]}).
//  - nothing else is touched: no API calls, audio or downloads
//    (those need the live server and range requests)
// Bump VERSION when changing what's cached for static files.
var VERSION = 'bookbag-v2';
var STATIC_CACHE = VERSION + '-static';
var COVER_CACHE = 'bookbag-covers-v1';
var MAX_COVERS = 600;
var STATIC_WAIT_MS = 1500;
// The page registering this worker passes the offline page's URL (it lives
// under /static/, which this script's own URL, at the site root, isn't).
var OFFLINE_URL = new URL(self.location.href).searchParams.get('offline');

self.addEventListener('install', function(event) {
  event.waitUntil(
    caches.open(STATIC_CACHE)
      .then(function(cache) { return OFFLINE_URL ? cache.add(OFFLINE_URL) : null; })
      .then(function() { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function(event) {
  event.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(keys.filter(function(k) {
        return k.indexOf('bookbag-') === 0 && k !== STATIC_CACHE && k !== COVER_CACHE;
      }).map(function(k) { return caches.delete(k); }));
    }).then(function() { return self.clients.claim(); })
  );
});

function isStaticAsset(url) {
  return url.pathname.indexOf('/static/') !== -1;
}

self.addEventListener('fetch', function(event) {
  var req = event.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Page loads: network, or the offline page if it's down.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(function() { return OFFLINE_URL ? caches.match(OFFLINE_URL) : Response.error(); })
    );
    return;
  }

  if (isCover(url)) {
    event.respondWith(coverResponse(req, url));
    return;
  }

  // Static files: network first, with the cache taking over if the network
  // is slow or down.
  if (isStaticAsset(url)) {
    event.respondWith(staticResponse(req));
  }
});

function staticResponse(req) {
  return new Promise(function(resolve, reject) {
    var settled = false;
    function ok(res) { if (!settled) { settled = true; resolve(res); } }
    function fromCache() {
      return caches.match(req).then(function(hit) { if (hit) ok(hit); return hit; });
    }
    var timer = setTimeout(fromCache, STATIC_WAIT_MS);
    fetch(req).then(function(res) {
      clearTimeout(timer);
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(STATIC_CACHE).then(function(cache) { cache.put(req, copy); });
      }
      ok(res);
    }, function() {
      clearTimeout(timer);
      fromCache().then(function(hit) {
        if (!hit && !settled) { settled = true; reject(new Error('offline')); }
      });
    });
  });
}

function isCover(url) {
  return /\/(series_)?cover\/\d+/.test(url.pathname);
}

// Cache a cover (replacing any older version of it) and keep the cache
// under its cap, dropping the oldest first.
function storeCover(req, res) {
  return caches.open(COVER_CACHE).then(function(cache) {
    var path = new URL(req.url).pathname;
    return cache.keys().then(function(keys) {
      var stale = keys.filter(function(k) { return new URL(k.url).pathname === path && k.url !== req.url; });
      return Promise.all(stale.map(function(k) { return cache.delete(k); }))
        .then(function() { return cache.put(req, res); })
        .then(function() { return cache.keys(); })
        .then(function(all) {
          var extra = all.length - MAX_COVERS;
          return Promise.all(all.slice(0, Math.max(0, extra)).map(function(k) { return cache.delete(k); }));
        });
    });
  });
}

function coverResponse(req, url) {
  return caches.open(COVER_CACHE).then(function(cache) { return cache.match(req); }).then(function(hit) {
    if (hit) return hit;
    return fetch(req).then(function(res) {
      if (res && res.ok) storeCover(req, res.clone());
      return res;
    });
  });
}

// Warm the cover cache for URLs the page expects to show soon: a few at a
// time, skipping what's already stored.
var warming = false;
var warmQueue = [];
function warmNext() {
  if (!warmQueue.length) { warming = false; return; }
  warming = true;
  var batch = warmQueue.splice(0, 4);
  Promise.all(batch.map(function(u) {
    var req = new Request(u, { credentials: 'same-origin' });
    return caches.open(COVER_CACHE).then(function(cache) {
      return cache.match(req).then(function(hit) {
        if (hit) return null;
        return fetch(req).then(function(res) { return res && res.ok ? storeCover(req, res.clone()) : null; });
      });
    }).catch(function() {});
  })).then(warmNext);
}

self.addEventListener('message', function(event) {
  var data = event.data;
  if (!data || data.type !== 'prefetch-covers' || !Array.isArray(data.urls)) return;
  data.urls.forEach(function(u) {
    try {
      var url = new URL(u, self.location.href);
      if (url.origin === self.location.origin && isCover(url)) warmQueue.push(url.href);
    } catch (e) {}
  });
  warmQueue = warmQueue.slice(0, 200);
  if (!warming) warmNext();
});
