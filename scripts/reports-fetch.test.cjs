// scripts/reports-fetch.test.cjs
// Unit tests for deferred, deduplicated, and cached admin attendance report fetches.
// Verifies zero background reads, single fetch per range, stale guards, and in-memory updates.
// RELEVANT FILES: scripts/admin/reports-fetch.js, scripts/admin/init.js, scripts/admin/tabs.js, scripts/admin/class-crud.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function makeDoc(id, data) {
  return { id, data: () => ({ ...data }) };
}

function makeSnap(rows) {
  const docs = rows.map((row) => makeDoc(row.id, row));
  return {
    docs,
    empty: docs.length === 0,
    size: docs.length,
    forEach(cb) { docs.forEach(cb); },
  };
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...names) { names.forEach((n) => set.add(n)); },
    remove(...names) { names.forEach((n) => set.delete(n)); },
    contains(name) { return set.has(name); },
  };
}

function makeElement(id, opts = {}) {
  const listeners = new Map();
  const el = {
    id,
    value: opts.value ?? '',
    checked: opts.checked ?? true,
    hidden: opts.hidden ?? false,
    textContent: '',
    innerHTML: opts.innerHTML ?? '',
    style: {},
    dataset: { ...(opts.dataset || {}) },
    classList: makeClassList(opts.classes || []),
    isConnected: true,
    tabIndex: 0,
    attributes: {},
    onclick: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type) {
      const list = listeners.get(type) || [];
      list.forEach((fn) => fn({ target: el, preventDefault() {} }));
    },
    setAttribute(k, v) { el.attributes[k] = String(v); },
    getAttribute(k) { return el.attributes[k] ?? null; },
    focus() {},
    closest() { return null; },
    getContext() { return { canvasId: id }; },
  };
  return el;
}

