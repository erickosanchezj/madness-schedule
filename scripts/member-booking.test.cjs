// scripts/member-booking.test.cjs
// Verifies booking and cancellation transactions with in-memory Firestore fakes.
// Protects waitlist positions and cancellation results when reducing Firestore requests.
// RELEVANT FILES: functions/src/memberBooking.js, functions/index.js, scripts/async-hot-paths.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const request = { auth: { uid: 'member', token: {} }, data: { classId: 'class' } };
const now = new Date('2026-12-15T12:00:00Z');
const startsLater = new Date('2026-12-15T15:00:00Z');
const startsSoon = new Date('2026-12-15T13:00:00Z');

function load(file, mocks) {
  const filename = path.resolve(__dirname, '..', file);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Date, module, exports: module.exports,
    require: name => {
      assert.ok(name in mocks, `Unexpected dependency: ${name}`);
      return mocks[name];
    },
  }, { filename });
  return module.exports;
}

function firestoreFixture(documents, waiters = []) {
  const reads = [];
  const writes = [];
  const ref = (collection, id) => ({ id, path: `${collection}/${id}` });
  const snap = (doc, data) => ({
    id: doc.id, ref: doc, exists: Boolean(data), data: () => data, get: key => data?.[key],
  });
  const tx = {
    getAll: async (...refs) => {
      assert.equal(writes.length, 0);
      reads.push(refs.map(doc => doc.path));
      return refs.map(doc => snap(doc, documents[doc.path]));
    },
    get: async query => {
      assert.equal(writes.length, 0, 'queue must be read before transaction writes');
      reads.push(query);
      return { docs: waiters.map(id => snap(ref('waitlists', id), documents[`waitlists/${id}`])) };
    },
    set: (doc, data, options) => writes.push({ type: 'set', path: doc.path, data, options }),
    update: (doc, data) => writes.push({ type: 'update', path: doc.path, data }),
    delete: doc => writes.push({ type: 'delete', path: doc.path }),
  };
  const db = {
    collection: name => ({ doc: id => ref(name, id), where: (...filter) => [name, ...filter] }),
    runTransaction: handler => handler(tx),
  };
  const firestore = Object.assign(() => db, {
    Timestamp: class { static now() { return { toDate: () => now }; } },
    FieldValue: { serverTimestamp: () => 'now', increment: n => n, delete: () => 'removed' },
  });
  const mocks = {
    'firebase-admin': { initializeApp() {}, firestore },
    'firebase-functions/v2/https': { onCall: (_opts, handler) => handler, HttpsError },
  };
  return { db, tx, reads, writes, mocks };
}

test('an ordinary booking batches its reads and skips the class waitlist query', async () => {
  const fixture = firestoreFixture({ 'classes/class': { startAt: startsLater, capacity: 4, enrolledCount: 1 }, 'users/member': { subscriptionType: 'monthly', subscriptionStatus: 'paid' } });
  const { createBooking } = load('functions/src/memberBooking.js', fixture.mocks);
  assert.equal((await createBooking(request)).ok, true);
  assert.deepEqual(fixture.reads, [['classes/class', 'bookings/class_member', 'users/member', 'waitlists/class_member']]);
  assert.deepEqual(fixture.writes.map(write => write.path), ['bookings/class_member', 'classes/class']);
});

test('claiming a held spot still removes the entry and shifts only positions behind it', async () => {
  const fixture = firestoreFixture({
    'classes/class': {
      startAt: startsLater, capacity: 4, enrolledCount: 3,
      waitlistHoldUserId: 'member', waitlistHoldWaitlistId: 'class_member', waitlistHoldExpiresAt: startsSoon,
    },
    'waitlists/class_ahead': { position: 1 },
    'waitlists/class_member': { position: 2 },
    'waitlists/class_behind': { position: '3' },
    'users/member': { subscriptionType: 'monthly', subscriptionStatus: 'paid' },
  }, ['class_ahead', 'class_member', 'class_behind']);
  const { createBooking } = load('functions/src/memberBooking.js', fixture.mocks);
  assert.equal((await createBooking(request)).ok, true);
  assert.deepEqual(fixture.reads[1], ['waitlists', 'classId', '==', 'class']);
  assert.equal(fixture.writes[1].data.waitlistHoldUserId, 'removed');
  assert.deepEqual(fixture.writes[2], { type: 'delete', path: 'waitlists/class_member' });
  assert.equal(fixture.writes[3].path, 'waitlists/class_behind');
  assert.equal(fixture.writes[3].data.position, 2);
  assert.equal(fixture.writes.length, 4);
});

