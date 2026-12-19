// scripts/member-booking.test.cjs
// Verifies booking and cancellation transactions with in-memory Firestore fakes.
// Protects waitlist positions and cancellation results when reducing Firestore requests.
// RELEVANT FILES: scripts/member-booking-harness.cjs, functions/src/memberBooking.js, functions/index.js, functions/src/waitlistNotifications.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  HttpsError, load, withIndexMocks, firestoreFixture, statefulHarness,
} = require('./member-booking-harness.cjs');

const request = { auth: { uid: 'member', token: {} }, data: { classId: 'class' } };
const now = new Date('2026-12-15T12:00:00Z');
const startsLater = new Date('2026-12-15T15:00:00Z');
const startsSoon = new Date('2026-12-15T13:00:00Z');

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
  const fixture = firestoreFixture(documents, [], now);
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
  const { cancelBooking } = load('functions/index.js', withIndexMocks(fixture.mocks));
  const result = await cancelBooking(request);
  assert.equal(committed, true);
  assert.deepEqual({ ...result }, {
    success: true, becameBlacklisted: false, recordedLateStrike: false, resultingLateCount: 2,
  });
  assert.deepEqual(fixture.reads, Array.from({ length: 2 }, () => ['classes/class', 'bookings/class_member', 'users/member']));
  assert.deepEqual(fixture.writes[1], { type: 'delete', path: 'bookings/class_member' });
  assert.deepEqual({ ...fixture.writes[2].data }, { lastCancelAt: 'now' });
});

test('cancelBooking rejects past classes without mutating bookings, classes, or users', async () => {
  const documents = {
    'classes/past-class-1': { startAt: new Date('2026-12-08T12:00:00Z'), enrolledCount: 5 },
    'bookings/past-class-1_member-1': { classId: 'past-class-1', userId: 'member-1' },
    'users/member-1': { lateCancellations: 1 },
  };
  const fixture = firestoreFixture(documents, [], now);
  const { cancelBooking } = load('functions/index.js', withIndexMocks(fixture.mocks));
  await assert.rejects(
    cancelBooking({ auth: { uid: 'member-1', token: {} }, data: { classId: 'past-class-1' } }),
    err => err instanceof HttpsError
      && err.code === 'failed-precondition'
      && err.message === 'No puedes cancelar una clase que ya comenzó o finalizó.'
  );
  assert.equal(fixture.writes.length, 0);
  assert.ok(documents['bookings/past-class-1_member-1']);
  assert.equal(documents['classes/past-class-1'].enrolledCount, 5);
  assert.equal(documents['users/member-1'].lateCancellations, 1);
});

test('cancelBooking rejects classes at the exact start boundary (startAt === serverNow)', async () => {
  const documents = {
    'classes/now-class': { startAt: new Date('2026-12-15T12:00:00Z'), enrolledCount: 3 },
    'bookings/now-class_member': { classId: 'now-class', userId: 'member' },
    'users/member': { lateCancellations: 0 },
  };
  const fixture = firestoreFixture(documents, [], now);
  const { cancelBooking } = load('functions/index.js', withIndexMocks(fixture.mocks));
  await assert.rejects(
    cancelBooking({ auth: { uid: 'member', token: {} }, data: { classId: 'now-class' } }),
    err => err instanceof HttpsError && err.code === 'failed-precondition'
  );
  assert.equal(fixture.writes.length, 0);
});

test('cancelBooking fails closed when startAt is missing or unparseable on booking and class', async () => {
  for (const classDoc of [{ enrolledCount: 2 }, { startAt: 'not-a-date', enrolledCount: 2 }]) {
    const documents = {
      'classes/bad-class': classDoc,
      'bookings/bad-class_member': { classId: 'bad-class', userId: 'member', startAt: 'invalid' },
      'users/member': { lateCancellations: 0 },
    };
    const fixture = firestoreFixture(documents, [], now);
    const { cancelBooking } = load('functions/index.js', withIndexMocks(fixture.mocks));
    await assert.rejects(
      cancelBooking({ auth: { uid: 'member', token: {} }, data: { classId: 'bad-class' } }),
      err => err instanceof HttpsError && err.code === 'failed-precondition'
    );
    assert.equal(fixture.writes.length, 0);
  }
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

test('onBookingDelete and processWaitlistNotification do not promote waitlist for already-started classes', async () => {
  const pastStart = new Date(Date.now() - 60 * 1000);
  const h = statefulHarness({
    'classes/past': { name: 'TRX', startAt: pastStart, capacity: 4, enrolledCount: 3 },
    'users/w1': { fcmTokens: { t1: true } },
    'waitlists/past_w1': { classId: 'past', userId: 'w1', position: 1 },
  });
  await h.onBookingDelete({ data: { data: () => ({ classId: 'past', userId: 'u1' }) } });
  assert.equal(h.sent.length, 0);
  assert.equal(h.tasks.length, 0);
  assert.equal(h.docs['classes/past'].waitlistHoldUserId, undefined);
  assert.equal(h.docs['waitlists/past_w1'].notifiedAt, undefined);
});