function createHarness(options = {}) {
  const collections = options.collections || {
    attendance: [],
    classes: [],
    bookings: [],
    schedule_template: [{ id: 'monday', classes: [] }],
  };

  const queryLog = [];
  const listeners = [];
  const chartCalls = [];
  let skeletonCalls = 0;
  let restoreCalls = 0;
  let batchCommitCount = 0;

  // Optional deferred resolvers per collection.get() call
  const deferredQueues = {
    attendance: [],
    classes: [],
    bookings: [],
  };

  function filterRows(name, filters) {
    const rows = collections[name] || [];
    return rows.filter((row) => filters.every(([field, op, val]) => {
      if (op === '>=') return row[field] >= val;
      if (op === '<=') return row[field] <= val;
      if (op === '==') return row[field] === val;
      return true;
    }));
  }

  function makeQuery(name, filters = []) {
    return {
      where(field, op, val) {
        return makeQuery(name, [...filters, [field, op, val]]);
      },
      limit() { return makeQuery(name, filters); },
      orderBy() { return makeQuery(name, filters); },
      doc(id) {
        return {
          id,
          onSnapshot() { return () => {}; },
          set: async () => {},
        };
      },
      get() {
        const rows = filterRows(name, filters);
        queryLog.push({ type: 'get', collection: name, filters, reads: rows.length });
        const deferred = deferredQueues[name]?.shift();
        if (deferred) return deferred.promise;
        return Promise.resolve(makeSnap(rows));
      },
      onSnapshot(onNext, onError) {
        const rows = filterRows(name, filters);
        const entry = {
          collection: name,
          filters,
          onNext,
          onError,
          unsubscribed: false,
          emit(customRows) {
            if (entry.unsubscribed) return;
            const payload = customRows || filterRows(name, filters);
            onNext(makeSnap(payload));
          },
        };
        listeners.push(entry);
        queryLog.push({ type: 'onSnapshot', collection: name, filters, reads: rows.length });
        if (options.manualSnapshot !== true) {
          // Simulate Firestore firing initial snapshot asynchronously on next microtask.
          Promise.resolve().then(() => {
            if (!entry.unsubscribed) onNext(makeSnap(rows));
          });
        }
        return () => { entry.unsubscribed = true; };
      },
    };
  }

  const db = {
    collection(name) { return makeQuery(name); },
    batch() {
      return {
        set() {},
        async commit() { batchCommitCount += 1; },
      };
    },
  };

  // Build DOM elements used by init, tabs, reports-fetch, reports-charts, class-crud
  const elements = new Map();
  const register = (id, opts) => {
    const el = makeElement(id, opts);
    elements.set(id, el);
    return el;
  };

  register('login-screen', { classes: ['hidden'] });
  register('admin-panel', { classes: options.loggedOut ? ['hidden'] : [] });
  register('panel-semana', { hidden: options.initialTab === 'reportes', dataset: { tabPanel: 'semana' } });
  register('panel-reportes', { hidden: options.initialTab !== 'reportes', dataset: { tabPanel: 'reportes' } });
  register('attendance-section-body', { classes: options.sectionHidden ? ['hidden'] : [] });
  register('tab-btn-semana', { dataset: { tab: 'semana' } });
  register('tab-btn-reportes', { dataset: { tab: 'reportes' } });
  register('login-btn');
  register('logout-btn');
  register('gen-classes-btn');
  register('create-class-btn');
  register('att-refresh');
  register('att-start-date', { value: options.startDate || '2026-12-14' });
  register('att-end-date', { value: options.endDate || '2026-12-16' });
  register('att-period', { value: 'range' });
  register('class-filter', { value: 'all' });
  register('instructor-filter', { value: 'all' });
  register('att-last');
  register('report-kpis');
  register('capacity-gauge-fill');
  register('capacity-today');
  register('capacity-alert');
  register('capacity-heatmap');
  register('attendance-details');
  register('feedback-reel-enabled');
  register('class-id', { value: 'cls-1' });
  for (const id of ['metric-attended', 'metric-absent', 'metric-booked', 'metric-utilization', 'metric-revenue']) {
    register(id, { checked: true });
  }
  for (const id of ['attendanceTrendChart', 'utilizationChart', 'periodRevenueChart', 'revenueChart', 'retentionChart', 'popularityChart']) {
    const parent = { isConnected: true, innerHTML: `<canvas id="${id}"></canvas>` };
    const canvas = register(id);
    canvas.parentElement = parent;
  }

  let authCallback = null;
  const timers = [];

  class FakeChart {
    constructor(ctx, config) {
      this.ctx = ctx;
      this.config = config;
      chartCalls.push({ canvasId: ctx.canvasId, config });
    }
    destroy() {}
  }

  const sandbox = {
    console,
    Date,
    Intl,
    Math,
    Number,
    String,
    Object,
    Array,
    Map,
    Set,
    Promise,
    DOMPurify: { sanitize: (v) => String(v ?? '') },
    lucide: { createIcons() {} },
    Chart: FakeChart,
    history: { replaceState() {} },
    location: { hash: options.initialTab ? `#${options.initialTab}` : '' },
    window: { scrollTo() {} },
    setInterval(fn, ms) {
      const id = { fn, ms, cleared: false };
      timers.push(id);
      return id;
    },
    clearInterval(id) {
      if (id) id.cleared = true;
    },
    setTimeout,
    clearTimeout,
    firebase: {
      initializeApp() {},
      firestore() {
        return Object.assign(db, { enablePersistence: async () => {} });
      },
      auth() {
        return {
          onAuthStateChanged(cb) { authCallback = cb; },
          signOut() {},
        };
      },
      app() {
        return { functions() { return {}; } };
      },
    },
    document: {
      getElementById(id) { return elements.get(id) || null; },
      querySelectorAll(sel) {
        if (sel === '[data-tab]') return [elements.get('tab-btn-semana'), elements.get('tab-btn-reportes')];
        if (sel === '[data-tab-panel]') return [elements.get('panel-semana'), elements.get('panel-reportes')];
        return [];
      },
    },
  };

  vm.createContext(sandbox);
  for (const rel of [
    'scripts/admin/core.js',
    'scripts/admin/init.js',
    'scripts/admin/reports-data.js',
    'scripts/admin/reports-charts.js',
    'scripts/admin/reports-fetch.js',
    'scripts/admin/reports-insights.js',
    'scripts/admin/class-crud.js',
    'scripts/admin/tabs.js',
  ]) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }

  const AdminPanel = vm.runInContext('AdminPanel', sandbox);
  AdminPanel.db = db;

  // Stub non-report listeners invoked by init.js onAuthStateChanged
  for (const noop of [
    'listenFeedbackReel', 'listenReels', 'listenBanner', 'listenTicketPrice',
    'listenWeeklyClasses', 'listenRecentNotifications', 'listenDailyMessages',
    'listenSubscriptionUsers', 'setupDailyMessageForm', 'resetDailyMessageForm',
    'setupReelEditor', 'setupBannerEditor', 'stopFeedbackReel', 'stopReels',
    'stopBanner', 'stopTicketPrice', 'teardownBookingsListeners',
    'stopTodayAttendance', 'renderSubscriptionUsers', 'renderRecentNotifications',
    'renderDailyMessages', 'stopCurrentTimeTicker', 'showToast', 'hideClassModal',
  ]) {
    AdminPanel[noop] = () => {};
  }

  const origShowSkeletons = AdminPanel.showDashboardSkeletons.bind(AdminPanel);
  AdminPanel.showDashboardSkeletons = () => {
    skeletonCalls += 1;
    return origShowSkeletons();
  };
  const origRestore = AdminPanel.restoreDashboardContainers.bind(AdminPanel);
  AdminPanel.restoreDashboardContainers = () => {
    restoreCalls += 1;
    return origRestore();
  };

  function deferNext(collectionName) {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    deferredQueues[collectionName].push({ promise, resolve, reject });
    return {
      resolve: (rows) => resolve(makeSnap(rows)),
      reject,
    };
  }

  return {
    AdminPanel,
    elements,
    queryLog,
    listeners,
    chartCalls,
    timers,
    deferNext,
    getAuthCallback: () => authCallback,
    getSkeletonCalls: () => skeletonCalls,
    getRestoreCalls: () => restoreCalls,
    getBatchCommitCount: () => batchCommitCount,
    resetCounters() {
      queryLog.length = 0;
      chartCalls.length = 0;
      skeletonCalls = 0;
      restoreCalls = 0;
    },
  };
}