test('cancellation returns the committed strike result even after a retry with different data', async () => {
  const documents = {
    'classes/class': { startAt: startsSoon, enrolledCount: 2 },
    'bookings/class_member': { reminderTaskNames: ['regular'], totalPassTaskNames: ['totalpass'] },
    'users/member': { lateCancellations: 2 },
  };
  const fixture = firestoreFixture(documents);
  let committed = false;
  fixture.db.runTransaction = async handler => {
    const discarded = await handler(fixture.tx);
    assert.equal(discarded.becameBlacklisted, true);
    fixture.writes.length = 0;
    documents['classes/class'].startAt = startsLater;
    const result = await handler(fixture.tx);
    committed = true;
    return result;
  };
  const mocks = { ...fixture.mocks, 'firebase-functions/v2/scheduler': { onSchedule: () => {} } };
  for (const module of ['./lib/pruneTokenInUsers', './src/memberBooking', './src/cancelClass', './src/bookingReminders',
    './src/totalPassReminders', './src/waitlistNotifications', './src/generateDailyClasses', './src/userUnlockNotifications']) {
    mocks[module] = {};
  }
  const { cancelBooking } = load('functions/index.js', mocks);
  const result = await cancelBooking(request);
  assert.equal(committed, true);
  assert.deepEqual({ ...result }, {
    success: true, becameBlacklisted: false, recordedLateStrike: false, resultingLateCount: 2,
  });
  assert.deepEqual(fixture.reads, Array.from({ length: 2 }, () => ['classes/class', 'bookings/class_member', 'users/member']));
  assert.deepEqual(fixture.writes[1], { type: 'delete', path: 'bookings/class_member' });
  assert.deepEqual({ ...fixture.writes[2].data }, { lastCancelAt: 'now' });
});

test('createBooking rejects a hold owner when the class is already at capacity', async () => {
  const fixture = firestoreFixture({
    'classes/class': {
      startAt: startsLater, capacity: 4, enrolledCount: 4,
      waitlistHoldUserId: 'member', waitlistHoldWaitlistId: 'class_member', waitlistHoldExpiresAt: startsSoon,
    },
    'waitlists/class_member': { position: 1 },
    'users/member': { subscriptionType: 'monthly', subscriptionStatus: 'paid' },
  });
  const { createBooking } = load('functions/src/memberBooking.js', fixture.mocks);
  await assert.rejects(createBooking(request), /La clase está llena/);
  assert.equal(fixture.writes.length, 0);
});

