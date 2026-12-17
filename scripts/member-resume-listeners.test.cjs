// scripts/member-resume-listeners.test.cjs
// Verifies member Firestore listeners stay attached across tab/window resumes and navigation.
// Prevents skeleton flashes, redundant document re-reads, and stale classes query windows.
// RELEVANT FILES: scripts/member/auth.js, scripts/member/listeners.js, scripts/member/actions.js, scripts/member/interactions.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readMember = rel => fs.readFileSync(path.join(__dirname, 'member', rel), 'utf8');

function createHarness(initialNowMs = Date.parse('2026-05-10T16:00:00Z'), { dailyMessageDocs = [] } = {}) {
  let nowMs = initialNowMs;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }

  const docListeners = new Map(), winListeners = new Map(), intervals = new Map();
  let nextIntervalId = 1, authCallback = null, rafQueue = [];
  const addListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  };
  const emit = (map, type, event = { type }) => {
    for (const fn of (map.get(type) || [])) fn(event);
  };

  const stats = {
    subscribes: [], teardowns: 0, teardownsByCol: {}, resubscribes: 0,
    resubscribesByCol: {}, deliveredDocs: 0, renders: 0, skeletonRenders: 0,
  };
  const resetStats = () => {
    stats.teardowns = 0; stats.teardownsByCol = {}; stats.resubscribes = 0;
    stats.resubscribesByCol = {}; stats.deliveredDocs = 0; stats.renders = 0;
    stats.skeletonRenders = 0;
  };

  const makeDocs = (count, prefix) => Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    data: () => prefix === 'cls'
      ? { name: 'TRX', instructor: 'Ana', startAt: new RealDate(nowMs + (i + 1) * 3600000), durationMin: 60 }
      : prefix === 'att'
        ? { classId: `cls-${i}`, status: 'attended' }
        : { classId: `cls-${i}`, className: 'TRX', startAt: new RealDate(nowMs + 3600000) },
  }));
  const colCounts = { classes: 100, bookings: 5, waitlists: 2, attendance: 50, dailyMessages: 0 };

  const db = {
    collection: name => {
      const filters = [];
      const attach = isDoc => (onNext, onError) => {
        const entry = { collection: name, filters: filters.slice(), active: true, onNext, onError };
        stats.subscribes.push(entry);
        stats.resubscribes += 1;
        stats.resubscribesByCol[name] = (stats.resubscribesByCol[name] || 0) + 1;
        if (isDoc) {
          stats.deliveredDocs += 1;
          onNext({ exists: true, data: () => ({ subscriptionStatus: 'paid', subscriptionType: 'monthly' }) });
        } else {
          const docs = name === 'dailyMessages' && dailyMessageDocs.length
            ? dailyMessageDocs
            : makeDocs(colCounts[name] ?? 0, name === 'classes' ? 'cls' : name === 'attendance' ? 'att' : 'doc');
          stats.deliveredDocs += docs.length;
          onNext({ docs, forEach: cb => docs.forEach(cb) });
        }
        return () => {
          if (!entry.active) return;
          entry.active = false;
          stats.teardowns += 1;
          stats.teardownsByCol[name] = (stats.teardownsByCol[name] || 0) + 1;
        };
      };
      const query = {
        where: (f, op, v) => { filters.push({ f, op, v }); return query; },
        orderBy: () => query, limit: () => query, onSnapshot: attach(false),
        doc: () => ({ get: async () => ({ exists: true, data: () => ({ subscriptionStatus: 'paid' }) }), onSnapshot: attach(true) }),
      };
      return query;
    },
  };

  const makeEl = () => ({
    style: {}, scrollTop: 0, innerHTML: '', dataset: {},
    classList: { add() {}, remove() {}, toggle() {} }, querySelectorAll: () => [], focus() {},
  });
  const docObj = {
    visibilityState: 'visible', scrollingElement: { scrollTop: 0 },
    addEventListener: (type, fn) => addListener(docListeners, type, fn),
    getElementById: id => (id === 'turnstile-widget' ? null : makeEl()), querySelector: () => null,
  };
  const winObj = { addEventListener: (type, fn) => addListener(winListeners, type, fn), scrollTo() {} };

  const context = {
    Date: FakeDate, Intl, URLSearchParams, console: { log() {}, warn() {}, error() {} },
    location: { search: '' }, localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false }), setTimeout, clearTimeout,
    setInterval: fn => { const id = nextIntervalId++; intervals.set(id, fn); return id; },
    clearInterval: id => { intervals.delete(id); },
    requestAnimationFrame: cb => { rafQueue.push(cb); return rafQueue.length; },
    document: docObj, window: winObj, db,
    auth: { currentUser: null, onAuthStateChanged: cb => { authCallback = cb; }, signOut() {} },
    ensureFreshFcmToken: async () => {}, DOMPurify: { sanitize: s => String(s ?? '') }, lucide: { createIcons() {} },
    render() {
      stats.renders += 1;
      if (context.__getState().loading.classes || context.__getState().loading.bookings) stats.skeletonRenders += 1;
    },
  };

  const files = ['helpers.js', 'state.js', 'listeners.js', 'auth.js', 'actions.js', 'interactions.js'];
  vm.runInNewContext(
    `${files.map(readMember).join('\n')}\n` +
    `this.__getState = () => state; this.__app = app; this.__startAuthGate = startAuthGate;\n` +
    `this.__handleInteraction = handleInteraction; this.__refresh = refreshAgendaListenersOnResume;\n` +
    `this.__isAttached = () => listenersAttached; this.__getRotation = () => dailyMessageRotation;\n`,
    context
  );

  const flushFrames = () => { while (rafQueue.length) rafQueue.splice(0).forEach(cb => cb()); };
  const tickIntervals = () => { for (const fn of [...intervals.values()]) fn(); };

  return {
    context, stats, resetStats, flushFrames, tickIntervals, advanceMs: ms => { nowMs += ms; },
    signIn: async (user = { uid: 'u1', email: 'a@b.com', displayName: 'Ana' }) => {
      context.__startAuthGate(); context.auth.currentUser = user; await authCallback(user); flushFrames();
    },
    signOut: async () => { context.auth.currentUser = null; await authCallback(null); flushFrames(); },
    emitVisibilityVisible: () => { docObj.visibilityState = 'visible'; emit(docListeners, 'visibilitychange', { type: 'visibilitychange' }); },
    emitFocus: () => emit(winListeners, 'focus', { type: 'focus', isTrusted: true }),
    emitPageshow: () => emit(winListeners, 'pageshow', { type: 'pageshow', persisted: true }),
    activeListeners: () => stats.subscribes.filter(s => s.active),
  };
}

