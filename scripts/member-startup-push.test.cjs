// scripts/member-startup-push.test.cjs
// Tests non-blocking member startup, profile write gating, FCM write skipping, and user snapshot guards.
// Ensures fast startup without racing first-time profile creation or triggering redundant writes/renders.
// RELEVANT FILES: scripts/member/auth.js, scripts/member/push.js, scripts/member/render.js, scripts/member/listeners.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function loadAuthHandler(overrides = {}) {
  const source = fs.readFileSync(path.resolve(__dirname, '../scripts/member/auth.js'), 'utf8');
  const callback = '(' + source.match(/auth\.onAuthStateChanged\((async user => \{[\s\S]*?)\n  \}\);/)[1] + '\n})';
  const context = {
    console, state: { currentScreen: 'agenda', profileReady: null }, auth: { currentUser: null, signOut() {} },
    alert() {}, firebase: { firestore: { FieldValue: { serverTimestamp: () => 'now' } } },
    loadingSpinner: { classList: { remove() {}, add() {} } },
    db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => ({}) }), set: async () => {} }) }) },
    authContainer: { style: {} }, appContainer: { style: {} },
    ensureFreshFcmToken: async () => {}, detachListeners() {}, renderAuthScreen() {},
    document: { addEventListener() {}, visibilityState: 'visible' }, window: { addEventListener() {} },
    resumeRefreshHandlersAttached: false, AGENDA_SCREENS: ['agenda'],
    refreshAgendaListenersOnResume() {}, attachAgendaListeners() {}, applyUserData: () => false, scheduleRender() {},
    ...overrides,
  };
  return { handler: vm.runInNewContext(callback, context), context };
}

test('member auth reveals UI before userRef.get resolves, creates missing docs before push, and ignores stale logout', async () => {
  const readGate = deferred(), createGate = deferred(), order = [];
  let listened = false, renders = 0, hidden = false, applied = 0, pushArgs = null;
  const { handler, context } = loadAuthHandler({
    loadingSpinner: { classList: { remove() {}, add() { hidden = true; } } },
    db: { collection: () => ({ doc: () => ({
      get: () => readGate.promise,
      set: async data => { order.push(['create', Object.keys(data).sort()]); await createGate.promise; },
    }) }) },
    ensureFreshFcmToken: async (...args) => { pushArgs = args; order.push(['push', args[0]]); },
    attachAgendaListeners() { listened = true; },
    applyUserData() { applied += 1; return false; },
    scheduleRender() { renders += 1; },
  });
  await handler({ uid: 'new-user', email: 'a@b.com', displayName: 'Ana', photoURL: '' });
  assert.equal(context.appContainer.style.display, 'flex');
  assert.equal(context.authContainer.style.display, 'none');
  assert.ok(context.state.profileReady && listened && hidden && renders === 1 && applied === 0 && !pushArgs);

  readGate.resolve({ exists: false, data: () => ({}) }); await tick();
  assert.equal(applied, 1);
  assert.equal(pushArgs, null); // push waits for user doc creation
  createGate.resolve(); await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(order)), [
    ['create', ['createdAt', 'displayName', 'email', 'photoURL', 'subscriptionType']],
    ['push', 'new-user'],
  ]);

  // Stale userRef.get() after logout must be ignored and profileReady cleared.
  const staleGate = deferred();
  let staleApplied = 0, stalePush = 0;
  const stale = loadAuthHandler({
    db: { collection: () => ({ doc: () => ({ get: () => staleGate.promise }) }) },
    applyUserData() { staleApplied += 1; return true; },
    ensureFreshFcmToken: async () => { stalePush += 1; },
  });
  await stale.handler({ uid: 'u1' });
  await stale.handler(null);
  assert.equal(stale.context.state.profileReady, null);
  staleGate.resolve({ exists: true, data: () => ({ totalPass: true }) }); await tick();
  assert.equal(staleApplied, 0);
  assert.equal(stalePush, 0);

  // Direct ?screen=profile load re-renders when profile data arrives and after push settles.
  let profileRenders = 0;
  const profPush = deferred();
  const prof = loadAuthHandler({
    state: { currentScreen: 'profile', profileReady: null },
    db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => ({ subscriptionStatus: 'paid' }) }) }) }) },
    ensureFreshFcmToken: () => profPush.promise,
    applyUserData: () => true,
    scheduleRender() { profileRenders += 1; },
  });
  await prof.handler({ uid: 'u2' }); await tick();
  assert.equal(profileRenders, 2);
  profPush.resolve(); await tick();
  assert.equal(profileRenders, 3);
});