const sampleCollections = {
  schedule_template: [{ id: 'monday', classes: [] }],
  classes: [
    { id: 'c1', name: 'HIIT', instructor: 'Ana', classDate: '2026-12-15', time: '16:00', capacity: 10, price: 120 },
    { id: 'c2', name: 'Yoga', instructor: 'Luis', classDate: '2026-12-16', time: '18:00', capacity: 10, price: 150 },
  ],
  attendance: [
    { id: 'a1', classId: 'c1', className: 'HIIT', classDate: '2026-12-15', classTime: '10:00', userId: 'u1', userName: 'Eva', status: 'attended' },
  ],
  bookings: [
    { id: 'b1', classId: 'c1', classDate: '2026-12-15', userId: 'u1', userName: 'Eva', price: 120 },
    { id: 'b2', classId: 'c2', classDate: '2026-12-16', userId: 'u2', userName: 'Leo', price: 150 },
  ],
};

test('hidden Reportes panel defers polling on admin login and saveAttendance clears cache without reads', async () => {
  const h = createHarness({ collections: sampleCollections, initialTab: 'semana', loggedOut: true });
  await h.AdminPanel.init();
  h.elements.get('att-start-date').value = '2026-12-14';
  h.elements.get('att-end-date').value = '2026-12-16';

  // Admin logs in while Semana is active (#panel-reportes is hidden)
  await h.getAuthCallback()({ getIdTokenResult: async () => ({ claims: { admin: true } }) });

  const reportQueries = h.queryLog.filter((q) => ['attendance', 'classes', 'bookings'].includes(q.collection));
  assert.equal(reportQueries.length, 0, 'login must not query attendance reports while Reportes tab is hidden');
  assert.equal(h.AdminPanel.state.unsubCapacity, null);
  assert.equal(h.AdminPanel.state.attendanceTickTimer, null);

  // saveAttendance while Reportes is hidden invalidates cache and runs 0 report queries
  h.AdminPanel.state.attendanceData = { stale: true };
  h.AdminPanel.state.selectedClass = { id: 'c1', name: 'HIIT', classDate: '2026-12-15', localTime: '10:00' };
  h.AdminPanel.state.currentAttendance = { u1: { status: 'attended', userName: 'Eva' } };
  await h.AdminPanel.saveAttendance();

  assert.equal(h.getBatchCommitCount(), 1);
  assert.equal(h.AdminPanel.state.attendanceData, null);
  assert.equal(
    h.queryLog.filter((q) => ['attendance', 'classes', 'bookings'].includes(q.collection)).length,
    0,
    'saveAttendance must not fetch reports when Reportes is hidden'
  );

  // Switching to Reportes starts polling with exactly 3 queries (no duplicate bookings.get)
  h.AdminPanel.showTab('reportes');
  await new Promise((r) => setTimeout(r, 10));

  const openQueries = h.queryLog.filter((q) => ['attendance', 'classes', 'bookings'].includes(q.collection));
  assert.equal(openQueries.length, 3);
  assert.equal(openQueries.filter((q) => q.type === 'get' && q.collection === 'bookings').length, 0);
  assert.equal(openQueries.filter((q) => q.type === 'onSnapshot' && q.collection === 'bookings').length, 1);
  assert.ok(h.AdminPanel.state.attendanceData);

  // Leaving Reportes stops polling and unsubscribes listener
  h.AdminPanel.showTab('semana');
  assert.equal(h.AdminPanel.state.unsubCapacity, null);
  assert.equal(h.AdminPanel.state.attendanceTickTimer, null);
  assert.equal(h.listeners[0].unsubscribed, true);
});