function assertZeroChurn(h, { renders } = {}) {
  assert.equal(h.stats.teardowns, 0);
  assert.equal(h.stats.resubscribes, 0);
  assert.equal(h.stats.deliveredDocs, 0);
  assert.equal(h.stats.skeletonRenders, 0);
  assert.equal(h.activeListeners().length, 6);
  if (renders !== undefined) assert.equal(h.stats.renders, renders);
}

test('focus and pageshow events respect the 60s cooldown and do not force teardown', async () => {
  const h = createHarness();
  await h.signIn();
  assert.equal(h.activeListeners().length, 6);
  h.resetStats();

  h.advanceMs(15000);
  h.emitFocus();
  h.emitPageshow();
  h.context.__refresh({ type: 'focus' });
  h.flushFrames();
  assertZeroChurn(h, { renders: 0 });
});

test('10 repeated resumes keep all 6 listeners attached with 0 teardowns, 0 re-reads, and 0 skeletons', async () => {
  const h = createHarness();
  await h.signIn();
  h.resetStats();

  for (let i = 0; i < 10; i++) {
    h.advanceMs(75000);
    h.emitVisibilityVisible();
    h.emitFocus();
    h.emitPageshow();
    h.flushFrames();
  }
  assertZeroChurn(h, { renders: 10 });
});

test('returning from profile to agenda after resume does not tear down healthy listeners', async () => {
  const h = createHarness();
  await h.signIn();
  h.context.__app.navigateTo('profile');
  h.resetStats();

  h.advanceMs(120000);
  h.emitFocus();
  h.context.__app.navigateTo('agenda');
  h.flushFrames();
  assertZeroChurn(h);
});

test('stale classes window (>6h and local day rollover) replaces only unsubClasses in place without skeletons', async () => {
  const startMs = Date.parse('2026-05-11T05:30:00Z'); // 23:30 America/Mexico_City on May 10
  const h = createHarness(startMs);
  await h.signIn();
  assert.equal(h.context.__getState().classes.length, 100);
  h.resetStats();

  // Cross midnight in Mexico City (45 min later -> 00:15 May 11).
  h.advanceMs(45 * 60 * 1000);
  h.emitVisibilityVisible();
  assert.equal(h.context.__getState().loading.classes, false);
  assert.equal(h.context.__getState().classes.length, 100);
  h.flushFrames();

  assert.deepEqual([h.stats.teardowns, h.stats.teardownsByCol.classes, h.stats.resubscribes, h.stats.resubscribesByCol.classes, h.stats.skeletonRenders], [1, 1, 1, 1, 0]);
  assert.equal(h.activeListeners().length, 6);
  const rolledClasses = h.activeListeners().find(s => s.collection === 'classes');
  assert.equal(rolledClasses.filters[0].v.getTime(), startMs + 45 * 60 * 1000 - 5 * 60 * 1000);

  // Advance >6 hours within the same Mexico City day (00:15 -> 06:20).
  h.resetStats();
  h.advanceMs(6 * 60 * 60 * 1000 + 5 * 60 * 1000);
  h.emitFocus();
  h.flushFrames();
  assert.deepEqual([h.stats.teardowns, h.stats.teardownsByCol.classes, h.stats.resubscribes, h.stats.resubscribesByCol.classes, h.stats.skeletonRenders], [1, 1, 1, 1, 0]);
  assert.equal(h.activeListeners().length, 6);
});

