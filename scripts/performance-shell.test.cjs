// scripts/performance-shell.test.cjs
// Regression tests for render-blocking asset removal, lazy Turnstile loading, and SW shell caching.
// Guards against reintroducing CSS @import chains, blocking scripts, duplicate logos, or missing SW cache logic.
// RELEVANT FILES: index.html, admin.html, styles/app.css, scripts/member/auth.js, service-worker.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  BUNDLE_VERSION,
  CSS_FILES,
  CORE_JS_FILES,
  LAZY_JS_CHUNKS,
} = require('./build-member-bundles.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('styles/app.css has no @import rules, admin.html keeps tokens before app, and index.html uses 1 CSS bundle + non-blocking fonts', () => {
  const appCss = read('styles/app.css');
  assert.equal(/@import\b/i.test(appCss), false, 'styles/app.css must not use @import');

  const adminHtml = read('admin.html');
  const tokensIdx = adminHtml.search(/<link rel="stylesheet" href="\.\/styles\/tokens\.css(\?v=[^"]+)?">/);
  const appIdx = adminHtml.search(/<link rel="stylesheet" href="\.\/styles\/app\.css(\?v=[^"]+)?">/);
  assert.ok(tokensIdx !== -1 && appIdx !== -1 && tokensIdx < appIdx, 'admin.html must link tokens.css before app.css');

  const indexHtml = read('index.html');
  const headHtml = indexHtml.replace(/<noscript>[\s\S]*?<\/noscript>/gi, '');
  const blockingSheets = [...headHtml.matchAll(/<link\b[^>]*\srel=["']stylesheet["'][^>]*>/gi)].map((m) => m[0]);
  assert.equal(blockingSheets.length, 1, 'index.html must have only 1 render-blocking stylesheet');
  assert.ok(
    blockingSheets[0].includes(`./styles/member-bundle.min.css?v=${BUNDLE_VERSION}`),
    'index.html must link the versioned member CSS bundle'
  );
  assert.match(
    indexHtml,
    /<link rel="preload" as="style" href="https:\/\/fonts\.googleapis\.com\/css2\?[^"]+" onload="this\.onload=null;this\.rel='stylesheet'">/,
    'Google Fonts must load non-blocking with preload + onload'
  );
  assert.match(
    indexHtml,
    /<noscript><link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com\/css2\?[^"]+"><\/noscript>/,
    'Google Fonts must include a <noscript> fallback'
  );
  assert.deepEqual(CSS_FILES, [
    'styles/tailwind.css',
    'styles/tokens.css',
    'styles/app.css',
    'styles/member-shell.css',
    'styles/madness-theme.css',
    'styles/member-feedback.css',
    'styles/member-screens.css',
  ]);
  assert.ok(fs.existsSync(path.join(ROOT, 'styles/member-bundle.min.css')));
});

test('index.html has zero parser-blocking external scripts, drops eager messaging, and preserves core bundle order', () => {
  const html = read('index.html');
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
  const externalTags = scriptTags.filter((attrs) => /\bsrc\s*=/i.test(attrs));

  assert.equal(externalTags.length, 8, 'index.html must load 1 async gtag + 6 deferred CDN + 1 deferred local bundle');
  for (const attrs of externalTags) {
    assert.ok(
      /\b(defer|async)\b/i.test(attrs),
      `External script must not be parser-blocking: <script ${attrs}>`
    );
  }
  assert.equal(html.includes('firebase-messaging-compat.js'), false, 'firebase-messaging-compat.js must be lazy-loaded');

  const srcs = externalTags
    .filter((attrs) => /\bdefer\b/i.test(attrs))
    .map((attrs) => attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i)[1]);

  assert.deepEqual(srcs, [
    'https://unpkg.com/lucide@1.60.0/dist/umd/lucide.min.js',
    'https://cdn.jsdelivr.net/npm/dompurify@3.0.5/dist/purify.min.js',
    'https://www.gstatic.com/firebasejs/10.12.5/firebase-app-compat.js',
    'https://www.gstatic.com/firebasejs/10.12.5/firebase-auth-compat.js',
    'https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore-compat.js',
    'https://www.gstatic.com/firebasejs/10.12.5/firebase-functions-compat.js',
    `./scripts/dist/member-core.min.js?v=${BUNDLE_VERSION}`,
  ]);

  assert.deepEqual(CORE_JS_FILES, [
    'scripts/member/banner.js',
    'scripts/app-accessibility.js',
    'scripts/member/firebase.js',
    'scripts/member/helpers.js',
    'scripts/member/lazy-loader.js',
    'scripts/member/state.js',
    'scripts/member/listeners.js',
    'scripts/member/auth.js',
    'scripts/member/render.js',
    'scripts/member/screens/class-helpers.js',
    'scripts/member/screens/agenda.js',
    'scripts/member/actions.js',
    'scripts/member/interactions.js',
    'scripts/member/modal.js',
    'scripts/member/main.js',
  ]);
  assert.deepEqual(Object.values(LAZY_JS_CHUNKS).flat(), [
    'scripts/member/screens/history.js',
    'scripts/member/screens/history-backfill.js',
    'scripts/member/screens/profile.js',
    'scripts/member/screens/class-details.js',
    'scripts/member/push.js',
    'scripts/reel-template.js',
    'scripts/member/feedback.js',
  ]);
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/dist/member-core.min.js')));
  for (const chunkPath of Object.keys(LAZY_JS_CHUNKS)) {
    assert.ok(fs.existsSync(path.join(ROOT, chunkPath)), `Missing built lazy chunk: ${chunkPath}`);
  }
});