function statefulHarness(initialDocs) {
  const docs = Object.fromEntries(Object.entries(initialDocs).map(([k, v]) => [k, { ...v }]));
  const sent = [], tasks = [], DELETE = Symbol('delete');
  const applyFields = (target, data) => {
    for (const [k, v] of Object.entries(data || {})) {
      if (v === DELETE) delete target[k];
      else if (v && typeof v === 'object' && '__inc' in v) target[k] = Number(target[k] || 0) + v.__inc;
      else target[k] = v;
    }
  };
  const makeRef = (col, id) => {
    const docPath = `${col}/${id}`;
    return {
      id, path: docPath,
      get: async () => makeSnap(col, id),
      set: async (data, opts) => { if (!opts?.merge || !docs[docPath]) docs[docPath] = {}; applyFields(docs[docPath], data); },
      update: async data => applyFields(docs[docPath], data),
      delete: async () => { delete docs[docPath]; },
    };
  };
  const makeSnap = (col, id) => {
    const data = docs[`${col}/${id}`];
    return { id, ref: makeRef(col, id), exists: Boolean(data), data: () => (data ? { ...data } : undefined), get: k => data?.[k] };
  };
  const makeQuery = (col, filters = [], orderField = null, max = null) => ({
    where: (f, op, val) => makeQuery(col, [...filters, [f, op, val]], orderField, max),
    orderBy: f => makeQuery(col, filters, f, max),
    limit: n => makeQuery(col, filters, orderField, n),
    get: async () => {
      let entries = Object.entries(docs)
        .filter(([p]) => p.startsWith(`${col}/`)).map(([p, d]) => ({ id: p.slice(col.length + 1), data: d }))
        .filter(({ data }) => filters.every(([f, op, val]) => (op === '==' ? data[f] === val : op === '>' ? data[f] > val : false)));
      if (orderField) entries.sort((a, b) => (a.data[orderField] ?? 0) - (b.data[orderField] ?? 0));
      const snaps = (max != null ? entries.slice(0, max) : entries).map(e => makeSnap(col, e.id));
      return { empty: snaps.length === 0, docs: snaps, forEach: cb => snaps.forEach(cb) };
    },
  });
  const db = {
    collection: col => ({
      doc: id => makeRef(col, id),
      add: async data => { const id = `auto_${Object.keys(docs).length}`; docs[`${col}/${id}`] = { ...data }; return makeRef(col, id); },
      where: (f, op, val) => makeQuery(col, [[f, op, val]]),
    }),
    batch: () => { const ops = []; return { update: (ref, data) => ops.push(() => ref.update(data)), commit: async () => { for (const op of ops) await op(); } }; },
    runTransaction: async handler => {
      const ops = [];
      const tx = {
        getAll: (...refs) => Promise.all(refs.map(r => r.get())), get: q => q.get(),
        set: (r, d, o) => ops.push(() => r.set(d, o)), update: (r, d) => ops.push(() => r.update(d)), delete: r => ops.push(() => r.delete()),
      };
      const result = await handler(tx);
      for (const op of ops) await op();
      return result;
    },
  };
  const Timestamp = class {
    constructor(ms) { this._ms = ms; }
    toDate() { return new Date(this._ms); }
    static now() { return new Timestamp(Date.now()); }
    static fromMillis(ms) { return new Timestamp(ms); }
  };
  const baseMocks = {
    'firebase-admin': { initializeApp() {}, firestore: Object.assign(() => db, {
      Timestamp, FieldValue: { serverTimestamp: () => 'now', increment: n => ({ __inc: n }), delete: () => DELETE },
    }) },
    'firebase-admin/functions': { getFunctions: () => ({ taskQueue: () => ({ enqueue: async data => tasks.push(data), delete: async () => {} }) }) },
    'firebase-functions/v2/https': { onCall: (_o, h) => h, HttpsError },
    'firebase-functions/v2/firestore': { onDocumentDeleted: (_o, h) => h },
    'firebase-functions/v2/tasks': { onTaskDispatched: (_o, h) => h },
    'firebase-functions/v2/scheduler': { onSchedule: () => {} },
    '../lib/pruneTokenInUsers': { pruneMultipleTokensInUsers: async () => {} },
    '../lib/sendMulticast': { sendMulticast: async msg => { sent.push(msg); return { responses: msg.tokens.map(() => ({ success: true })), successCount: msg.tokens.length, failureCount: 0 }; } },
  };
  const indexMocks = { ...baseMocks };
  for (const m of ['./lib/pruneTokenInUsers', './src/memberBooking', './src/cancelClass', './src/bookingReminders',
    './src/totalPassReminders', './src/waitlistNotifications', './src/generateDailyClasses', './src/userUnlockNotifications']) {
    indexMocks[m] = {};
  }
  return {
    docs, sent, tasks,
    ...load('functions/src/memberBooking.js', baseMocks),
    ...load('functions/src/waitlistNotifications.js', baseMocks),
    cancelBooking: load('functions/index.js', indexMocks).cancelBooking,
  };
}

