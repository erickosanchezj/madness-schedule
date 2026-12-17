// scripts/member-bounded-listeners.test.cjs
// Verifies member bookings, waitlists, and attendance listeners use 15-day bounds, limits, and composite indexes.
// Prevents unbounded historical Firestore reads from growing with member tenure while keeping the 14-day window intact.
// RELEVANT FILES: scripts/member/listeners.js, firestore.indexes.json, scripts/member/screens/history.js, scripts/member/screens/agenda.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DAY_MS = 24 * 60 * 60 * 1000;
const readMember = rel => fs.readFileSync(path.join(__dirname, 'member', rel), 'utf8');

function toComparable(value) {
  if (value && typeof value.toDate === 'function') return value.toDate().getTime();
  if (value instanceof Date || (value && typeof value.getTime === 'function')) return value.getTime();
  return value;
}

function compareValues(a, b) {
  const ca = toComparable(a);
  const cb = toComparable(b);
  if (ca < cb) return -1;
  if (ca > cb) return 1;
  return 0;
}

function createFakeFirestore(collections) {
  const queries = [];
  const makeQuery = (name, state) => ({
    where(field, op, value) {
      return makeQuery(name, { ...state, wheres: [...state.wheres, { field, op, value }] });
    },
    orderBy(field, direction = 'asc') {
      return makeQuery(name, { ...state, orderBys: [...state.orderBys, { field, direction }] });
    },
    limit(count) {
      return makeQuery(name, { ...state, limitCount: count });
    },
    doc(id) {
      return {
        onSnapshot(onNext, onError) {
          queries.push({ collection: name, docId: id, hasErrorCallback: typeof onError === 'function' });
          const raw = (collections[name] || []).find(item => item.id === id);
          onNext({ exists: Boolean(raw), data: () => (raw ? { ...raw.data } : {}) });
          return () => {};
        },
      };
    },
    onSnapshot(onNext, onError) {
      let docs = (collections[name] || []).slice();
      for (const { field, op, value } of state.wheres) {
        docs = docs.filter(doc => {
          if (!(field in doc.data) || doc.data[field] === undefined || doc.data[field] === null) return false;
          const cmp = compareValues(doc.data[field], value);
          if (op === '==') return cmp === 0;
          if (op === '>=') return cmp >= 0;
          throw new Error(`Unsupported operator in fake Firestore: ${op}`);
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
      if (typeof state.limitCount === 'number') {
        docs = docs.slice(0, state.limitCount);
      }
      const snapDocs = docs.map(doc => ({ id: doc.id, data: () => ({ ...doc.data }) }));
      const record = {
        collection: name,
        wheres: state.wheres,
        orderBys: state.orderBys,
        limitCount: state.limitCount,
        fetchedCount: snapDocs.length,
        hasErrorCallback: typeof onError === 'function',
        onError,
      };
      queries.push(record);
      onNext({ docs: snapDocs, forEach: cb => snapDocs.forEach(cb) });
      return () => {};
    },
  });

  return {
    queries,
    db: { collection: name => makeQuery(name, { wheres: [], orderBys: [], limitCount: null }) },
  };
}

function mountListeners({ nowMs, collections, uid = 'member-1' }) {
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }
  const { db, queries } = createFakeFirestore(collections);
  const errorsLogged = [];
  const makeEl = () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, focus() {} });
  const context = {
    Date: FakeDate, Intl, URLSearchParams,
    console: { log() {}, warn() {}, error: (...args) => errorsLogged.push(args) },
    location: { search: '' }, localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false }), setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval() {}, requestAnimationFrame: () => 1,
    document: { getElementById: () => makeEl(), querySelector: () => null },
    window: {}, db, render() {},
  };

  vm.runInNewContext(
    `${readMember('helpers.js')}\n${readMember('state.js')}\n${readMember('listeners.js')}\n` +
    `this.__getState = () => state;\n` +
    `this.__attach = attachAgendaListeners;\n` +
    `this.__detach = detachListeners;\n`,
    context
  );
  context.__getState().currentUser = { uid };
  context.__attach();
  return { queries, state: context.__getState(), errorsLogged, detach: context.__detach };
}