test('single fetch per range change, overlapping deduplication, and explicit refresh forces 3-collection fetch', async () => {
  const h = createHarness({ collections: sampleCollections, initialTab: 'reportes' });

  // Fire two overlapping fetches for the same range
  const p1 = h.AdminPanel.fetchAttendanceData();
  const p2 = h.AdminPanel.fetchAttendanceData();
  await Promise.all([p1, p2]);

  assert.equal(h.queryLog.length, 3, 'initial load must run attendance.get, classes.get, and bookings.onSnapshot once');
  assert.equal(h.queryLog.filter((q) => q.type === 'get' && q.collection === 'bookings').length, 0);
  assert.equal(h.getSkeletonCalls(), 1);
  assert.equal(h.chartCalls.length, 6, 'all 6 report charts should be built once, not twice');

  // Change date range -> unsubscribes previous listener and runs 3 queries for new range
  h.resetCounters();
  h.elements.get('att-start-date').value = '2026-12-15';
  h.elements.get('att-end-date').value = '2026-12-16';
  await h.AdminPanel.fetchAttendanceData();

  assert.equal(h.listeners[0].unsubscribed, true, 'prior bookings listener must be unsubscribed on range change');
  assert.equal(h.listeners[1].unsubscribed, false);
  assert.equal(h.queryLog.length, 3);
  assert.equal(h.queryLog.filter((q) => q.type === 'get' && q.collection === 'bookings').length, 0);
  assert.equal(h.chartCalls.length, 6);

  // Explicit #att-refresh (force = true) queries all 3 collections while keeping existing listener
  h.resetCounters();
  await h.AdminPanel.fetchAttendanceData(true);

  assert.equal(h.queryLog.length, 3);
  assert.equal(h.queryLog.filter((q) => q.type === 'get' && q.collection === 'attendance').length, 1);
  assert.equal(h.queryLog.filter((q) => q.type === 'get' && q.collection === 'classes').length, 1);
  assert.equal(h.queryLog.filter((q) => q.type === 'get' && q.collection === 'bookings').length, 1);
  assert.equal(h.listeners.length, 2, 'forced refresh keeps existing bookings listener');
});

