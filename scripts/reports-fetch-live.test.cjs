// scripts/reports-fetch-live.test.cjs
// Unit tests for live snapshots, stale guards, class reconciliation, and cached filters.
// Verifies in-memory updates, reload race safety, and zero-query filter toggles.
// RELEVANT FILES: scripts/reports-fetch-harness.cjs, scripts/admin/reports-fetch.js, scripts/admin/listeners.js, scripts/admin/init.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, sampleCollections } = require('./reports-fetch-harness.cjs');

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

  // Stale Range A resolves late -> must be discarded
  h.resetCounters();
  attA.resolve([]);
  clsA.resolve([]);
  await reqA;

  assert.equal(h.AdminPanel.state.attendanceData.rangeKey, '2026-12-15__2026-12-16');
  assert.equal(h.chartCalls.length, 0, 'stale fetch must not re-render charts');

  // Start Range C, then leave Reportes before it resolves -> pending write aborted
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

test('reopening Reportes with cached same-range data preserves live snapshots received while reload is in flight', async () => {
  const h = createHarness({ collections: sampleCollections, initialTab: 'reportes', manualSnapshot: true });

  // First load populates attendanceData for 2026-12-14__2026-12-16 with 1 booking on 2026-12-15
  const att1 = h.deferNext('attendance');
  const cls1 = h.deferNext('classes');
  const req1 = h.AdminPanel.fetchAttendanceData();
  att1.resolve(sampleCollections.attendance);
  cls1.resolve(sampleCollections.classes);
  h.listeners[0].emit(sampleCollections.bookings);
  await req1;
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].booked, 1);

  // Leave Reportes (attendanceData remains cached for the same range), then reopen Reportes
  h.AdminPanel.showTab('semana');
  const att2 = h.deferNext('attendance');
  const cls2 = h.deferNext('classes');
  h.AdminPanel.showTab('reportes');
  const reopenedListener = h.listeners[1];

  // Initial snapshot has 1 booking; before attendance/classes resolve, a live mutation raises it to 2
  reopenedListener.emit(sampleCollections.bookings);
  reopenedListener.emit([
    ...sampleCollections.bookings,
    { id: 'b3', classId: 'c1', classDate: '2026-12-15', userId: 'u3', userName: 'Sol', price: 120 },
  ]);

  // Now deferred range reads finish -> must NOT revert booked count from 2 back to 1
  att2.resolve(sampleCollections.attendance);
  cls2.resolve(sampleCollections.classes);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].booked, 2);
  assert.equal(h.AdminPanel.state.attendanceData.bookingsByClass.c1.length, 2);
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

test('canceling a class while Reportes is open reconciles classesByDay so capacity and revenue target drop to 0', async () => {
  const h = createHarness({ collections: sampleCollections, initialTab: 'reportes', includeListeners: true, now: '2026-12-16T18:00:00Z' });

  // Start weekly classes listener (covers 2026-12-14..2026-12-20) and load Reportes
  h.AdminPanel.listenWeeklyClasses();
  await new Promise((r) => setTimeout(r, 10));
  await h.AdminPanel.fetchAttendanceData();

  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].totalCapacity, 10);
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].revenueTarget, 1200);
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].booked, 1);

  h.resetCounters();

  // Another admin cancels class c1: weekly classes snapshot removes c1, bookings snapshot removes b1
  const classesListener = h.listeners.find((l) => l.collection === 'classes');
  const rangeBookingsListener = h.listeners.find((l) => l.collection === 'bookings' && l.filters.some(([f]) => f === 'classDate'));
  classesListener.emit(sampleCollections.classes.filter((c) => c.id !== 'c1'));
  rangeBookingsListener.emit(sampleCollections.bookings.filter((b) => b.classId !== 'c1'));
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(
    h.queryLog.filter((q) => q.type === 'get').length,
    0,
    'class cancellation reconciliation must not trigger extra .get() queries'
  );
  assert.equal(h.AdminPanel.state.attendanceData.classesByDay['2026-12-15'].length, 0);
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].totalCapacity, 0);
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].revenueTarget, 0);
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].booked, 0);
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].utilizationRate, 0);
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

  const periodEl = h.elements.get('att-period');
  periodEl.value = 'weekly';
  periodEl.dispatchEvent('change');

  const classEl = h.elements.get('class-filter');
  classEl.value = 'HIIT';
  classEl.dispatchEvent('change');

  const instructorEl = h.elements.get('instructor-filter');
  instructorEl.value = 'Ana';
  instructorEl.dispatchEvent('change');

  assert.equal(h.queryLog.length, 0, '3 filter toggles must perform 0 Firestore queries');
  assert.equal(h.getSkeletonCalls(), 0, 'filter toggles must not swap DOM skeletons');
  assert.equal(h.AdminPanel.state.selectedPeriod, 'weekly');
  assert.equal(h.AdminPanel.state.selectedClassType, 'HIIT');
  assert.equal(h.AdminPanel.state.selectedInstructor, 'Ana');
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-15'].booked, 1);
  assert.equal(h.AdminPanel.state.attendanceData.report['2026-12-16'].booked, 0);
  assert.equal(h.chartCalls.length, 18, 'each of the 3 filter changes renders 6 charts once from cache');
});
