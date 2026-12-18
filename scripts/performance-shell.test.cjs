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

  const logoTags = [...html.matchAll(/<img\b[^>]*madness-cross-training-logo\.png[^>]*>/gi)].map((m) => m[0]);
  assert.equal(logoTags.length, 2);
  for (const tag of logoTags) {
    assert.ok(tag.includes('src="./images/madness-cross-training-logo.png?v=20261112-v2"'), `Unify logo URL: ${tag}`);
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

  // Deduplicates concurrent history chunk loads and runs backfill + render on completion.
  const p1 = ctx.requestScreenChunk('history');
  const p2 = ctx.requestScreenChunk('history');
  assert.equal(appended.length, 1);
  assert.match(appended[0].src, /member-history\.min\.js/);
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

test('service-worker.js precaches 5-URL shell, prunes old caches, handles fetch strategies, bypasses APIs, and keeps push', async () => {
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

  // 1. Install precaches 5-URL local shell (no duplicate '/') and calls skipWaiting()
  const waitPromises = [];
  listeners.get('install')({ waitUntil: (p) => waitPromises.push(p) });
  await Promise.all(waitPromises);
  assert.equal(skippedWaiting, true);
  const currentBucket = cacheStore.get('madness-shell-v5');
  assert.equal(currentBucket?.size, 5, 'PRECACHE_URLS must precache exactly 5 core URLs');
  assert.equal(currentBucket?.has('/'), false, 'PRECACHE_URLS must not duplicate / alongside /index.html');
  assert.ok(currentBucket?.has('/index.html'));
  assert.ok(currentBucket?.has('/manifest.json'));
  assert.ok(currentBucket?.has(`/styles/member-bundle.min.css?v=${BUNDLE_VERSION}`));
  assert.ok(currentBucket?.has(`/scripts/dist/member-core.min.js?v=${BUNDLE_VERSION}`));
  assert.ok(currentBucket?.has('/images/icon-192x192.png'));

  // 2. Activate prunes old cache buckets and calls clients.claim()
  waitPromises.length = 0;
  listeners.get('activate')({ waitUntil: (p) => waitPromises.push(p) });
  await Promise.all(waitPromises);
  assert.equal(claimedClients, true);
  assert.equal(cacheStore.has('madness-shell-old'), false);
  assert.equal(cacheStore.has('madness-shell-v5'), true);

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
    cacheStore.get('madness-shell-v5').get(bundleCssPath).body,
    `network:https://madness.chinito.cc${bundleCssPath}`
  );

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
