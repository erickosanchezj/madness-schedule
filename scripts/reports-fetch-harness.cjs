// scripts/reports-fetch-harness.cjs
// Reusable fake Firestore, DOM, and AdminPanel harness for attendance report tests.
// Keeps report fetch test modules single-purpose and below the 300-line file limit.
// RELEVANT FILES: scripts/reports-fetch.test.cjs, scripts/reports-fetch-live.test.cjs, scripts/admin/reports-fetch.js
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function makeDoc(id, data) {
  return { id, data: () => ({ ...data }) };
}

function makeSnap(rows) {
  const docs = rows.map((row) => makeDoc(row.id, row));
  return { docs, empty: docs.length === 0, size: docs.length, forEach(cb) { docs.forEach(cb); } };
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
    addEventListener(type, fn) { (listeners.get(type) || listeners.set(type, []).get(type)).push(fn); },
    dispatchEvent(type) { (listeners.get(type) || []).forEach((fn) => fn({ target: el, preventDefault() {} })); },
    setAttribute(k, v) { el.attributes[k] = String(v); },
    getAttribute(k) { return el.attributes[k] ?? null; },
    focus() {},
    closest() { return null; },
    getContext() { return { canvasId: id }; },
  };
  return el;
}

function createHarness(options = {}) {
  const ClockDate = options.now ? class extends Date {
    constructor(...args) { super(...(args.length ? args : [options.now])); }
    static now() { return new Date(options.now).getTime(); }
  } : Date;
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

  const deferredQueues = { attendance: [], classes: [], bookings: [] };

  function filterRows(name, filters) {
    const rows = collections[name] || [];
    return rows.filter((row) => filters.every(([field, op, val]) => {
      if (op === '>=') return row[field] >= val;
      if (op === '<=') return row[field] <= val;
      if (op === '==') return row[field] === val;
      if (op === 'in') return Array.isArray(val) && val.includes(row[field]);
      return true;
    }));
  }

  function makeQuery(name, filters = []) {
    return {
      where(field, op, val) { return makeQuery(name, [...filters, [field, op, val]]); },
      limit() { return makeQuery(name, filters); },
      orderBy() { return makeQuery(name, filters); },
      doc(id) {
        return {
          id,
          onSnapshot() { return () => {}; },
          set: async () => {},
          get: async () => ({ data: () => ({}) }),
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
  for (const id of ['login-btn', 'logout-btn', 'gen-classes-btn', 'create-class-btn', 'att-refresh', 'att-last', 'report-kpis', 'capacity-gauge-fill', 'capacity-today', 'capacity-alert', 'capacity-heatmap', 'attendance-details', 'feedback-reel-enabled']) {
    register(id);
  }
  register('att-start-date', { value: options.startDate || '2026-12-14' });
  register('att-end-date', { value: options.endDate || '2026-12-16' });
  register('att-period', { value: 'range' });
  register('class-filter', { value: 'all' });
  register('instructor-filter', { value: 'all' });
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
    console, Date: ClockDate, Intl, Math, Number, String, Object, Array, Map, Set, Promise,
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
    clearInterval(id) { if (id) id.cleared = true; },
    setTimeout,
    clearTimeout,
    firebase: {
      initializeApp() {},
      firestore() { return Object.assign(db, { enablePersistence: async () => {} }); },
      auth() { return { onAuthStateChanged(cb) { authCallback = cb; }, signOut() {} }; },
      app() { return { functions() { return {}; } }; },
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
  const files = [
    'scripts/admin/core.js',
    'scripts/admin/init.js',
    'scripts/admin/reports-data.js',
    'scripts/admin/reports-charts.js',
    'scripts/admin/reports-fetch.js',
    'scripts/admin/reports-insights.js',
    'scripts/admin/class-crud.js',
    'scripts/admin/tabs.js',
  ];
  if (options.includeListeners) files.push('scripts/admin/listeners.js');
  for (const rel of files) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }

  const AdminPanel = vm.runInContext('AdminPanel', sandbox);
  AdminPanel.db = db;

  const noops = [
    'listenFeedbackReel', 'listenReels', 'listenBanner', 'listenTicketPrice',
    'listenRecentNotifications', 'listenDailyMessages', 'listenSubscriptionUsers',
    'setupDailyMessageForm', 'resetDailyMessageForm', 'setupReelEditor',
    'setupBannerEditor', 'stopFeedbackReel', 'stopReels', 'stopBanner',
    'stopTicketPrice', 'stopTodayAttendance', 'renderSubscriptionUsers',
    'renderRecentNotifications', 'renderDailyMessages', 'stopCurrentTimeTicker',
    'showToast', 'hideClassModal', 'renderAll',
  ];
  if (!options.includeListeners) {
    noops.push('listenWeeklyClasses', 'teardownBookingsListeners');
  }
  for (const noop of noops) AdminPanel[noop] = () => {};

  const origShowSkeletons = AdminPanel.showDashboardSkeletons.bind(AdminPanel);
  AdminPanel.showDashboardSkeletons = () => { skeletonCalls += 1; return origShowSkeletons(); };
  const origRestore = AdminPanel.restoreDashboardContainers.bind(AdminPanel);
  AdminPanel.restoreDashboardContainers = () => { restoreCalls += 1; return origRestore(); };

  function deferNext(collectionName) {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    deferredQueues[collectionName].push({ promise, resolve, reject });
    return { resolve: (rows) => resolve(makeSnap(rows)), reject };
  }

  return {
    AdminPanel, elements, queryLog, listeners, chartCalls, timers, deferNext,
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

module.exports = { createHarness, sampleCollections, makeDoc, makeSnap };
