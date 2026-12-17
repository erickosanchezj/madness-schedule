// scripts/member-history-summary.test.cjs
// Verifies history monthly totals and multi-week streaks stay accurate with 15-day live listeners.
// Ensures lazy bounded backfill runs only on History and never expands startup agenda reads.
// RELEVANT FILES: scripts/member/screens/history.js, scripts/member/listeners.js, scripts/member/actions.js, scripts/member/state.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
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

function createFakeFirestore(collections) {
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
      getQueries.push({ collection: name, ...state, fetchedCount: snap.docs.length });
      return snap;
    },
  });

  return {
    liveQueries,
    getQueries,
    db: { collection: name => makeQuery(name, { wheres: [], orderBys: [], limitCount: null }) },
  };
}

function mountMemberHistory({ nowMs, collections, uid = 'member-1', initialScreen = 'agenda' }) {
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }
  const { db, liveQueries, getQueries } = createFakeFirestore(collections);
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

  const files = ['helpers.js', 'state.js', 'listeners.js', 'screens/class-helpers.js', 'screens/history.js', 'actions.js'];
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

test('after mid-month, History backfills full monthly totals while Agenda startup stays at 15 days with 0 .get() reads', async () => {
  const nowMs = Date.parse('2026-05-25T18:00:00Z'); // 2026-05-25 12:00 America/Mexico_City
  const uid = 'member-1';
  const records = [
    // Early May (before 15-day cutoff 2026-05-10)
    makeClassRecord(uid, 'may-02', '2026-05-02T15:00:00Z', { status: 'attended' }),
    makeClassRecord(uid, 'may-04', '2026-05-04T15:00:00Z', { status: 'absent' }),
    makeClassRecord(uid, 'may-07', '2026-05-07T15:00:00Z', { status: 'attended' }),
    // Late May (inside 15-day live window)
    makeClassRecord(uid, 'may-18', '2026-05-18T15:00:00Z', { status: 'attended' }),
    makeClassRecord(uid, 'may-20', '2026-05-20T15:00:00Z', { status: 'absent' }),
    makeClassRecord(uid, 'may-22', '2026-05-22T15:00:00Z', { status: 'attended' }),
    // Previous month (should NOT count in May totals)
    makeClassRecord(uid, 'apr-20', '2026-04-20T15:00:00Z', { status: 'attended' }),
  ];

  const env = mountMemberHistory({
    nowMs,
    collections: {
      classes: [],
      bookings: records.map(r => r.booking),
      waitlists: [],
      attendance: records.map(r => r.attendance).filter(Boolean),
      users: [{ id: uid, data: {} }],
      dailyMessages: [],
    },
  });

  // Agenda startup: live listeners are bounded to 15 days and zero backfill .get() queries run.
  assert.equal(env.state.myBookings.length, 3);
  assert.equal(env.getQueries.length, 0);

  // Navigate to History: lazy bounded backfill loads early-May bookings + attendance.
  env.app.navigateTo('history');
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  assert.ok(env.getQueries.some(q => q.collection === 'bookings'));
  assert.ok(env.getQueries.some(q => q.collection === 'attendance'));

  const html = env.historyHTML();
  // Full May totals: 4 attended, 6 bookings (Reservas), 2 absences (Faltas).
  assert.match(html, /class="history-big"><b>4<\/b>/);
  assert.match(html, /<small>Reservas<\/small><b>6<\/b>/);
  assert.match(html, /<small>Faltas<\/small><b>2<\/b>/);
  // "Últimos 14 días" section only includes the 3 recent classes, not early May.
  const recentSection = html.slice(html.indexOf('Últimos 14 días'));
  assert.equal((recentSection.match(/class="schedule-row history-row"/g) || []).length, 3);
});