test('index.html inlines iOS viewport guard and unifies lazy brand logo tags', () => {
  const html = read('index.html');
  assert.equal(/src=["']\.\/scripts\/member\/viewport\.js/i.test(html), false);
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/member/viewport.js')));

  const inlineMatch = html.match(/<script>\s*(\(\(\)\s*=>\s*\{[\s\S]*?--ios-home-inset[\s\S]*?\}\)\(\);)\s*<\/script>/);
  assert.ok(inlineMatch, 'index.html must inline the iOS home-indicator guard');

  const props = new Map();
  const root = { dataset: {}, style: { setProperty: (k, v) => props.set(k, v) } };
  vm.runInNewContext(inlineMatch[1], {
    navigator: { standalone: true, userAgent: 'iPhone' },
    document: { documentElement: root },
    window: { screen: { width: 402, height: 874 }, matchMedia: () => ({ matches: false }), addEventListener() {} },
  });
  assert.equal(root.dataset.iosStandalone, '');
  assert.equal(props.get('--ios-home-inset'), '34px');

  const logoTags = [...html.matchAll(/<img\b[^>]*madness-cross-training-logo\.webp[^>]*>/gi)].map((m) => m[0]);
  assert.equal(logoTags.length, 2);
  for (const tag of logoTags) {
    assert.ok(tag.includes('src="./images/madness-cross-training-logo.webp?v=20261218-img"'), `Unify logo URL: ${tag}`);
    assert.ok(/\bwidth=["']860["']/i.test(tag) && /\bheight=["']215["']/i.test(tag), `Set 860x215 dimensions: ${tag}`);
    assert.ok(/\bloading=["']lazy["']/i.test(tag), `Add loading="lazy": ${tag}`);
  }
});

test('Turnstile is absent from index.html and dynamically injected once only on renderAuthScreen', async () => {
  const html = read('index.html');
  assert.equal(html.includes('challenges.cloudflare.com/turnstile'), false);

  const appended = [];
  const rendered = [];
  const authButton = { disabled: false, onclick: null };
  const authToggle = { onclick: null };
  const widgetContainer = { dataset: {}, isConnected: true };
  const win = { addEventListener() {} };
  const doc = {
    head: { appendChild(el) { appended.push(el); } },
    createElement: () => ({ src: '', async: false, defer: false, onload: null, onerror: null, addEventListener() {}, remove() {} }),
    querySelector: (sel) => appended.find((s) => sel.includes(s.src)) || null,
    getElementById: (id) => (
      id === 'auth-button' ? authButton
      : id === 'turnstile-widget' ? widgetContainer
      : id === 'auth-toggle' ? authToggle
      : null
    ),
    addEventListener() {},
  };

  const ctx = {
    console, setTimeout: () => 0, window: win, document: doc,
    authContainer: { innerHTML: '', style: {} },
    appContainer: { style: {} },
    loadingSpinner: { classList: { remove() {}, add() {} } },
    lucide: { createIcons() {} },
    app: { handleAuth() {} },
  };
  vm.runInNewContext(read('scripts/member/auth.js'), ctx);

  // Before renderAuthScreen is called (signed-in path), zero Turnstile scripts are injected.
  assert.equal(appended.length, 0);

  // Calling renderAuthScreen injects Turnstile once and disables button until ready.
  ctx.renderAuthScreen(true);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].src, 'https://challenges.cloudflare.com/turnstile/v0/api.js');
  assert.equal(appended[0].async, true);
  assert.equal(appended[0].defer, true);
  assert.equal(authButton.disabled, true);

  // Toggling to register while script is in-flight must not inject a duplicate script.
  ctx.renderAuthScreen(false);
  assert.equal(appended.length, 1);

  // Once script loads and exposes window.turnstile.render, widget renders and button enables.
  win.turnstile = { render: (el, opts) => rendered.push({ el, opts }) };
  appended[0].onload();
  await tick();
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].opts.sitekey, '0x4AAAAAABwCDMFGoF_Z-wjY');
  assert.equal(authButton.disabled, false);
});

test('lazy-loader deduplicates script loads, shows retry toast on offline miss, and defers push/feedback', async () => {
  const appended = [];
  const toasts = [];
  let renders = 0;
  let backfills = 0;
  let watchedPermissions = 0;
  const win = {};
  const doc = {
    head: { appendChild(el) { appended.push(el); } },
    createElement: () => ({
      src: '', async: false, defer: false, onload: null, onerror: null, addEventListener() {},
      remove() { const idx = appended.indexOf(this); if (idx !== -1) appended.splice(idx, 1); },
    }),
    querySelector: (sel) => appended.find((s) => sel.includes(s.src)) || null,
  };
  const ctx = {
    console: { warn() {} }, window: win, document: doc,
    state: { currentScreen: 'history' },
    firebase: {},
    scheduleRender: () => { renders += 1; },
    showToast: (msg, type, opts) => toasts.push({ msg, type, opts }),
  };
  vm.runInNewContext(read('scripts/member/lazy-loader.js'), ctx);
  assert.equal(win.madnessLoader.MEMBER_BUNDLE_VERSION, BUNDLE_VERSION, 'lazy-loader version must match BUNDLE_VERSION');

  // Deduplicates concurrent history chunk loads and runs backfill + render on completion.
  const p1 = ctx.requestScreenChunk('history');
  const p2 = ctx.requestScreenChunk('history');
  assert.equal(appended.length, 1);
  assert.equal(appended[0].src, `./scripts/dist/member-history.min.js?v=${BUNDLE_VERSION}`);
  ctx.getHistoryScreenHTML = () => '<section>ok</section>';
  ctx.ensureHistoryBackfill = () => { backfills += 1; };
  appended[0].onload();
  await Promise.all([p1, p2]);
  assert.equal(backfills, 1);
  assert.equal(renders, 1);

  // Offline error on profile chunk cleans up script tag, shows inline retry toast, and retries cleanly.
  ctx.state.currentScreen = 'profile';
  const failed = ctx.requestScreenChunk('profile');
  assert.equal(appended.length, 2);
  appended[1].onerror(new Error('offline'));
  assert.equal(await failed, false);
  assert.equal(appended.length, 1, 'failed script tag must be removed');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].msg, /data-action="retry-screen"/);
  assert.equal(toasts[0].opts.html, true);

  // Clearing failure and retrying succeeds.
  win.madnessLoader.clearScreenFailure('profile');
  const retry = ctx.requestScreenChunk('profile');
  assert.equal(appended.length, 2);
  ctx.getProfileScreenHTML = () => '<section>profile</section>';
  appended[1].onload();
  assert.equal(await retry, true);
  assert.equal(renders, 2);

  // Push chunk loads firebase-messaging-compat.js first, then member-push.min.js, then watches permissions.
  const pushPromise = ctx.ensurePushChunk();
  assert.equal(appended.length, 3);
  assert.match(appended[2].src, /firebase-messaging-compat\.js$/);
  ctx.firebase.messaging = () => ({});
  appended[2].onload();
  await tick();
  assert.equal(appended.length, 4);
  assert.match(appended[3].src, /member-push\.min\.js/);
  ctx.ensureFreshFcmToken = async () => {};
  ctx.watchNotificationPermission = () => { watchedPermissions += 1; };
  appended[3].onload();
  await pushPromise;
  assert.equal(watchedPermissions, 1);

  // Feedback chunk loads on demand once.
  const fbPromise = ctx.ensureFeedbackChunk();
  assert.equal(appended.length, 5);
  assert.match(appended[4].src, /member-feedback\.min\.js/);
  win.madnessFeedback = { setReady() {} };
  appended[4].onload();
  await fbPromise;
});