test('stale-response guard discards out-of-order range fetch and aborts writes when panel hides mid-flight', async () => {
  const h = createHarness({ collections: sampleCollections, initialTab: 'reportes', manualSnapshot: true });

  // Range A starts first and stays pending
  h.elements.get('att-start-date').value = '2026-12-14';
  h.elements.get('att-end-date').value = '2026-12-15';
  const attA = h.deferNext('attendance');
  const clsA = h.deferNext('classes');
  const reqA = h.AdminPanel.fetchAttendanceData();
  const listenerA = h.listeners[0];

  // Rapid date change to Range B before A settles
  h.elements.get('att-start-date').value = '2026-12-15';
  h.elements.get('att-end-date').value = '2026-12-16';
  const attB = h.deferNext('attendance');
  const clsB = h.deferNext('classes');
  const reqB = h.AdminPanel.fetchAttendanceData();
  const listenerB = h.listeners[1];

  assert.equal(listenerA.unsubscribed, true, 'listener A must unsubscribe before listener B attaches');

  // Range B resolves first
  attB.resolve(sampleCollections.attendance);
  clsB.resolve(sampleCollections.classes);
  listenerB.emit(sampleCollections.bookings);
  await reqB;

  assert.equal(h.AdminPanel.state.attendanceData.rangeKey, '2026-12-15__2026-12-16');

  // Now stale Range A resolves late -> must be discarded
  h.resetCounters();
  attA.resolve([]);
  clsA.resolve([]);
  await reqA;

  assert.equal(h.AdminPanel.state.attendanceData.rangeKey, '2026-12-15__2026-12-16');
  assert.equal(h.chartCalls.length, 0, 'stale fetch must not re-render charts');

  // Start Range C, then collapse/leave Reportes before it resolves -> pending write aborted
  h.AdminPanel.state.attendanceData = null;
  h.elements.get('att-start-date').value = '2026-12-14';
  h.elements.get('att-end-date').value = '2026-12-16';
  const attC = h.deferNext('attendance');
  const clsC = h.deferNext('classes');
  const reqC = h.AdminPanel.fetchAttendanceData();

  h.AdminPanel.showTab('semana');
  attC.resolve(sampleCollections.attendance);
  clsC.resolve(sampleCollections.classes);
  await reqC;

  assert.equal(h.AdminPanel.state.attendanceData, null, 'aborted fetch must not write attendanceData');
});

test('subsequent booking onSnapshot updates metrics in memory with 0 get queries and 0 skeleton swaps', async () => {
  const h = createHarness({ collections: sampleCollections, initialTab: 'reportes' });

  await h.AdminPanel.fetchAttendanceData();
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].booked, 1);

  h.resetCounters();

  // Emit a live booking mutation on the existing scoped listener
  h.listeners[0].emit([
    ...sampleCollections.bookings,
    { id: 'b3', classId: 'c1', classDate: '2026-12-15', userId: 'u3', userName: 'Sol', price: 120 },
  ]);

  assert.equal(h.queryLog.length, 0, 'booking mutation must perform 0 Firestore .get() queries');
  assert.equal(h.getSkeletonCalls(), 0, 'booking mutation must not swap DOM skeletons');
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].booked, 2);
  assert.equal(h.AdminPanel.state.attendanceData.bookingsByClass.c1.length, 2);
  assert.equal(h.chartCalls.length, 6, 'charts should re-render once from updated in-memory cache');
});

