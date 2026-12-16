// scripts/async-hot-paths.test.cjs
// Checks concurrency, ordering, and failure handling in Firebase hot paths using local fakes.
// Prevents async optimizations from changing notification targeting or scheduling behavior.
// RELEVANT FILES: functions/lib/mapConcurrent.js, functions/lib/sendMulticast.js, functions/src/generateDailyClasses.js, scripts/member/auth.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mapConcurrent } = require('../functions/lib/mapConcurrent');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
function load(file, mocks) {
  const filename = path.resolve(__dirname, '..', file);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, console: { log() {}, warn() {}, error() {} },
    require: name => {
      if (!(name in mocks)) throw new Error(`Unexpected dependency: ${name}`);
      return mocks[name];
    },
  }, { filename });
  return module.exports;
}

test('bounded map overlaps work, preserves order, and handles empty input', async () => {
  const gates = Array.from({ length: 7 }, deferred);
  const started = [];
  const result = mapConcurrent(gates, async (gate, index) => {
    started.push(index);
    await gate.promise;
    return index;
  });
  assert.deepEqual(started, [0, 1, 2]);
  gates[2].resolve(); await tick();
  assert.deepEqual(started, [0, 1, 2, 3]);
  gates.forEach(gate => gate.resolve());
  assert.deepEqual(await result, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(await mapConcurrent([], () => assert.fail()), []);
});

test('bounded map drains in-flight work and stops scheduling after failure', async () => {
  const gates = Array.from({ length: 5 }, deferred);
  const started = [];
  let settled = false;
  const result = mapConcurrent(gates, (gate, index) => {
    started.push(index);
    return gate.promise;
  });
  const rejection = assert.rejects(result, /delivery failed/).then(() => { settled = true; });
  gates[0].reject(new Error('delivery failed')); await tick();
  assert.equal(settled, false);
  assert.deepEqual(started, [0, 1, 2]);
  gates[1].resolve(); gates[2].resolve();
  await rejection;
});

test('multicast respects 500-token chunks and matches responses after out-of-order completion', async () => {
  const calls = [], gates = Array.from({ length: 4 }, deferred);
  const { sendMulticast } = load('functions/lib/sendMulticast.js', {
    './mapConcurrent': { mapConcurrent },
    'firebase-admin': { messaging: () => ({ sendEachForMulticast: message => {
      const index = calls.length;
      calls.push(message);
      return gates[index].promise.then(() => ({
        responses: message.tokens.map(token => ({ token, success: token !== 't501' })),
        successCount: message.tokens.filter(token => token !== 't501').length,
        failureCount: message.tokens.includes('t501') ? 1 : 0,
      }));
    } }) },
  });
  const tokens = Array.from({ length: 1601 }, (_, i) => `t${i}`);
  const pending = sendMulticast({ tokens, notification: { title: 'Test' }, data: { classId: 'class' } });
  assert.equal(calls.length, 3);
  gates[1].resolve(); await tick();
  assert.equal(calls.length, 4);
  gates.forEach(gate => gate.resolve());
  const result = await pending;
  assert.deepEqual(calls.map(call => call.tokens.length), [500, 500, 500, 101]);
  assert.deepEqual(Array.from(result.responses, response => response.token), tokens);
  assert.equal(result.responses[501].success, false);
  assert.equal(result.successCount, 1600);
  assert.equal(result.failureCount, 1);
  assert.ok(calls.every(call => call.data.classId === 'class'));
  assert.equal((await sendMulticast({ tokens: [] })).responses.length, 0);
});

test('weekly generation overlaps unique UTC date reads and keeps duplicate/idempotency rules', async () => {
  const reads = [], writes = [], gates = [], order = [];
  const templates = Array.from({ length: 7 }, (_, day) => ({
    id: String(day), data: () => ({ classes: [
      { name: 'TRX', time: '10:00' }, { name: 'duplicate', time: '10:00' },
      { name: 'Yoga', time: '23:00' },
    ] }),
  }));
  const db = {
    batch: () => ({ set: (ref, data) => writes.push({ ref, data }), commit: async () => order.push('commit') }),
    collection: name => {
      if (name === 'schedule_template') return { get: async () => ({ empty: false, forEach: cb => templates.forEach(cb) }) };
      if (name === 'notifications') return { add: async () => order.push('summary') };
      assert.equal(name, 'classes');
      return {
        doc: id => ({ id }),
        where: (_field, _op, date) => ({ get: () => {
          reads.push(date);
          const gate = deferred(); gates.push(gate);
          return gate.promise.then(() => ({ docs: [{ get: () => '16:00' }] }));
        } }),
      };
    },
  };
  const { generateDailyClasses } = load('functions/src/generateDailyClasses.js', {
    'firebase-functions/v2/scheduler': { onSchedule: (_opts, handler) => handler },
    'firebase-admin': { firestore: Object.assign(() => db, {
      Timestamp: { fromDate: date => ({ toDate: () => date }) },
      FieldValue: { increment: value => ({ increment: value }), serverTimestamp: () => 'now' },
    }) },
    '../lib/mapConcurrent': { mapConcurrent },
  });
  const pending = generateDailyClasses(); await tick();
  assert.equal(reads.length, 3);
  assert.equal(writes.length, 0);
  for (let i = 0; i < 7; i++) { gates.forEach(gate => gate.resolve()); await tick(); }
  const result = await pending;
  assert.equal(reads.length, 7); // Six days plus Saturday's late class on UTC Sunday.
  assert.equal(new Set(reads).size, reads.length);
  assert.equal(result.created, 6); // Morning slots exist; duplicate templates must also be skipped.
  assert.equal(new Set(writes.map(write => write.ref.id)).size, 6);
  assert.ok(writes.every(write => write.ref.id.startsWith('generated_') && write.data.time === '05:00'));
  assert.deepEqual(order, ['commit', 'summary']);
});

test('booking deletion cleans stored reminders alongside the waitlist lookup', async () => {
  const deleted = [], cleanup = deferred(), waitlist = deferred();
  let lookedUpWaitlist = false;
  let finished = false;
  const query = {
    where: () => query, orderBy: () => query, limit: () => query,
    get: () => { lookedUpWaitlist = true; return waitlist.promise; },
  };
  const db = {
    collection: name => { assert.equal(name, 'waitlists'); return query; },
  };
  const { onBookingDelete } = load('functions/src/waitlistNotifications.js', {
    'firebase-functions/v2/firestore': { onDocumentDeleted: (_opts, handler) => handler },
    'firebase-functions/v2/tasks': { onTaskDispatched: () => {} },
    'firebase-admin': { firestore: () => db },
    'firebase-admin/functions': { getFunctions: () => ({ taskQueue: target => ({
      delete: id => { deleted.push([target.split('/').pop(), id]); return cleanup.promise; },
    }) }) },
    '../lib/pruneTokenInUsers': {}, '../lib/sendMulticast': {},
  });
  const booking = {
    classId: 'class',
    reminderTaskNames: ['projects/demo/locations/us-central1/queues/sendBookingReminder/tasks/regular', '', null],
    totalPassTaskNames: ['totalpass'],
  };
  const pending = onBookingDelete({ data: { data: () => booking } }).then(() => { finished = true; });
  await tick();
  assert.deepEqual(deleted, [['sendBookingReminder', 'regular'], ['sendTotalPassReminder', 'totalpass']]);
  assert.equal(lookedUpWaitlist, true);
  waitlist.resolve({ docs: [] });
  await tick();
  assert.equal(finished, false);
  cleanup.reject(new Error('cleanup failure'));
  await pending;
});

test('member auth starts agenda listeners while push setup is still pending', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../scripts/member/auth.js'), 'utf8');
  const callback = '(' + source.match(/auth\.onAuthStateChanged\((async user => \{[\s\S]*?)\n  \}\);/)[1] + '\n})';
  const push = deferred();
  let listened = false, rendered = false, hidden = false;
  const context = {
    console, state: { currentScreen: 'agenda' },
    loadingSpinner: { classList: { remove() {}, add() { hidden = true; } } },
    db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => ({}) }) }) }) },
    authContainer: { style: {} }, appContainer: { style: {} },
    ensureFreshFcmToken: () => push.promise,
    document: { addEventListener() {} }, window: { addEventListener() {} },
    resumeRefreshHandlersAttached: false, AGENDA_SCREENS: ['agenda'],
    refreshAgendaListenersOnResume() {}, attachAgendaListeners() { listened = true; }, applyUserData() {},
    scheduleRender() { rendered = true; },
  };
  const handler = vm.runInNewContext(callback, context);
  await handler({ uid: 'member' });
  assert.ok(listened && rendered && hidden);
  push.reject(new Error('push unavailable')); await tick();
});