function buildTenureDataset(nowMs, tenureDays, uid = 'member-1') {
  const bookings = [];
  const waitlists = [];
  const attendance = [];

  // Two upcoming bookings within the next 2 days.
  for (let i = 1; i <= 2; i++) {
    const start = new Date(nowMs + i * 12 * 60 * 60 * 1000);
    bookings.push({
      id: `upcoming-${i}`,
      data: { userId: uid, classId: `cls-up-${i}`, className: 'TRX', startAt: { toDate: () => start } },
    });
  }

  // Historical records every 2 days over the member's tenure, plus noise from another user.
  for (let day = 2; day <= tenureDays; day += 2) {
    const dt = new Date(nowMs - day * DAY_MS);
    const ymd = dt.toISOString().slice(0, 10);
    bookings.push({
      id: `book-d${day}`,
      data: { userId: uid, classId: `cls-d${day}`, className: 'Yoga', startAt: { toDate: () => dt } },
    });
    attendance.push({
      id: `att-d${day}`,
      data: { userId: uid, classId: `cls-d${day}`, classDate: ymd, status: 'attended' },
    });
    if (day % 4 === 2) {
      waitlists.push({
        id: `wait-d${day}`,
        data: { userId: uid, classId: `cls-d${day}`, position: 1, createdAt: { toDate: () => dt } },
      });
    }
  }

  bookings.push({
    id: 'other-user-booking',
    data: { userId: 'member-other', classId: 'cls-other', startAt: new Date(nowMs - DAY_MS) },
  });

  return { classes: [], bookings, waitlists, attendance, users: [{ id: uid, data: {} }], dailyMessages: [] };
}

test('firestore.indexes.json declares all required member composite indexes', () => {
  const raw = fs.readFileSync(path.join(__dirname, '..', 'firestore.indexes.json'), 'utf8');
  const parsed = JSON.parse(raw);
  const byKey = new Map(
    parsed.indexes.map(idx => [
      `${idx.collectionGroup}:${idx.queryScope}:${idx.fields.map(f => `${f.fieldPath}:${f.order}`).join(',')}`,
      idx,
    ])
  );
  assert.ok(byKey.has('waitlists:COLLECTION:classId:ASCENDING,position:DESCENDING'));
  assert.ok(byKey.has('bookings:COLLECTION:userId:ASCENDING,startAt:DESCENDING'));
  assert.ok(byKey.has('waitlists:COLLECTION:userId:ASCENDING,createdAt:DESCENDING'));
  assert.ok(byKey.has('attendance:COLLECTION:userId:ASCENDING,classDate:DESCENDING'));
});

test('attachAgendaListeners applies 15-day bounds, orderBy, limits, and error callbacks', () => {
  const nowMs = Date.parse('2026-05-11T05:30:00Z'); // 23:30 America/Mexico_City on 2026-05-10
  const expectedCutoffMs = nowMs - 15 * DAY_MS;
  const expectedCutoffYMD = new Date(expectedCutoffMs).toISOString().slice(0, 10);

  const { queries, errorsLogged } = mountListeners({
    nowMs,
    collections: { classes: [], bookings: [], waitlists: [], attendance: [], users: [], dailyMessages: [] },
  });

  const bookingsQ = queries.find(q => q.collection === 'bookings');
  assert.equal(bookingsQ.wheres.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(bookingsQ.wheres[0])), { field: 'userId', op: '==', value: 'member-1' });
  assert.equal(bookingsQ.wheres[1].field, 'startAt');
  assert.equal(bookingsQ.wheres[1].op, '>=');
  assert.equal(bookingsQ.wheres[1].value.getTime(), expectedCutoffMs);
  assert.deepEqual(JSON.parse(JSON.stringify(bookingsQ.orderBys)), [{ field: 'startAt', direction: 'desc' }]);
  assert.equal(bookingsQ.limitCount, 100);
  assert.equal(bookingsQ.hasErrorCallback, true);

  const waitlistsQ = queries.find(q => q.collection === 'waitlists');
  assert.equal(waitlistsQ.wheres.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(waitlistsQ.wheres[0])), { field: 'userId', op: '==', value: 'member-1' });
  assert.equal(waitlistsQ.wheres[1].field, 'createdAt');
  assert.equal(waitlistsQ.wheres[1].op, '>=');
  assert.equal(waitlistsQ.wheres[1].value.getTime(), expectedCutoffMs);
  assert.deepEqual(JSON.parse(JSON.stringify(waitlistsQ.orderBys)), [{ field: 'createdAt', direction: 'desc' }]);
  assert.equal(waitlistsQ.limitCount, 50);
  assert.equal(waitlistsQ.hasErrorCallback, true);
  waitlistsQ.onError(new Error('waitlist permission'));
  assert.equal(errorsLogged.length, 1);

  const attendanceQ = queries.find(q => q.collection === 'attendance');
  assert.equal(attendanceQ.wheres.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(attendanceQ.wheres[0])), { field: 'userId', op: '==', value: 'member-1' });
  assert.deepEqual(JSON.parse(JSON.stringify(attendanceQ.wheres[1])), { field: 'classDate', op: '>=', value: expectedCutoffYMD });
  assert.deepEqual(JSON.parse(JSON.stringify(attendanceQ.orderBys)), [{ field: 'classDate', direction: 'desc' }]);
  assert.equal(attendanceQ.limitCount, 100);
  assert.equal(attendanceQ.hasErrorCallback, true);
});