test('multi-week streak beyond 15 days is preserved in bounded chunks including Mexico City evening rollovers', async () => {
  const nowMs = Date.parse('2026-05-25T18:00:00Z'); // Monday 2026-05-25 12:00 MX
  const uid = 'member-1';
  // 6 consecutive attended weeks: May 18, May 11, May 04, Apr 27, Apr 20, Apr 13 (broken on Apr 06).
  // Include a Sunday 19:00 MX class on 2026-04-19 (UTC 2026-04-20T01:00:00Z -> classDate 2026-04-20, classTime 19:00)
  // which belongs to week 2026-04-13 in Mexico City, plus an older class in Feb that should NOT be fetched.
  const records = [
    makeClassRecord(uid, 'w1', '2026-05-20T15:00:00Z', { status: 'attended', classTime: '09:00' }), // wk 2026-05-18
    makeClassRecord(uid, 'w2', '2026-05-13T15:00:00Z', { status: 'attended', classTime: '09:00' }), // wk 2026-05-11
    makeClassRecord(uid, 'w3', '2026-05-06T15:00:00Z', { status: 'attended', classTime: '09:00' }), // wk 2026-05-04
    makeClassRecord(uid, 'w4', '2026-04-29T15:00:00Z', { status: 'attended', classTime: '09:00' }), // wk 2026-04-27
    makeClassRecord(uid, 'w5', '2026-04-22T15:00:00Z', { status: 'attended', classTime: '09:00' }), // wk 2026-04-20
    makeClassRecord(uid, 'w6-sun-pm', '2026-04-20T01:00:00Z', { status: 'attended', classTime: '19:00' }), // Sun Apr 19 MX -> wk 2026-04-13
    // Gap on week 2026-04-06; older class in Feb should never cause a 2nd streak chunk.
    makeClassRecord(uid, 'old-feb', '2026-02-10T15:00:00Z', { status: 'attended', classTime: '09:00' }),
  ];

  const env = mountMemberHistory({
    nowMs,
    collections: {
      classes: [],
      bookings: records.map(r => r.booking),
      waitlists: [],
      attendance: records.map(r => r.attendance),
      users: [{ id: uid, data: {} }],
      dailyMessages: [],
    },
  });

  env.app.navigateTo('history');
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  const html = env.historyHTML();
  assert.match(html, /<small>Racha<\/small><b>6 sem\.<\/b>/);
  // Only 1 month attendance query + 1 bounded 8-week streak chunk (stops once week 2026-04-06 is empty).
  const attGets = env.getQueries.filter(q => q.collection === 'attendance');
  assert.equal(attGets.length, 2);
});

test('early month with short streak performs 0 backfill reads and early-only month avoids false empty state', async () => {
  const uid = 'member-1';
  // Case 1: May 10 with only 1 class this week -> month & streak fully covered by 15-day live window.
  const r1 = [makeClassRecord(uid, 'may-09', '2026-05-09T15:00:00Z', { status: 'attended' })];
  const env1 = mountMemberHistory({
    nowMs: Date.parse('2026-05-10T18:00:00Z'),
    collections: { classes: [], bookings: r1.map(r => r.booking), waitlists: [], attendance: r1.map(r => r.attendance), users: [{ id: uid, data: {} }], dailyMessages: [] },
  });
  env1.app.navigateTo('history');
  await new Promise(r => setImmediate(r));
  assert.equal(env1.getQueries.length, 0);
  assert.match(env1.historyHTML(), /<small>Racha<\/small><b>1 sem\.<\/b>/);

  // Case 2: May 25 with classes only on May 2 and May 5 (none in last 14 days).
  const r2 = [
    makeClassRecord(uid, 'may-02', '2026-05-02T15:00:00Z', { status: 'attended' }),
    makeClassRecord(uid, 'may-05', '2026-05-05T15:00:00Z', { status: 'attended' }),
  ];
  const env2 = mountMemberHistory({
    nowMs: Date.parse('2026-05-25T18:00:00Z'),
    collections: { classes: [], bookings: r2.map(r => r.booking), waitlists: [], attendance: r2.map(r => r.attendance), users: [{ id: uid, data: {} }], dailyMessages: [] },
  });
  env2.app.navigateTo('history');
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  const html2 = env2.historyHTML();
  assert.doesNotMatch(html2, /Todavía no tienes clases terminadas/);
  assert.match(html2, /class="history-big"><b>2<\/b>/);
  assert.match(html2, /<small>Reservas<\/small><b>2<\/b>/);
  assert.match(html2, /No terminaste clases en los últimos 14 días/);

  // Detach resets historyBackfill cleanly.
  env2.detach();
  assert.equal(env2.state.historyBackfill.monthBookings.length, 0);
  assert.equal(env2.state.historyBackfill.key, '');
});