test('FCM refresh skips unchanged writes across launch and tab return, but writes on rotation, account switch, prune, or manual trigger', async () => {
  const store = new Map([['fcm:lastToken', 'tok-1'], ['fcm:lastTokenUid', 'u1']]);
  const writes = [];
  let currentToken = 'tok-1', onMessageCount = 0;
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  const pushCtx = {
    console, localStorage, Notification: { permission: 'granted', requestPermission: async () => 'granted' },
    window: { _msgSW: {}, screen: { width: 390, height: 844 } },
    navigator: { userAgent: 'test', platform: 'test', language: 'es-MX' },
    firebase: { messaging: { isSupported: () => true }, firestore: { FieldValue: { delete: () => '__DELETE__' } } },
    messaging: { getToken: async () => currentToken, onMessage: () => { onMessageCount += 1; } },
    db: { collection: () => ({ doc: uid => ({ set: async (data, opts) => writes.push({ uid, data: JSON.parse(JSON.stringify(data)), opts }) }) }) },
    showToast() {}, auth: { currentUser: { uid: 'u1' } },
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../scripts/member/push.js'), 'utf8'), pushCtx);

  let visibilityCb = null;
  const authRun = loadAuthHandler({
    auth: { currentUser: { uid: 'u1' }, signOut() {} },
    db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => ({ fcmTokens: { 'tok-1': { ok: true } } }) }) }) }) },
    document: { visibilityState: 'visible', addEventListener: (ev, cb, opts) => { if (ev === 'visibilitychange' && opts?.once) visibilityCb = cb; } },
    ensureFreshFcmToken: (...args) => pushCtx.ensureFreshFcmToken(...args),
  });
  await authRun.handler({ uid: 'u1' }); await tick();
  await visibilityCb(); await tick();
  assert.equal(writes.length, 0);
  assert.equal(onMessageCount, 1);

  await pushCtx.ensureFreshFcmToken('u1', {});
  assert.equal(writes.length, 1);

  await pushCtx.ensureFreshFcmToken('u2', { 'tok-1': { ok: true } });
  assert.equal(writes.length, 2);
  assert.equal(writes[1].uid, 'u2');
  assert.equal(store.get('fcm:lastTokenUid'), 'u2');

  currentToken = 'tok-2';
  await pushCtx.ensureFreshFcmToken('u2', { 'tok-1': { ok: true } });
  assert.equal(writes.length, 3);
  assert.equal(writes[2].data.fcmTokens['tok-1'], '__DELETE__');
  assert.ok(writes[2].data.fcmTokens['tok-2']);
  assert.equal(store.get('fcm:lastToken'), 'tok-2');

  await pushCtx.ensurePushPermissionAndToken({ uid: 'u2' });
  assert.equal(writes.length, 4);

  await pushCtx.removeToken('u2', 'tok-2');
  assert.equal(store.has('fcm:lastToken'), false);
  assert.equal(store.has('fcm:lastTokenUid'), false);
});