test('unlock notification overlaps token cleanup and logging with correct failed-token targeting', async () => {
  const gate = deferred(), cleaned = [], records = [];
  const { onUserUnlockNotification } = load('functions/src/userUnlockNotifications.js', {
    'firebase-functions/v2/firestore': { onDocumentUpdated: (_opts, handler) => handler },
    'firebase-admin': { firestore: Object.assign(() => ({ collection: () => ({
      add: record => { records.push(record); return gate.promise; },
    }) }), { FieldValue: { serverTimestamp: () => 'now' } }) },
    '../lib/pruneTokenInUsers': { pruneMultipleTokensInUsers: tokens => {
      cleaned.push(...tokens); return gate.promise;
    } },
    '../lib/sendMulticast': { sendMulticast: async () => ({
      responses: [{ success: true }, { success: false, error: { code: 'messaging/registration-token-not-registered' } }],
      successCount: 1, failureCount: 1,
    }) },
  });
  const pending = onUserUnlockNotification({ params: { userId: 'member' }, data: {
    before: { data: () => ({ blacklisted: true }) },
    after: { data: () => ({ blacklisted: false, displayName: 'Vale', fcmTokens: { good: true, bad: true } }) },
  } });
  await tick();
  assert.deepEqual(cleaned, ['bad']);
  assert.equal(records.length, 1);
  assert.equal(records[0].successCount, 1);
  assert.equal(records[0].failureCount, 1);
  assert.equal(records[0].userName, 'Vale'); // stored so the admin list skips the user read
  gate.resolve(); await pending;
});

