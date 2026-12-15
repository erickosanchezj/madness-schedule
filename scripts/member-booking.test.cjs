// scripts/member-booking.test.cjs
// Verifies booking and cancellation transactions with in-memory Firestore fakes.
// Protects waitlist positions and cancellation results when reducing Firestore requests.
// RELEVANT FILES: functions/src/memberBooking.js, functions/index.js, scripts/async-hot-paths.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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
    'firebase-functions/v2/https': { onCall: (_opts, handler) => handler, HttpsError: Error },
  };
  return { db, tx, reads, writes, mocks };
}

test('an ordinary booking batches its reads and skips the class waitlist query', async () => {
  const fixture = firestoreFixture({ 'classes/class': { startAt: startsLater, capacity: 4, enrolledCount: 1 } });
  const { createBooking } = load('functions/src/memberBooking.js', fixture.mocks);
  assert.equal((await createBooking(request)).ok, true);
  assert.deepEqual(fixture.reads, [['classes/class', 'bookings/class_member', 'users/member', 'waitlists/class_member']]);
  assert.deepEqual(fixture.writes.map(write => write.path), ['bookings/class_member', 'classes/class']);
});

test('claiming a held spot still removes the entry and shifts only positions behind it', async () => {
  const fixture = firestoreFixture({
    'classes/class': {
      startAt: startsLater, capacity: 4, enrolledCount: 4,
      waitlistHoldUserId: 'member', waitlistHoldWaitlistId: 'class_member', waitlistHoldExpiresAt: startsSoon,
    },
    'waitlists/class_ahead': { position: 1 },
    'waitlists/class_member': { position: 2 },
    'waitlists/class_behind': { position: '3' },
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