test('period, class-type, and instructor filter dropdowns render from cache with 0 Firestore queries', async () => {
  const h = createHarness({ collections: sampleCollections, initialTab: 'reportes' });
  await h.AdminPanel.init();
  h.elements.get('att-start-date').value = '2026-12-14';
  h.elements.get('att-end-date').value = '2026-12-16';

  await h.AdminPanel.fetchAttendanceData();
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].booked, 1);
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-16'].booked, 1);

  h.resetCounters();

  // 1. Period filter
  const periodEl = h.elements.get('att-period');
  periodEl.value = 'weekly';
  periodEl.dispatchEvent('change');

  // 2. Class filter
  const classEl = h.elements.get('class-filter');
  classEl.value = 'HIIT';
  classEl.dispatchEvent('change');

  // 3. Instructor filter
  const instructorEl = h.elements.get('instructor-filter');
  instructorEl.value = 'Ana';
  instructorEl.dispatchEvent('change');

  assert.equal(h.queryLog.length, 0, '3 filter toggles must perform 0 Firestore queries');
  assert.equal(h.getSkeletonCalls(), 0, 'filter toggles must not swap DOM skeletons');
  assert.equal(h.AdminPanel.state.selectedPeriod, 'weekly');
  assert.equal(h.AdminPanel.state.selectedClassType, 'HIIT');
  assert.equal(h.AdminPanel.state.selectedInstructor, 'Ana');
  // Filtered report keeps HIIT/Ana on 2026-12-15 and excludes Yoga/Luis on 2026-12-16
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].booked, 1);
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-16'].booked, 0);
  assert.equal(h.chartCalls.length, 18, 'each of the 3 filter changes renders 6 charts once from cache');
});

test('direct #reportes login starts polling after auth, visible saveAttendance refreshes, and logout aborts in-flight fetch', async () => {
  const h = createHarness({ collections: sampleCollections, initialTab: 'reportes', loggedOut: true, manualSnapshot: true });
  await h.AdminPanel.init();
  h.elements.get('att-start-date').value = '2026-12-14';
  h.elements.get('att-end-date').value = '2026-12-16';

  // Before auth, 0 report queries ran even though #reportes is the hash tab
  assert.equal(h.queryLog.filter((q) => ['attendance', 'classes', 'bookings'].includes(q.collection)).length, 0);

  // Admin logs in on #reportes -> polling starts immediately
  const attLogin = h.deferNext('attendance');
  const clsLogin = h.deferNext('classes');
  await h.getAuthCallback()({ getIdTokenResult: async () => ({ claims: { admin: true } }) });

  assert.equal(h.listeners.length, 1);
  attLogin.resolve(sampleCollections.attendance);
  clsLogin.resolve(sampleCollections.classes);
  h.listeners[0].emit(sampleCollections.bookings);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(h.AdminPanel.state.attendanceData);

  // saveAttendance while Reportes is visible triggers a forced 3-collection refresh
  h.resetCounters();
  h.AdminPanel.state.selectedClass = { id: 'c1', name: 'HIIT', classDate: '2026-12-15', localTime: '10:00' };
  h.AdminPanel.state.currentAttendance = { u1: { status: 'attended', userName: 'Eva' } };
  await h.AdminPanel.saveAttendance();
  assert.equal(h.queryLog.filter((q) => q.type === 'get').length, 3);

  // Start another fetch, then log out before it resolves -> listener unsubscribed and write discarded
  h.AdminPanel.state.attendanceData = null;
  const attPending = h.deferNext('attendance');
  const clsPending = h.deferNext('classes');
  const pendingReq = h.AdminPanel.fetchAttendanceData(true);

  await h.getAuthCallback()(null);
  assert.equal(h.listeners[0].unsubscribed, true);
  assert.equal(h.AdminPanel.state.unsubCapacity, null);

  attPending.resolve(sampleCollections.attendance);
  clsPending.resolve(sampleCollections.classes);
  await pendingReq;
  assert.equal(h.AdminPanel.state.attendanceData, null, 'logout must discard in-flight attendance response');
});