test('TotalPass toggle, manual push activation, and name edit wait for profileReady before writing users/{uid}', async () => {
  const profileGate = deferred(), writes = [], toasts = [];
  const state = { currentScreen: 'profile', currentUser: { uid: 'new-u', displayName: 'Ana', updateProfile: async () => {} }, profileReady: profileGate.promise, isTotalPass: false };
  const tpToggle = { checked: false, onchange: null };
  const renderCtx = {
    console, state,
    document: {
      body: { append() {} },
      getElementById: id => (id === 'agenda-background' ? { hidden: false } : id === 'totalpass-toggle' ? tpToggle : null),
    },
    mainContent: { innerHTML: '', contains: () => false, classList: { toggle() {} }, querySelector: () => null },
    toastEl: {}, lucide: { createIcons() {} },
    getProfileScreenHTML: () => '', syncBookingActionButtons() {}, updateNavButtons() {},
    db: { collection: () => ({ doc: uid => ({ set: async (data, opts) => writes.push(['tp', uid, JSON.parse(JSON.stringify(data)), opts]) }) }) },
    showToast: (msg, type) => toasts.push([msg, type]),
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../scripts/member/render.js'), 'utf8'), renderCtx);
  renderCtx.render();

  const store = new Map();
  let permRequested = false;
  const pushCtx = {
    console, state,
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    Notification: { permission: 'default', requestPermission: async () => { permRequested = true; return 'granted'; } },
    window: { _msgSW: {}, screen: { width: 390, height: 844 } },
    navigator: { userAgent: 'test', platform: 'test', language: 'es-MX' },
    firebase: { messaging: { isSupported: () => true }, firestore: { FieldValue: { delete: () => '__DELETE__' } } },
    messaging: { getToken: async () => 'tok-new', onMessage() {} },
    db: { collection: () => ({ doc: uid => ({ set: async (data, opts) => writes.push(['push', uid, JSON.parse(JSON.stringify(data)), opts]) }) }) },
    showToast() {}, auth: { currentUser: state.currentUser },
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../scripts/member/push.js'), 'utf8'), pushCtx);

  const actionsCtx = {
    console, state, alert() {}, scheduleRender() {},
    window: { madnessNameDialog: async () => 'Ana Maria' },
    loadingSpinner: { classList: { remove() {}, add() {} } },
    db: { collection: () => ({ doc: uid => ({ set: async (data, opts) => writes.push(['name', uid, JSON.parse(JSON.stringify(data)), opts]) }) }) },
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../scripts/member/actions.js'), 'utf8') + '\nthis.app = app;', actionsCtx);

  tpToggle.checked = true;
  const tpPromise = tpToggle.onchange({ target: tpToggle });
  const pushPromise = pushCtx.ensurePushPermissionAndToken(state.currentUser);
  const namePromise = actionsCtx.app.editUserName({ preventDefault() {} });
  await tick();
  assert.equal(permRequested, true); // permission prompt is not delayed behind profileReady
  assert.equal(writes.length, 0); // none of the three writes fire before profileReady resolves

  profileGate.resolve({});
  await Promise.all([tpPromise, pushPromise, namePromise]);
  assert.deepEqual(writes.map(w => w[0]).sort(), ['name', 'push', 'tp']);
  assert.equal(state.isTotalPass, true);

  // If profile creation fails (profileReady resolves to null), writes are aborted and toggle reverts.
  state.profileReady = Promise.resolve(null);
  tpToggle.checked = false;
  await tpToggle.onchange({ target: tpToggle });
  assert.equal(tpToggle.checked, true);
  assert.equal(writes.length, 3);
  await assert.rejects(pushCtx.ensurePushPermissionAndToken(state.currentUser), /perfil/i);
  assert.equal(writes.length, 3);
});

test('user snapshot listener skips scheduleRender on metadata-only updates and renders on UI field changes', () => {
  let userSnapshotCb = null, renders = 0;
  const noopQuery = { where: () => noopQuery, orderBy: () => noopQuery, limit: () => noopQuery, onSnapshot: () => () => {} };
  const ctx = {
    console, Date, dateHelper: { today: '2026-12-20' },
    state: {
      currentUser: { uid: 'u1' }, currentScreen: 'profile',
      isTotalPass: false, subscriptionType: 'monthly', subscriptionStatus: 'paid',
      subscriptionGraceUntil: new Date('2026-12-20T00:00:00Z'), cancellationStrikes: 1, isBlacklisted: false,
      errors: {}, loading: { classes: true, bookings: true },
    },
    db: { collection: name => (name === 'users'
      ? { doc: () => ({ onSnapshot: cb => { userSnapshotCb = cb; return () => {}; } }) }
      : noopQuery) },
    scheduleRender() { renders += 1; },
    scheduleRenderFor(slice) {
      if (slice.startsWith('user')) renders += 1;
    },
    stopDailyMessageRotation() {},
    readDismissedMessages: () => [], dismissKey: () => '', startDailyMessageRotation() {},
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../scripts/member/listeners.js'), 'utf8'), ctx);
  ctx.attachAgendaListeners();

  const baseDoc = {
    totalPass: false, subscriptionType: 'monthly', subscriptionStatus: 'paid',
    subscriptionGraceUntil: { toDate: () => new Date('2026-12-20T00:00:00Z') },
    lateCancellations: 1, blacklisted: false,
  };
  userSnapshotCb({ data: () => ({ ...baseDoc, fcmTokens: { t1: { a: 1 } }, fcmUpdatedAt: new Date() }) });
  userSnapshotCb({ data: () => ({ ...baseDoc, fcmTokens: { t1: { a: 2 } }, fcmUpdatedAt: new Date(Date.now() + 1000) }) });
  assert.equal(renders, 0);

  userSnapshotCb({ data: () => ({ ...baseDoc, totalPass: true }) });
  userSnapshotCb({ data: () => ({ ...baseDoc, totalPass: true, subscriptionStatus: 'unpaid' }) });
  userSnapshotCb({ data: () => ({ ...baseDoc, totalPass: true, subscriptionStatus: 'unpaid', lateCancellations: 2 }) });
  userSnapshotCb({ data: () => ({ ...baseDoc, totalPass: true, subscriptionStatus: 'unpaid', lateCancellations: 2, blacklisted: true }) });
  assert.equal(renders, 4);
});

test('FCM registration atomically keeps current device and most recent others at the 10-token cap and on over-cap rotation', async () => {
  const DELETE = '__DELETE__';
  const makeHarness = (initialTokens, initialStoreEntries = []) => {
    let serverTokens = { ...initialTokens };
    const txRuns = [];
    const store = new Map(initialStoreEntries);
    let currentToken = 'tok-new-device';
    const localStorage = {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    };
    const applyMerge = (patch) => {
      const next = { ...serverTokens };
      for (const [k, v] of Object.entries(patch.fcmTokens || {})) {
        if (v === DELETE) delete next[k];
        else next[k] = v;
      }
      serverTokens = next;
    };
    const db = {
      collection: () => ({ doc: uid => ({ id: uid }) }),
      runTransaction: async (fn) => {
        const txWrites = [];
        const tx = {
          get: async () => ({ exists: true, data: () => ({ fcmTokens: { ...serverTokens } }) }),
          set: (ref, data, opts) => {
            txWrites.push({ uid: ref.id, data: JSON.parse(JSON.stringify(data)), opts });
            applyMerge(data);
          },
        };
        await fn(tx);
        txRuns.push(txWrites);
      },
    };
    const pushCtx = {
      console, localStorage, Notification: { permission: 'granted', requestPermission: async () => 'granted' },
      window: { _msgSW: {}, screen: { width: 390, height: 844 } },
      navigator: { userAgent: 'test', platform: 'test', language: 'es-MX' },
      firebase: { messaging: { isSupported: () => true }, firestore: { FieldValue: { delete: () => DELETE } } },
      messaging: { getToken: async () => currentToken, onMessage() {} },
      db, showToast() {}, auth: { currentUser: { uid: 'u1' } },
    };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../scripts/member/push.js'), 'utf8'), pushCtx);
    return {
      pushCtx,
      store,
      txRuns,
      getServerTokens: () => serverTokens,
      setCurrentToken: t => { currentToken = t; },
    };
  };

  // 1. Registering a new device when account is already at the 10-token cap.
  const atCapTokens = {
    'tok-legacy-notime': true,
    'tok-ts-500': { registeredAt: new Date(500) },
    'tok-ts-200': { registeredAt: { toMillis: () => 200 } },
    'tok-ts-900': { registeredAt: new Date(900) },
    'tok-ts-400': { registeredAt: { seconds: 0, nanoseconds: 400_000_000 } },
    'tok-ts-800': { registeredAt: new Date(800) },
    'tok-ts-100': { registeredAt: new Date(100) },
    'tok-ts-700': { registeredAt: new Date(700) },
    'tok-ts-300': { registeredAt: new Date(300) },
    'tok-ts-600': { registeredAt: new Date(600) },
  };
  const hCap = makeHarness(atCapTokens);
  hCap.setCurrentToken('tok-new-device');
  await hCap.pushCtx.ensureFreshFcmToken('u1', atCapTokens);

  assert.equal(hCap.txRuns.length, 1, 'must use one atomic transaction');
  assert.equal(hCap.txRuns[0].length, 1, 'must commit a single atomic write');
  assert.equal(hCap.txRuns[0][0].opts?.merge, true);
  assert.equal(hCap.txRuns[0][0].data.fcmTokens['tok-legacy-notime'], DELETE);
  assert.equal(Object.keys(hCap.getServerTokens()).length, 10);
  assert.ok(hCap.getServerTokens()['tok-new-device']);
  assert.equal(hCap.getServerTokens()['tok-legacy-notime'], undefined);
  for (const kept of ['tok-ts-900', 'tok-ts-800', 'tok-ts-700', 'tok-ts-600', 'tok-ts-500', 'tok-ts-400', 'tok-ts-300', 'tok-ts-200', 'tok-ts-100']) {
    assert.ok(hCap.getServerTokens()[kept], `expected recent token ${kept} to be kept`);
  }
  assert.equal(hCap.store.get('fcm:lastToken'), 'tok-new-device');

  // 2. Rotating a token on a legacy over-cap account (12 tokens -> 10 tokens in one atomic update).
  const overCapTokens = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [`legacy-${i}`, { registeredAt: new Date((i + 1) * 1000) }])
  );
  const hOver = makeHarness(overCapTokens, [['fcm:lastToken', 'legacy-5'], ['fcm:lastTokenUid', 'u1']]);
  hOver.setCurrentToken('tok-rotated');
  await hOver.pushCtx.ensureFreshFcmToken('u1', overCapTokens);

  assert.equal(hOver.txRuns.length, 1, 'must use one atomic transaction');
  assert.equal(hOver.txRuns[0].length, 1, 'must commit a single atomic write');
  const writePatch = hOver.txRuns[0][0].data.fcmTokens;
  assert.equal(writePatch['legacy-5'], DELETE, 'previous device token must be deleted');
  assert.equal(writePatch['legacy-0'], DELETE, 'oldest legacy token must be evicted');
  assert.equal(writePatch['legacy-1'], DELETE, 'second oldest legacy token must be evicted');
  assert.ok(writePatch['tok-rotated'], 'rotated token must be saved');
  assert.equal(Object.keys(hOver.getServerTokens()).length, 10);
  assert.deepEqual(
    Object.keys(hOver.getServerTokens()).sort(),
    ['legacy-10', 'legacy-11', 'legacy-2', 'legacy-3', 'legacy-4', 'legacy-6', 'legacy-7', 'legacy-8', 'legacy-9', 'tok-rotated']
  );
  assert.equal(hOver.store.get('fcm:lastToken'), 'tok-rotated');
});