test('service-worker.js precaches shell and member images, serves versioned images cache-first, prunes old caches, and keeps push', async () => {
  const swSource = read('service-worker.js');
  const listeners = new Map();
  let bgHandler = null;
  let skippedWaiting = false;
  let claimedClients = false;
  const openedWindows = [];
  const notifications = [];

  const cacheStore = new Map([
    ['madness-shell-old', new Map([['/', { body: 'old', ok: true, type: 'basic', clone() { return this; } }]])],
  ]);

  let putHook = null;
  const makeCache = (name) => {
    if (!cacheStore.has(name)) cacheStore.set(name, new Map());
    const bucket = cacheStore.get(name);
    return {
      async addAll(urls) {
        for (const u of urls) bucket.set(u, { url: u, body: `cached:${u}`, ok: true, type: 'basic', clone() { return this; } });
      },
      async match(req) {
        const key = typeof req === 'string' ? req : new URL(req.url).pathname + new URL(req.url).search;
        return bucket.get(key) || bucket.get(typeof req === 'string' ? req : req.url) || undefined;
      },
      async put(req, res) {
        const key = typeof req === 'string' ? req : new URL(req.url).pathname + new URL(req.url).search;
        if (putHook) await putHook(key, res);
        bucket.set(key, res);
      },
    };
  };

  let fetchImpl = async (req) => ({
    url: req.url, body: `network:${req.url}`, ok: true, type: 'basic', clone() { return this; },
  });

  const selfObj = {
    location: { origin: 'https://madness.chinito.cc' },
    registration: {
      scope: 'https://madness.chinito.cc/',
      showNotification: (title, opts) => notifications.push({ title, opts }),
    },
    clients: {
      claim: async () => { claimedClients = true; },
      matchAll: async () => [],
      openWindow: async (url) => { openedWindows.push(url); },
    },
    skipWaiting: () => { skippedWaiting = true; },
    addEventListener: (name, fn) => listeners.set(name, fn),
  };

  const ctx = {
    self: selfObj,
    clients: selfObj.clients,
    console,
    URL,
    Response: { error: () => ({ error: true }) },
    importScripts() {},
    firebase: {
      initializeApp() {},
      messaging: () => ({ onBackgroundMessage: (fn) => { bgHandler = fn; } }),
    },
    caches: {
      open: async (name) => makeCache(name),
      keys: async () => [...cacheStore.keys()],
      delete: async (name) => cacheStore.delete(name),
    },
    fetch: (req) => fetchImpl(req),
  };

  vm.runInNewContext(swSource, ctx);

  assert.ok(listeners.has('install'), 'SW must register install handler');
  assert.ok(listeners.has('activate'), 'SW must register activate handler');
  assert.ok(listeners.has('fetch'), 'SW must register fetch handler');
  assert.ok(listeners.has('notificationclick'), 'SW must keep notificationclick handler');
  assert.equal(typeof bgHandler, 'function', 'SW must keep onBackgroundMessage handler');

  // 1. Install precaches 12-URL local shell + member images (no duplicate '/') and calls skipWaiting()
  const waitPromises = [];
  listeners.get('install')({ waitUntil: (p) => waitPromises.push(p) });
  await Promise.all(waitPromises);
  assert.equal(skippedWaiting, true);
  const currentBucket = cacheStore.get('madness-shell-v8');
  const expectedImageUrls = [
    '/images/backgrounds/madness-texture-mobile.webp?v=20261218-img',
    '/images/madness-cross-training-logo.webp?v=20261218-img',
    '/images/thumbs/functional.webp?v=20261218-img',
    '/images/thumbs/capoeira.webp?v=20261218-img',
    '/images/thumbs/HIIT.webp?v=20261218-img',
    '/images/thumbs/trx.webp?v=20261218-img',
    '/images/thumbs/yoga.webp?v=20261218-img',
  ];
  assert.equal(currentBucket?.size, 12, 'PRECACHE_URLS must precache 5 core shell URLs + 7 optimized member images');
  assert.equal(currentBucket?.has('/'), false, 'PRECACHE_URLS must not duplicate / alongside /index.html');
  assert.ok(currentBucket?.has('/index.html'));
  assert.ok(currentBucket?.has('/manifest.json'));
  assert.ok(currentBucket?.has(`/styles/member-bundle.min.css?v=${BUNDLE_VERSION}`));
  assert.ok(currentBucket?.has(`/scripts/dist/member-core.min.js?v=${BUNDLE_VERSION}`));
  assert.ok(currentBucket?.has('/images/icon-192x192.png'));
  for (const imgUrl of expectedImageUrls) {
    assert.ok(currentBucket?.has(imgUrl), `PRECACHE_URLS must include ${imgUrl}`);
  }

  // 2. Activate prunes old cache buckets and calls clients.claim()
  waitPromises.length = 0;
  listeners.get('activate')({ waitUntil: (p) => waitPromises.push(p) });
  await Promise.all(waitPromises);
  assert.equal(claimedClients, true);
  assert.equal(cacheStore.has('madness-shell-old'), false);
  assert.equal(cacheStore.has('madness-shell-v8'), true);

  // 3. Bypass non-GET and all third-party origins
  const bypassCases = [
    { method: 'POST', url: 'https://madness.chinito.cc/api/book', mode: 'cors' },
    { method: 'GET', url: 'https://firestore.googleapis.com/v1/projects/madnessscheds', mode: 'cors' },
    { method: 'GET', url: 'https://identitytoolkit.googleapis.com/v1/accounts', mode: 'cors' },
    { method: 'GET', url: 'https://us-central1-madnessscheds.cloudfunctions.net/createBooking', mode: 'cors' },
    { method: 'GET', url: 'https://fcmregistrations.googleapis.com/v1/projects/madnessscheds', mode: 'cors' },
    { method: 'GET', url: 'https://challenges.cloudflare.com/turnstile/v0/api.js', mode: 'no-cors' },
    { method: 'GET', url: 'https://www.googletagmanager.com/gtag/js?id=G-897Y4PVBEN', mode: 'no-cors' },
  ];
  for (const request of bypassCases) {
    let intercepted = false;
    listeners.get('fetch')({ request, respondWith: () => { intercepted = true; }, waitUntil() {} });
    assert.equal(intercepted, false, `Must bypass ${request.method} ${request.url}`);
  }

  // 4. Stale-while-revalidate serves cached static asset immediately and keeps slow cache.put in event.waitUntil
  let releasePut;
  let waitSettled = false;
  putHook = () => new Promise((resolve) => { releasePut = resolve; });
  let swrResponse;
  const bgWaits = [];
  const bundleCssPath = `/styles/member-bundle.min.css?v=${BUNDLE_VERSION}`;
  listeners.get('fetch')({
    request: { method: 'GET', url: `https://madness.chinito.cc${bundleCssPath}`, mode: 'no-cors' },
    respondWith: (p) => { swrResponse = p; },
    waitUntil: (p) => bgWaits.push(p),
  });
  const firstRes = await swrResponse;
  assert.equal(firstRes.body, `cached:${bundleCssPath}`);
  const swrDone = Promise.all(bgWaits).then(() => { waitSettled = true; });
  await tick();
  assert.equal(waitSettled, false, 'event.waitUntil must wait for cache.put to complete');
  releasePut();
  await swrDone;
  assert.equal(
    cacheStore.get('madness-shell-v8').get(bundleCssPath).body,
    `network:https://madness.chinito.cc${bundleCssPath}`
  );

  // 4b. Versioned /images/ hits return from cache with 0 network fetch calls; misses fetch and cache
  putHook = null;
  let imageFetchCount = 0;
  const origFetchImpl = fetchImpl;
  fetchImpl = async (req) => {
    imageFetchCount += 1;
    return origFetchImpl(req);
  };
  for (const imgUrl of expectedImageUrls) {
    let imgRes;
    const imgWaits = [];
    listeners.get('fetch')({
      request: { method: 'GET', url: `https://madness.chinito.cc${imgUrl}`, mode: 'no-cors' },
      respondWith: (p) => { imgRes = p; },
      waitUntil: (p) => imgWaits.push(p),
    });
    assert.equal((await imgRes).body, `cached:${imgUrl}`);
    assert.equal(imgWaits.length, 0, `Cached versioned image must not trigger background revalidation: ${imgUrl}`);
  }
  assert.equal(imageFetchCount, 0, 'Precached versioned images must issue 0 network requests');

  let heroMissRes;
  const heroMissWaits = [];
  const heroUrl = '/images/functional.webp?v=20261218-img';
  listeners.get('fetch')({
    request: { method: 'GET', url: `https://madness.chinito.cc${heroUrl}`, mode: 'no-cors' },
    respondWith: (p) => { heroMissRes = p; },
    waitUntil: (p) => heroMissWaits.push(p),
  });
  assert.equal((await heroMissRes).body, `network:https://madness.chinito.cc${heroUrl}`);
  assert.equal(imageFetchCount, 1);
  await Promise.all(heroMissWaits);
  assert.ok(cacheStore.get('madness-shell-v8').has(heroUrl), 'Versioned image miss must be stored in cache');
  fetchImpl = origFetchImpl;

  // 5. Cache-miss asset and online navigation keep cache.put in event.waitUntil and survive storage errors
  putHook = async () => { throw new Error('QuotaExceededError'); };
  let missRes;
  const missWaits = [];
  listeners.get('fetch')({
    request: { method: 'GET', url: 'https://madness.chinito.cc/images/new.png', mode: 'no-cors' },
    respondWith: (p) => { missRes = p; },
    waitUntil: (p) => missWaits.push(p),
  });
  assert.equal((await missRes).body, 'network:https://madness.chinito.cc/images/new.png');
  assert.equal(missWaits.length, 1);
  await Promise.all(missWaits);

  let navOnlineRes;
  const navWaits = [];
  listeners.get('fetch')({
    request: { method: 'GET', url: 'https://madness.chinito.cc/', mode: 'navigate' },
    respondWith: (p) => { navOnlineRes = p; },
    waitUntil: (p) => navWaits.push(p),
  });
  assert.equal((await navOnlineRes).body, 'network:https://madness.chinito.cc/');
  assert.equal(navWaits.length, 1);
  await Promise.all(navWaits);
  putHook = null;

  // 6. Navigation uses network-first and falls back to cached /index.html offline for both / and deep links
  fetchImpl = async () => { throw new Error('offline'); };
  let rootOfflineRes;
  listeners.get('fetch')({
    request: { method: 'GET', url: 'https://madness.chinito.cc/', mode: 'navigate' },
    respondWith: (p) => { rootOfflineRes = p; },
    waitUntil() {},
  });
  assert.equal((await rootOfflineRes).body, 'cached:/index.html');

  let navResponse;
  listeners.get('fetch')({
    request: { method: 'GET', url: 'https://madness.chinito.cc/?screen=classDetails&classId=abc', mode: 'navigate' },
    respondWith: (p) => { navResponse = p; },
    waitUntil() {},
  });
  assert.equal((await navResponse).body, 'cached:/index.html');

  // 7. Push notification click navigation remains intact
  waitPromises.length = 0;
  listeners.get('notificationclick')({
    notification: { close() {}, data: { classId: 'cls-42' } },
    waitUntil: (p) => waitPromises.push(p),
  });
  await Promise.all(waitPromises);
  assert.deepEqual(openedWindows, ['/?screen=classDetails&classId=cls-42']);
});