test('waitlist expiration is queued only after both hold writes complete', async () => {
  const holds = [deferred(), deferred()], written = [], queued = [];
  const user = { fcmTokens: { good: true } };
  const db = { collection: name => ({
    doc: id => ({
      get: async () => ({ exists: true, get: key => (name === 'users' ? user : { name: 'Yoga' })[key] }),
      set: data => { written.push({ name, id, data }); return holds[written.length - 1].promise; },
    }),
    add: async () => {},
  }) };
  const { processWaitlistNotification } = load('functions/src/waitlistNotifications.js', {
    'firebase-functions/v2/firestore': { onDocumentDeleted: () => {} },
    'firebase-functions/v2/tasks': { onTaskDispatched: () => {} },
    'firebase-admin': { firestore: Object.assign(() => db, {
      Timestamp: { fromMillis: n => n }, FieldValue: { serverTimestamp: () => 'now' },
    }) },
    'firebase-admin/functions': { getFunctions: () => ({ taskQueue: () => ({
      enqueue: async data => queued.push(data),
    }) }) },
    '../lib/pruneTokenInUsers': { pruneMultipleTokensInUsers: async () => {} },
    '../lib/sendMulticast': { sendMulticast: async () => ({
      responses: [{ success: true }], successCount: 1, failureCount: 0,
    }) },
  });
  const pending = processWaitlistNotification({ id: 'wait', classId: 'class', userId: 'member' });
  await tick();
  assert.deepEqual(written.map(write => write.name), ['waitlists', 'classes']);
  assert.equal(queued.length, 0);
  holds[1].resolve(); await tick();
  assert.equal(queued.length, 0);
  holds[0].resolve(); await pending;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].waitlistId, 'wait');
});