test('cancelBooking -> onBookingDelete -> createBooking -> onWaitlistExpiration stops on a full 4-seat class', async () => {
  const futureStart = new Date(Date.now() + 4 * 60 * 60 * 1000);
  const h = statefulHarness({
    'classes/c1': { name: 'TRX', startAt: futureStart, capacity: 4, enrolledCount: 4 },
    'bookings/c1_u1': { classId: 'c1', userId: 'u1' }, 'bookings/c1_u2': { classId: 'c1', userId: 'u2' },
    'bookings/c1_u3': { classId: 'c1', userId: 'u3' }, 'bookings/c1_u4': { classId: 'c1', userId: 'u4' },
    'users/u1': {}, 'users/w1': { fcmTokens: { t1: true }, subscriptionType: 'monthly', subscriptionStatus: 'paid' },
    'users/w2': { fcmTokens: { t2: true }, subscriptionType: 'monthly', subscriptionStatus: 'paid' },
    'waitlists/c1_w1': { classId: 'c1', userId: 'w1', position: 1 },
    'waitlists/c1_w2': { classId: 'c1', userId: 'w2', position: 2 },
  });
  await h.cancelBooking({ auth: { uid: 'u1', token: {} }, data: { classId: 'c1' } });
  assert.equal(h.docs['classes/c1'].enrolledCount, 3);
  await h.onBookingDelete({ data: { data: () => ({ classId: 'c1', userId: 'u1' }) } });
  assert.equal(h.docs['classes/c1'].waitlistHoldUserId, 'w1');
  assert.equal(h.sent.length, 1);
  assert.equal(h.tasks.length, 1);
  await h.createBooking({ auth: { uid: 'w1', token: {} }, data: { classId: 'c1' } });
  assert.equal(h.docs['classes/c1'].enrolledCount, 4);
  assert.equal(h.docs['classes/c1'].waitlistHoldUserId, undefined);
  await h.onWaitlistExpiration({ data: h.tasks[0] });
  assert.equal(h.sent.length, 1);
  assert.equal(h.tasks.length, 1);
  assert.equal(h.docs['classes/c1'].waitlistHoldUserId, undefined);
  assert.equal(Object.keys(h.docs).filter(k => k.startsWith('bookings/')).length, 4);
  await assert.rejects(h.createBooking({ auth: { uid: 'w2', token: {} }, data: { classId: 'c1' } }), /La clase está llena/);
});

test('leaveWaitlist followed by onWaitlistExpiration still cascades on a 3/4 class', async () => {
  const futureHold = new Date(Date.now() + 5 * 60 * 1000);
  const h = statefulHarness({
    'classes/c1': {
      name: 'TRX', capacity: 4, enrolledCount: 3,
      waitlistHoldUserId: 'w1', waitlistHoldWaitlistId: 'c1_w1', waitlistHoldExpiresAt: futureHold,
    },
    'users/w1': { fcmTokens: { t1: true } }, 'users/w2': { fcmTokens: { t2: true } },
    'waitlists/c1_w1': { classId: 'c1', userId: 'w1', position: 1 },
    'waitlists/c1_w2': { classId: 'c1', userId: 'w2', position: 2 },
  });
  await h.leaveWaitlist({ auth: { uid: 'w1', token: {} }, data: { classId: 'c1' } });
  assert.equal(h.docs['waitlists/c1_w1'], undefined);
  assert.equal(h.docs['classes/c1'].waitlistHoldUserId, undefined);
  await h.onWaitlistExpiration({ data: { classId: 'c1', waitlistId: 'c1_w1' } });
  assert.equal(h.sent.length, 1);
  assert.deepEqual([...h.sent[0].tokens], ['t2']);
  assert.equal(h.docs['classes/c1'].waitlistHoldUserId, 'w2');
  assert.equal(h.docs['classes/c1'].waitlistHoldWaitlistId, 'c1_w2');
  assert.deepEqual({ ...h.tasks[0] }, { classId: 'c1', waitlistId: 'c1_w2' });
});

test('processWaitlistNotification skips a class with an active unexpired hold', async () => {
  const futureHold = new Date(Date.now() + 5 * 60 * 1000);
  const h = statefulHarness({
    'classes/c1': {
      name: 'TRX', capacity: 4, enrolledCount: 3,
      waitlistHoldUserId: 'w1', waitlistHoldWaitlistId: 'c1_w1', waitlistHoldExpiresAt: futureHold,
    },
    'users/w2': { fcmTokens: {} },
    'waitlists/c1_w2': { classId: 'c1', userId: 'w2', position: 2 },
  });
  await h.processWaitlistNotification({ id: 'c1_w2', classId: 'c1', userId: 'w2', position: 2 });
  assert.equal(h.sent.length, 0);
  assert.equal(h.tasks.length, 0);
  assert.ok(h.docs['waitlists/c1_w2']);
  assert.equal(h.docs['classes/c1'].waitlistHoldUserId, 'w1');
  assert.equal(h.docs['classes/c1'].waitlistHoldWaitlistId, 'c1_w1');
});
