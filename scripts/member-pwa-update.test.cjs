// scripts/member-pwa-update.test.cjs
// Verifies index.html script URLs match service-worker.js precache and tests PWA upgrade from main.
// Prevents stale-while-revalidate caches on main from mixing old and new member scripts after deploy.
// RELEVANT FILES: index.html, service-worker.js, scripts/member/state.js, scripts/member/listeners.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const ORIGIN = 'https://madness.chinito.cc';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractLocalShellUrls(html) {
  const urls = [];
  for (const m of html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["'](\.\/[^"']+)["']/gi)) {
    urls.push(m[1].slice(1));
  }
  for (const m of html.matchAll(/<script\b[^>]*src=["'](\.\/[^"']+)["'][^>]*>/gi)) {
    urls.push(m[1].slice(1));
  }
  return urls;
}

function loadServiceWorker(source, cacheStore, fetchImpl) {
  const listeners = new Map();
  const makeCache = (name) => {
    if (!cacheStore.has(name)) cacheStore.set(name, new Map());
    const bucket = cacheStore.get(name);
    return {
      async addAll(urls) {
        for (const u of urls) {
          const res = await fetchImpl({ url: `${ORIGIN}${u}`, method: 'GET' });
          bucket.set(u, res);
        }
      },
      async match(req) {
        const key = typeof req === 'string' ? req : new URL(req.url).pathname + new URL(req.url).search;
        return bucket.get(key) || undefined;
      },
      async put(req, res) {
        const key = typeof req === 'string' ? req : new URL(req.url).pathname + new URL(req.url).search;
        bucket.set(key, res);
      },
    };
  };

  const selfObj = {
    location: { origin: ORIGIN },
    registration: { scope: `${ORIGIN}/`, showNotification() {} },
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => {} },
    skipWaiting() {},
    addEventListener: (name, fn) => listeners.set(name, fn),
  };
  vm.runInNewContext(source, {
    self: selfObj,
    clients: selfObj.clients,
    console: { log() {}, warn() {}, error() {} },
    URL,
    Response: { error: () => ({ ok: false, error: true, text: async () => '' }) },
    importScripts() {},
    firebase: { initializeApp() {}, messaging: () => ({ onBackgroundMessage() {} }) },
    caches: {
      open: async (name) => makeCache(name),
      keys: async () => [...cacheStore.keys()],
      delete: async (name) => cacheStore.delete(name),
    },
    fetch: (req) => fetchImpl(req),
  });

  async function dispatchFetch(pathnameAndSearch, mode = 'no-cors') {
    let responsePromise;
    const waits = [];
    listeners.get('fetch')({
      request: { method: 'GET', url: `${ORIGIN}${pathnameAndSearch}`, mode },
      respondWith: (p) => { responsePromise = p; },
      waitUntil: (p) => waits.push(p),
    });
    const res = await responsePromise;
    await Promise.all(waits);
    return res;
  }

  async function runLifecycle(name) {
    const waits = [];
    listeners.get(name)({ waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  }

  return { dispatchFetch, runLifecycle };
}

function bootMemberAndLoadReservations(scriptBodies) {
  const callbacks = {};
  const elements = new Map();
  let authCb = null;
  let rafQueue = [];

  const getEl = (id) => {
    if (id === 'class-modal') return null;
    if (!elements.has(id)) {
      elements.set(id, {
        id, innerHTML: '', textContent: '', href: 'https://docs.google.com/forms/', style: {}, dataset: {}, scrollTop: 0, open: false, hidden: false,
        parentElement: { hidden: false },
        classList: {
          set: new Set(),
          add(...c) { c.forEach((x) => this.set.add(x)); },
          remove(...c) { c.forEach((x) => this.set.delete(x)); },
          toggle(c, f) { if (f === undefined) this.set.has(c) ? this.set.delete(c) : this.set.add(c); else f ? this.set.add(c) : this.set.delete(c); },
          contains(c) { return this.set.has(c); },
        },
        append() {}, appendChild() {}, addEventListener() {}, focus() {}, setAttribute() {}, removeAttribute() {},
        contains: () => false, querySelector: () => null, querySelectorAll: () => [],
        showModal() { this.open = true; }, close() { this.open = false; },
      });
    }
    return elements.get(id);
  };

  const makeSnap = (docs) => ({
    docs: docs.map((d) => ({ id: d.id, data: () => ({ ...d.data }) })),
    forEach(cb) { this.docs.forEach(cb); },
  });

  const db = {
    collection: (name) => {
      const q = {
        where: () => q, orderBy: () => q, limit: () => q,
        get: async () => makeSnap([]),
        doc: () => ({
          get: async () => ({ exists: true, data: () => ({ totalPass: false, subscriptionType: 'monthly', subscriptionStatus: 'paid' }) }),
          onSnapshot: (cb) => { callbacks.users = cb; return () => {}; },
        }),
        onSnapshot: (cb) => { callbacks[name] = cb; return () => {}; },
      };
      return q;
    },
  };

  const authApi = { onAuthStateChanged: (cb) => { authCb = cb; } };
  const functionsApi = { httpsCallable: () => async () => ({ data: {} }) };
  const firebaseMock = {
    initializeApp() {},
    firestore: Object.assign(() => db, { FieldValue: { serverTimestamp: () => 'now' } }),
    auth: () => authApi,
    app: () => ({ functions: () => functionsApi }),
  };

  const ctx = {
    Date, Intl, URLSearchParams, Set, Map, WeakMap, Promise, console: { log() {}, warn() {}, error() {} },
    location: { search: '', pathname: '/', origin: ORIGIN },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    matchMedia: () => ({ matches: false }),
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    navigator: { onLine: true },
    MutationObserver: class { observe() {} },
    document: {
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({
        src: '', async: false, defer: false, className: '', textContent: '', dataset: {},
        onload: null, onerror: null, addEventListener() {}, setAttribute() {}, remove() {},
      }),
      addEventListener() {},
      head: { appendChild() {} },
      documentElement: { appendChild() {} },
      body: { append() {}, prepend() {}, dataset: { app: 'member' } },
      scrollingElement: { scrollTop: 0 },
      visibilityState: 'visible',
    },
    window: { addEventListener() {}, scrollTo() {}, location: { search: '' } },
    DOMPurify: { sanitize: (s) => String(s ?? '') },
    lucide: { createIcons() {} },
    firebase: firebaseMock,
  };

  vm.runInNewContext(scriptBodies.join('\n;\n') + '\nstartAuthGate();', ctx);
  authCb({ uid: 'u1', email: 'ana@example.com', displayName: 'Ana' });

  const futureStart = new Date(Date.now() + 2 * 3600 * 1000);
  callbacks.classes(makeSnap([
    { id: 'cls-1', data: { name: 'CrossFit', instructor: 'Coach Leo', startAt: { toDate: () => futureStart }, durationMin: 60, enrolledCount: 4, capacity: 12 } },
  ]));
  callbacks.bookings(makeSnap([
    { id: 'b-1', data: { classId: 'cls-1', className: 'CrossFit', startAt: { toDate: () => futureStart } } },
  ]));
  callbacks.waitlists(makeSnap([]));
  callbacks.attendance(makeSnap([]));
  callbacks.users({ exists: true, data: () => ({ totalPass: false, subscriptionType: 'monthly', subscriptionStatus: 'paid', lateCancellations: 0, blacklisted: false }) });
  callbacks.dailyMessages(makeSnap([]));

  while (rafQueue.length) rafQueue.splice(0).forEach((cb) => cb());
  return getEl('main-content').innerHTML;
}

test('index.html local assets match service-worker.js 12-URL PRECACHE_URLS verbatim', () => {
  const html = read('index.html');
  const swSource = read('service-worker.js');
  const precacheMatch = swSource.match(/const PRECACHE_URLS = \[([\s\S]*?)\];/);
  assert.ok(precacheMatch, 'PRECACHE_URLS must exist in service-worker.js');
  const precachedList = [...precacheMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const precached = new Set(precachedList);

  assert.equal(precachedList.length, 12, 'PRECACHE_URLS must contain 5 core shell URLs + 7 optimized member images');
  assert.equal(precached.has('/'), false, 'PRECACHE_URLS must not duplicate / alongside /index.html');

  const htmlAssets = extractLocalShellUrls(html);
  assert.equal(htmlAssets.length, 2, 'index.html must reference 1 local CSS bundle and 1 local JS bundle');
  for (const url of htmlAssets) {
    assert.ok(precached.has(url), `Missing from service-worker.js PRECACHE_URLS: ${url}`);
  }
});

test('PWA cached on main updates via fresh script URLs, loads reservations, prunes old cache, and works offline', async () => {
  const swSource = read('service-worker.js');
  const cacheNameMatch = swSource.match(/const SHELL_CACHE = "([^"]+)";/);
  assert.ok(cacheNameMatch, 'SHELL_CACHE must exist in service-worker.js');
  const currentCache = cacheNameMatch[1];
  const mainSwSource = swSource.replace(currentCache, 'madness-shell-v1');
  const makeResp = (body) => ({ ok: true, type: 'basic', body, clone() { return this; } });

  // Seed madness-shell-v1 with main's stale pre-PR script URLs (where scheduleRenderFor did not exist).
  const staleScript = 'function scheduleAgendaDataRender(){ throw new Error("stale main script executed"); }';
  const cacheStore = new Map([[
    'madness-shell-v1',
    new Map([
      ['/', makeResp('<html>stale main index</html>')],
      ['/index.html', makeResp('<html>stale main index</html>')],
      ['/scripts/member/state.js?v=20261119-hp', makeResp(staleScript)],
      ['/scripts/member/listeners.js?v=20261119-hp', makeResp(staleScript)],
      ['/scripts/member/auth.js', makeResp(staleScript)],
      ['/scripts/member/render.js?v=20261215-booking', makeResp(staleScript)],
      ['/scripts/member/screens/history.js?v=20261119-unslop', makeResp(staleScript)],
      ['/scripts/member/modal.js', makeResp(staleScript)],
    ]),
  ]]);

  const readFromDisk = async (req) => {
    const pathname = new URL(req.url).pathname;
    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    return makeResp(read(rel));
  };

  // 1. Online update while main's SW (madness-shell-v1) is still controlling the page.
  const oldSw = loadServiceWorker(mainSwSource, cacheStore, readFromDisk);
  const navRes = await oldSw.dispatchFetch('/', 'navigate');
  const memberUrls = extractLocalShellUrls(navRes.body).filter((u) => u.startsWith('/scripts/dist/'));
  assert.equal(memberUrls.length, 1, 'index.html must load 1 local core JS bundle');

  const fetchedBodies = [];
  for (const u of memberUrls) {
    const res = await oldSw.dispatchFetch(u);
    assert.equal(res.ok, true, `Failed to load ${u} through main SW`);
    assert.equal(res.body.includes('stale main script executed'), false, `Stale cached script served for ${u}`);
    fetchedBodies.push(res.body);
  }
  const agendaHtml = bootMemberAndLoadReservations(fetchedBodies);
  assert.match(agendaHtml, /CrossFit/);
  assert.match(agendaHtml, /Reservada/);

  // 2. New PR service worker installs currentCache (12 URLs) and prunes madness-shell-v1.
  const newSw = loadServiceWorker(swSource, cacheStore, readFromDisk);
  await newSw.runLifecycle('install');
  await newSw.runLifecycle('activate');
  assert.equal(cacheStore.has('madness-shell-v1'), false, 'activate must prune madness-shell-v1');
  assert.equal(cacheStore.has(currentCache), true, `install must populate ${currentCache}`);
  assert.equal(cacheStore.get(currentCache).size, 12, `${currentCache} must precache 5 core shell URLs + 7 member images`);

  // 3. Offline boot from currentCache still loads reservations cleanly via / -> /index.html fallback.
  const offlineSw = loadServiceWorker(swSource, cacheStore, async () => { throw new Error('offline'); });
  const offlineNav = await offlineSw.dispatchFetch('/', 'navigate');
  const offlineUrls = extractLocalShellUrls(offlineNav.body).filter((u) => u.startsWith('/scripts/dist/'));
  assert.equal(offlineUrls.length, 1);
  const offlineBodies = [];
  for (const u of offlineUrls) {
    const res = await offlineSw.dispatchFetch(u);
    assert.equal(res.ok, true, `Offline cache miss for ${u}`);
    offlineBodies.push(res.body);
  }
  const offlineAgendaHtml = bootMemberAndLoadReservations(offlineBodies);
  assert.match(offlineAgendaHtml, /CrossFit/);
  assert.match(offlineAgendaHtml, /Reservada/);
});