function readWebpDimensions(absPath) {
  const buf = fs.readFileSync(absPath);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF', `Expected RIFF header in ${absPath}`);
  assert.equal(buf.toString('ascii', 8, 12), 'WEBP', `Expected WEBP header in ${absPath}`);
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  throw new Error(`Unsupported WebP chunk ${chunk} in ${absPath}`);
}

test('member images, CSS light layers, thumbnails, and byte/RGBA budgets stay optimized', () => {
  // 1. CSS light layers use gradients + inline SVG + mobile texture WebP
  const themeCss = read('styles/madness-theme.css');
  assert.equal(themeCss.includes('madness-green-light.webp'), false, 'madness-theme.css must replace green-light WebP with CSS gradients');
  assert.equal(themeCss.includes('madness-pink-arcs.webp'), false, 'madness-theme.css must replace pink-arcs WebP with compact vector');
  assert.ok(themeCss.includes("madness-texture-mobile.webp?v=20261218-img"), 'madness-theme.css must load mobile texture WebP');
  assert.match(themeCss, /\.app-stage::before\s*\{[\s\S]*?radial-gradient\(/);
  assert.ok(themeCss.includes('.app-stage:has(#agenda-background[hidden])::after'), 'Preserve #agenda-background hidden rule');

  // 2. coverHelper provides versioned thumbnails and full covers with fallbacks and rejects unsafe URLs
  const helperCtx = { Intl, Date, Number, String, URL };
  const coverHelper = vm.runInNewContext(`${read('scripts/member/helpers.js')}\n;coverHelper;`, helperCtx);
  assert.equal(coverHelper.thumbForClassName('Funcional'), 'images/thumbs/functional.webp?v=20261218-img');
  assert.equal(coverHelper.thumbForClassName('Capoeira'), 'images/thumbs/capoeira.webp?v=20261218-img');
  assert.equal(coverHelper.thumbForClassName('HIIT'), 'images/thumbs/HIIT.webp?v=20261218-img');
  assert.equal(coverHelper.thumbForClassName('TRX'), 'images/thumbs/trx.webp?v=20261218-img');
  assert.equal(coverHelper.thumbForClassName('Yoga'), 'images/thumbs/yoga.webp?v=20261218-img');
  assert.equal(coverHelper.thumbForClass({ name: 'Custom', image: 'https://example.com/a.webp' }), 'https://example.com/a.webp');
  assert.equal(coverHelper.thumbForClass({ name: 'Custom', image: 'javascript:alert(1)' }), 'images/icon-192x192.png');
  assert.equal(coverHelper.thumbForClass({ name: 'Custom', image: 'https://example.com/a.png" data-probe="attr-injected' }), 'images/icon-192x192.png');
  assert.equal(coverHelper.thumbForClass({ name: 'Custom' }), 'images/icon-192x192.png');
  assert.equal(coverHelper.forClassName('Funcional'), 'images/functional.webp?v=20261218-img');
  assert.equal(coverHelper.forClass({ name: 'Custom', image: 'https://example.com/b.webp' }), 'https://example.com/b.webp');
  assert.equal(coverHelper.forClass({ name: 'Custom', image: 'javascript:alert(1)' }), 'images/icon-192x192.png');
  assert.equal(coverHelper.forClass({ name: 'Custom', image: 'https://example.com/a.png" data-probe="attr-injected' }), 'images/icon-192x192.png');
  assert.equal(coverHelper.forClass({ name: 'Custom' }), 'images/icon-192x192.png');

  // 3. Agenda and History rows use thumbForClass with 44x44 dimensions and escapeHtmlAttr; hero cards keep forClassName/forClass
  const agendaJs = read('scripts/member/screens/agenda.js');
  const historyJs = read('scripts/member/screens/history.js');
  const detailsJs = read('scripts/member/screens/class-details.js');
  assert.match(agendaJs, /<img src="\$\{escapeHtmlAttr\(coverHelper\.thumbForClass\(cls\)\)\}" alt="" width="44" height="44"/);
  assert.match(agendaJs, /coverHelper\.forClassName\(next\.className\)/);
  assert.match(historyJs, /coverHelper\.thumbForClass\(related\)/);
  assert.match(historyJs, /coverHelper\.thumbForClassName\(booking\.className/);
  assert.match(historyJs, /<img src="\$\{escapeHtmlAttr\(cover\)\}" alt="" width="44" height="44"/);
  assert.match(detailsJs, /<img src="\$\{escapeHtmlAttr\(coverHelper\.forClass\(cls\)\)\}" class="class-detail-hero-image"/);

  // 4. Asset dimensions and byte/RGBA budgets
  const bgPath = path.join(ROOT, 'images/backgrounds/madness-texture-mobile.webp');
  const logoPath = path.join(ROOT, 'images/madness-cross-training-logo.webp');
  const classNames = ['functional', 'capoeira', 'HIIT', 'trx', 'yoga'];

  const bgBytes = fs.statSync(bgPath).size;
  assert.ok(bgBytes < 40 * 1024, `Background transfer must stay under 40 KiB (got ${bgBytes} B)`);

  const logoDims = readWebpDimensions(logoPath);
  assert.deepEqual(logoDims, { width: 860, height: 215 }, 'Brand logo WebP must be 860x215');

  const agendaAssetPaths = [bgPath, logoPath];
  for (const name of classNames) {
    const thumbPath = path.join(ROOT, `images/thumbs/${name}.webp`);
    const heroPath = path.join(ROOT, `images/${name}.webp`);
    assert.deepEqual(readWebpDimensions(thumbPath), { width: 128, height: 128 }, `Thumbnail ${name} must be 128x128`);
    assert.deepEqual(readWebpDimensions(heroPath), { width: 640, height: 640 }, `Hero cover ${name} must be 640x640`);
    agendaAssetPaths.push(thumbPath);
  }

  let totalBytes = 0;
  let totalRgbaBytes = 0;
  for (const abs of agendaAssetPaths) {
    totalBytes += fs.statSync(abs).size;
    const { width, height } = readWebpDimensions(abs);
    totalRgbaBytes += width * height * 4;
  }
  assert.ok(totalBytes < 180 * 1024, `Cold Agenda image transfer must stay under 180 KiB (got ${totalBytes} B)`);
  assert.ok(totalRgbaBytes < 5 * 1024 * 1024, `Cold Agenda RGBA memory must stay under 5 MiB (got ${totalRgbaBytes} B)`);

  // 5. Legacy admin/reel assets remain intact on disk
  for (const legacy of [
    'images/madness-cross-training-logo.png',
    'images/backgrounds/madness-texture.webp',
    'images/backgrounds/madness-green-light.webp',
    'images/backgrounds/madness-pink-arcs.webp',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, legacy)), `Legacy asset must remain for admin/reels: ${legacy}`);
  }
});
