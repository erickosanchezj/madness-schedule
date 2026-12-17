// scripts/member-history-harness.cjs
// Reusable fake Firestore and VM mount harness for member History screen tests.
// Keeps history summary and parallel backfill test files focused and under 300 lines.
// RELEVANT FILES: scripts/member-history-summary.test.cjs, scripts/member-history-backfill.test.cjs, scripts/member/screens/history.js, scripts/member/screens/history-backfill.js
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readMember = rel => fs.readFileSync(path.join(__dirname, 'member', rel), 'utf8');

function toComparable(value) {
  if (value && typeof value.toDate === 'function') return value.toDate().getTime();
  if (value instanceof Date || (value && typeof value.getTime === 'function')) return value.getTime();
  return value;
}

function compareValues(a, b) {
  const ca = toComparable(a);
  const cb = toComparable(b);
  return ca < cb ? -1 : ca > cb ? 1 : 0;
}

function createFakeFirestore(collections, { onGet } = {}) {
  const liveQueries = [];
  const getQueries = [];

  function runQuery(name, state) {
    let docs = (collections[name] || []).slice();
    for (const { field, op, value } of state.wheres) {
      docs = docs.filter(doc => {
        if (!(field in doc.data) || doc.data[field] === undefined || doc.data[field] === null) return false;
        const cmp = compareValues(doc.data[field], value);
        if (op === '==') return cmp === 0;
        if (op === '>=') return cmp >= 0;
        if (op === '<') return cmp < 0;
        throw new Error(`Unsupported operator: ${op}`);
      });
    }
    if (state.orderBys.length) {
      docs.sort((left, right) => {
        for (const { field, direction } of state.orderBys) {
          const cmp = compareValues(left.data[field], right.data[field]);
          if (cmp !== 0) return direction === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }
    if (typeof state.limitCount === 'number') docs = docs.slice(0, state.limitCount);
    const snapDocs = docs.map(doc => ({ id: doc.id, data: () => ({ ...doc.data }) }));
    return { docs: snapDocs, forEach: cb => snapDocs.forEach(cb) };
  }

  const makeQuery = (name, state) => ({
    where(field, op, value) { return makeQuery(name, { ...state, wheres: [...state.wheres, { field, op, value }] }); },
    orderBy(field, direction = 'asc') { return makeQuery(name, { ...state, orderBys: [...state.orderBys, { field, direction }] }); },
    limit(count) { return makeQuery(name, { ...state, limitCount: count }); },
    doc(id) {
      return {
        onSnapshot(onNext) {
          const raw = (collections[name] || []).find(item => item.id === id);
          onNext({ exists: Boolean(raw), data: () => (raw ? { ...raw.data } : {}) });
          return () => {};
        },
      };
    },
    onSnapshot(onNext) {
      const snap = runQuery(name, state);
      liveQueries.push({ collection: name, ...state, fetchedCount: snap.docs.length });
      onNext(snap);
      return () => {};
    },
    async get() {
      const snap = runQuery(name, state);
      const entry = { collection: name, ...state, fetchedCount: snap.docs.length };
      getQueries.push(entry);
      if (onGet) return onGet(entry, snap);
      return snap;
    },
  });

  return {
    liveQueries,
    getQueries,
    db: { collection: name => makeQuery(name, { wheres: [], orderBys: [], limitCount: null }) },
  };
}

function mountMemberHistory({ nowMs, collections, uid = 'member-1', initialScreen = 'agenda', onGet } = {}) {
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }
  const { db, liveQueries, getQueries } = createFakeFirestore(collections, { onGet });
  const makeEl = () => ({ style: {}, scrollTop: 0, classList: { add() {}, remove() {}, toggle() {} }, focus() {} });
  const context = {
    Date: FakeDate, Intl, URLSearchParams,
    console: { log() {}, warn() {}, error() {} },
    location: { search: initialScreen === 'agenda' ? '' : `?screen=${initialScreen}` },
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false }),
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    requestAnimationFrame: cb => { cb(); return 1; },
    document: { getElementById: () => makeEl(), querySelector: () => null, scrollingElement: { scrollTop: 0 } },
    window: { scrollTo() {} },
    DOMPurify: { sanitize: s => String(s ?? '') },
    db,
    render() {},
  };

  const files = [
    'helpers.js',
    'state.js',
    'listeners.js',
    'screens/class-helpers.js',
    'screens/history.js',
    'screens/history-backfill.js',
    'actions.js',
  ];
  vm.runInNewContext(
    `${files.map(readMember).join('\n')}\n` +
    `this.__state = () => state; this.__app = app; this.__attach = attachAgendaListeners;\n` +
    `this.__detach = detachListeners; this.__ensure = ensureHistoryBackfill;\n` +
    `this.__historyHTML = getHistoryScreenHTML;\n`,
    context
  );
  context.__state().currentUser = { uid };
  context.__attach();
  return {
    liveQueries,
    getQueries,
    state: context.__state(),
    app: context.__app,
    detach: context.__detach,
    ensure: context.__ensure,
    historyHTML: context.__historyHTML,
  };
}

function makeClassRecord(uid, id, isoUtc, { status, classTime = '10:00', className = 'TRX' } = {}) {
  const dt = new Date(isoUtc);
  const booking = {
    id: `book-${id}`,
    data: { userId: uid, classId: id, className, startAt: { toDate: () => dt }, duration: 60 },
  };
  const attendance = status ? {
    id: `att-${id}`,
    data: { userId: uid, classId: id, classDate: dt.toISOString().slice(0, 10), classTime, status },
  } : null;
  return { booking, attendance };
}

module.exports = { mountMemberHistory, makeClassRecord };
