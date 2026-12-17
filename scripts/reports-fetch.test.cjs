// scripts/reports-fetch.test.cjs
// Unit tests for deferred polling, tab lifecycle, deduplication, and explicit refresh.
// Verifies zero background reads on hidden tabs and single fetch per range change.
// RELEVANT FILES: scripts/reports-fetch-harness.cjs, scripts/admin/reports-fetch.js, scripts/admin/tabs.js, scripts/admin/class-crud.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, sampleCollections } = require('./reports-fetch-harness.cjs');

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