test('15-day UTC cutoff keeps 14-day Mexico City boundary records and drops older records', () => {
  const nowMs = Date.parse('2026-05-11T05:30:00Z'); // 2026-05-10 23:30 America/Mexico_City
  const collections = {
    classes: [],
    bookings: [
      { id: 'in-progress', data: { userId: 'member-1', classId: 'c-live', startAt: new Date(nowMs - 30 * 60 * 1000) } },
      { id: 'edge-14d-mx', data: { userId: 'member-1', classId: 'c-14d', startAt: new Date(nowMs - 14.25 * DAY_MS) } },
      { id: 'old-16d', data: { userId: 'member-1', classId: 'c-16d', startAt: new Date(nowMs - 16 * DAY_MS) } },
    ],
    waitlists: [
      { id: 'w-14d', data: { userId: 'member-1', classId: 'c-w1', createdAt: new Date(nowMs - 14 * DAY_MS) } },
      { id: 'w-16d', data: { userId: 'member-1', classId: 'c-w2', createdAt: new Date(nowMs - 16 * DAY_MS) } },
    ],
    attendance: [
      { id: 'a-14d', data: { userId: 'member-1', classId: 'c-14d', classDate: '2026-04-26', status: 'attended' } },
      { id: 'a-16d', data: { userId: 'member-1', classId: 'c-16d', classDate: '2026-04-25', status: 'absent' } },
    ],
    users: [{ id: 'member-1', data: {} }],
    dailyMessages: [],
  };

  const { state } = mountListeners({ nowMs, collections });
  assert.deepEqual(state.myBookings.map(b => b.id), ['in-progress', 'edge-14d-mx']);
  assert.deepEqual(state.waitlistEntries.map(w => w.id), ['w-14d']);
  assert.deepEqual(JSON.parse(JSON.stringify(state.attendanceRecords)), { 'c-14d': { status: 'attended' } });
});

test('fetched document counts stay constant across 14-day, 6-month, 12-month, and 24-month tenures and respect limits', () => {
  const nowMs = Date.parse('2026-05-10T16:00:00Z');
  const tenures = [14, 180, 365, 730];
  const countsByTenure = tenures.map(days => {
    const { queries } = mountListeners({ nowMs, collections: buildTenureDataset(nowMs, days) });
    return {
      days,
      bookings: queries.find(q => q.collection === 'bookings').fetchedCount,
      waitlists: queries.find(q => q.collection === 'waitlists').fetchedCount,
      attendance: queries.find(q => q.collection === 'attendance').fetchedCount,
    };
  });

  const baseline = countsByTenure[0];
  assert.equal(baseline.bookings, 9);   // 2 upcoming + 7 past within 15 days
  assert.equal(baseline.waitlists, 4);  // days 2, 6, 10, 14
  assert.equal(baseline.attendance, 7); // days 2, 4, 6, 8, 10, 12, 14
  for (const row of countsByTenure.slice(1)) {
    assert.deepEqual(
      { bookings: row.bookings, waitlists: row.waitlists, attendance: row.attendance },
      { bookings: baseline.bookings, waitlists: baseline.waitlists, attendance: baseline.attendance }
    );
  }

  // Dense recent activity is still capped by explicit query limits (100, 50, 100).
  const dense = {
    classes: [],
    bookings: Array.from({ length: 130 }, (_, i) => ({
      id: `b-${i}`, data: { userId: 'member-1', classId: `c-${i}`, startAt: new Date(nowMs - i * 60000) },
    })),
    waitlists: Array.from({ length: 75 }, (_, i) => ({
      id: `w-${i}`, data: { userId: 'member-1', classId: `c-${i}`, createdAt: new Date(nowMs - i * 60000) },
    })),
    attendance: Array.from({ length: 120 }, (_, i) => ({
      id: `a-${i}`, data: { userId: 'member-1', classId: `c-${i}`, classDate: '2026-05-09', status: 'attended' },
    })),
    users: [{ id: 'member-1', data: {} }],
    dailyMessages: [],
  };
  const denseRun = mountListeners({ nowMs, collections: dense });
  assert.equal(denseRun.queries.find(q => q.collection === 'bookings').fetchedCount, 100);
  assert.equal(denseRun.queries.find(q => q.collection === 'waitlists').fetchedCount, 50);
  assert.equal(denseRun.queries.find(q => q.collection === 'attendance').fetchedCount, 100);
});