test('listener error recovery, explicit retry-agenda, and sign-out keep full teardown behavior', async () => {
  const h = createHarness();
  await h.signIn();
  h.resetStats();

  // Classes error -> next resume tears down and re-attaches all 6 listeners.
  h.activeListeners().find(s => s.collection === 'classes').onError(new Error('network lost'));
  assert.equal(h.context.__getState().errors.classes, true);
  h.emitVisibilityVisible();
  h.flushFrames();
  assert.deepEqual([h.stats.teardowns, h.stats.resubscribes, h.context.__getState().errors.classes], [6, 6, false]);

  // Bookings error -> next resume also tears down and re-attaches all 6 listeners.
  h.resetStats();
  h.activeListeners().find(s => s.collection === 'bookings').onError(new Error('bookings lost'));
  assert.equal(h.context.__getState().errors.bookings, true);
  h.emitFocus();
  h.flushFrames();
  assert.deepEqual([h.stats.teardowns, h.stats.resubscribes, h.context.__getState().errors.bookings], [6, 6, false]);

  // Explicit retry-agenda click -> tears down and re-attaches all 6 listeners even within cooldown.
  h.resetStats();
  h.context.__handleInteraction({ target: { closest: () => ({ dataset: { action: 'retry-agenda' } }) } });
  h.flushFrames();
  assert.deepEqual([h.stats.teardowns, h.stats.resubscribes], [6, 6]);

  // Sign-out -> detaches all 6 listeners.
  h.resetStats();
  await h.signOut();
  assert.deepEqual([h.stats.teardowns, h.stats.resubscribes, h.activeListeners().length, h.context.__isAttached()], [6, 0, 0, false]);
});

test('resume and rotation ticks prune expired announcements without recreating Firestore listeners', async () => {
  const t0 = Date.parse('2026-05-10T16:00:00Z');
  const msgDoc = (id, text, expMs) => ({
    id, data: () => ({ isActive: true, message: text, expiresAt: expMs ? { toDate: () => new Date(expMs) } : null }),
  });

  // 1) Single announcement expires within the 60s cooldown -> pruned on resume with 0 listener teardowns.
  const h1 = createHarness(t0, { dailyMessageDocs: [msgDoc('m1', 'Aviso corto', t0 + 30000)] });
  await h1.signIn();
  assert.equal(h1.context.__getState().dailyMessage.id, 'm1');
  h1.resetStats();
  h1.advanceMs(35000);
  h1.emitVisibilityVisible();
  h1.flushFrames();
  assert.equal(h1.context.__getState().dailyMessage, null);
  assertZeroChurn(h1, { renders: 1 });

  // 2) Rotating queue shrinks 3 -> 2 on resume, 2 -> 1 on rotation tick (stopping rotation), 1 -> 0 on resume.
  const h2 = createHarness(t0, {
    dailyMessageDocs: [msgDoc('a', 'Aviso A', t0 + 120000), msgDoc('b', 'Aviso B', t0 + 300000), msgDoc('c', 'Aviso C', t0 + 480000)],
  });
  await h2.signIn();
  assert.equal(h2.context.__getRotation().messages.length, 3);
  assert.equal(h2.context.__getState().dailyMessage.id, 'a');
  h2.resetStats();

  h2.advanceMs(180000); // A expired; B and C remain rotating.
  h2.emitFocus();
  h2.flushFrames();
  assert.deepEqual(h2.context.__getRotation().messages.map(m => m.id), ['b', 'c']);
  assert.equal(h2.context.__getState().dailyMessage.id, 'b');
  assert.ok(h2.context.__getRotation().intervalId);

  h2.advanceMs(180000); // B expired; rotation tick drops queue to single message C and stops rotation.
  h2.tickIntervals();
  h2.flushFrames();
  assert.equal(h2.context.__getRotation().intervalId, null);
  assert.equal(h2.context.__getRotation().messages.length, 0);
  assert.equal(h2.context.__getState().dailyMessage.id, 'c');

  h2.advanceMs(180000); // C expired; resume clears state.dailyMessage.
  h2.emitVisibilityVisible();
  h2.flushFrames();
  assert.equal(h2.context.__getState().dailyMessage, null);
  assertZeroChurn(h2);
});