function loadAuthHandler(overrides = {}) {
  const source = fs.readFileSync(path.resolve(__dirname, '../scripts/member/auth.js'), 'utf8');
  const callback = '(' + source.match(/auth\.onAuthStateChanged\((async user => \{[\s\S]*?)\n  \}\);/)[1] + '\n})';
  const context = {
    console, state: { currentScreen: 'agenda' }, auth: { currentUser: null, signOut() {} },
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
  assert.ok(listened && hidden && renders === 1 && applied === 0 && !pushArgs);

  readGate.resolve({ exists: false, data: () => ({}) }); await tick();
  assert.equal(applied, 1);
  assert.equal(pushArgs, null); // push waits for user doc creation
  createGate.resolve(); await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(order)), [
    ['create', ['createdAt', 'displayName', 'email', 'photoURL', 'subscriptionType']],
    ['push', 'new-user'],
  ]);

  // Stale userRef.get() after logout must be ignored, and ?screen=profile re-renders on profile load.
  const staleGate = deferred();
  let staleApplied = 0, stalePush = 0;
  const stale = loadAuthHandler({
    db: { collection: () => ({ doc: () => ({ get: () => staleGate.promise }) }) },
    applyUserData() { staleApplied += 1; return true; },
    ensureFreshFcmToken: async () => { stalePush += 1; },
  });
  await stale.handler({ uid: 'u1' });
  await stale.handler(null);
  staleGate.resolve({ exists: true, data: () => ({ totalPass: true }) }); await tick();
  assert.equal(staleApplied, 0);
  assert.equal(stalePush, 0);

  let profileRenders = 0;
  const profPush = deferred();
  const prof = loadAuthHandler({
    state: { currentScreen: 'profile' },
    db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => ({ subscriptionStatus: 'paid' }) }) }) }) },
    ensureFreshFcmToken: () => profPush.promise,
    applyUserData: () => true,
    scheduleRender() { profileRenders += 1; },
  });
  await prof.handler({ uid: 'u2' }); await tick();
  assert.equal(profileRenders, 2); // immediate render + background profile update (while push is still pending)
  profPush.resolve(); await tick();
  assert.equal(profileRenders, 3); // post-push profile refresh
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

  // Launch + one tab return with unchanged token in server doc -> 0 writes, foreground listener attached.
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

  // Pruned server token -> restores with 1 write.
  await pushCtx.ensureFreshFcmToken('u1', {});
  assert.equal(writes.length, 1);

  // Shared device account switch -> writes for new uid and updates fcm:lastTokenUid.
  await pushCtx.ensureFreshFcmToken('u2', { 'tok-1': { ok: true } });
  assert.equal(writes.length, 2);
  assert.equal(writes[1].uid, 'u2');
  assert.equal(store.get('fcm:lastTokenUid'), 'u2');

  // Token rotation -> writes new token and deletes previous token.
  currentToken = 'tok-2';
  await pushCtx.ensureFreshFcmToken('u2', { 'tok-1': { ok: true } });
  assert.equal(writes.length, 3);
  assert.equal(writes[2].data.fcmTokens['tok-1'], '__DELETE__');
  assert.ok(writes[2].data.fcmTokens['tok-2']);
  assert.equal(store.get('fcm:lastToken'), 'tok-2');

  // Manual profile button -> writes unconditionally even when unchanged.
  await pushCtx.ensurePushPermissionAndToken({ uid: 'u2' });
  assert.equal(writes.length, 4);

  // removeToken clears both fcm:lastToken and fcm:lastTokenUid.
  await pushCtx.removeToken('u2', 'tok-2');
  assert.equal(store.has('fcm:lastToken'), false);
  assert.equal(store.has('fcm:lastTokenUid'), false);
});

test('user snapshot listener skips scheduleRender on metadata-only updates and renders on UI field changes', () => {
  let userSnapshotCb = null, renders = 0;
  const noopQuery = { where: () => noopQuery, orderBy: () => noopQuery, limit: () => noopQuery, onSnapshot: () => () => {} };
  const ctx = {
    console, Date,
    state: {
      currentUser: { uid: 'u1' }, currentScreen: 'agenda',
      isTotalPass: false, subscriptionType: 'monthly', subscriptionStatus: 'paid',
      subscriptionGraceUntil: new Date('2026-12-20T00:00:00Z'), cancellationStrikes: 1, isBlacklisted: false,
      errors: {}, loading: { classes: true, bookings: true },
    },
    db: { collection: name => (name === 'users'
      ? { doc: () => ({ onSnapshot: cb => { userSnapshotCb = cb; return () => {}; } }) }
      : noopQuery) },
    scheduleRender() { renders += 1; },
    scheduleAgendaDataRender() {}, stopDailyMessageRotation() {},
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
