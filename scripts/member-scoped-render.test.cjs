// scripts/member-scoped-render.test.cjs
// Tests screen-scoped render dispatch, classDetails diffing, fallback agenda updates, and user-field scoping.
// Prevents redundant full-screen rebuilds without leaving fallback agenda views stale.
// RELEVANT FILES: scripts/member/state.js, scripts/member/listeners.js, scripts/member/screens/class-details.js, scripts/member/auth.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readMember = rel => fs.readFileSync(path.join(__dirname, 'member', rel), 'utf8');

function createHarness() {
  const callbacks = {}, intervals = new Map(), elements = new Map();
  let nextIntervalId = 1, rafQueue = [], renderCount = 0;

  const makeSnap = docs => ({
    docs: docs.map(d => ({ id: d.id, data: () => ({ ...d.data }) })),
    forEach(cb) { this.docs.forEach(cb); },
  });
  const db = {
    collection: name => {
      let holidayQuery = false;
      const query = {
        where: field => { if (name === 'dailyMessages' && field === 'endDate') holidayQuery = true; return query; }, orderBy: () => query, limit: () => query,
        doc: () => ({ onSnapshot: cb => { callbacks.users = cb; return () => {}; } }),
        onSnapshot: cb => { callbacks[holidayQuery ? 'holidayMessages' : name] = cb; return () => {}; },
      };
      return query;
    },
  };
  const getEl = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, style: {}, scrollTop: 0, innerHTML: '', dataset: {}, open: false,
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        contains: () => false, querySelector: () => null, querySelectorAll: () => [],
        focus() {}, showModal() { this.open = true; }, close() { this.open = false; },
      });
    }
    return elements.get(id);
  };

  const context = {
    Date, Intl, URLSearchParams, console: { log() {}, warn() {}, error() {} },
    location: { search: '' }, localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false }), setTimeout, clearTimeout,
    setInterval: fn => { const id = nextIntervalId++; intervals.set(id, fn); return id; },
    clearInterval: id => { intervals.delete(id); },
    requestAnimationFrame: cb => { rafQueue.push(cb); return rafQueue.length; },
    document: { getElementById: getEl, querySelector: () => null, body: { append() {} }, scrollingElement: { scrollTop: 0 } },
    window: { scrollTo() {} }, DOMPurify: { sanitize: s => String(s ?? '') }, db,
    render() { renderCount += 1; },
  };
  vm.runInNewContext(
    `${readMember('helpers.js')}\n${readMember('state.js')}\n${readMember('listeners.js')}\n` +
    `this.__state = () => state; this.__attach = attachAgendaListeners;\n`,
    context
  );

  const flushFrames = () => { while (rafQueue.length) rafQueue.splice(0).forEach(cb => cb()); };
  const tickIntervals = () => { for (const fn of [...intervals.values()]) fn(); };
  const emit = (col, payload) => {
    if (col === 'users') callbacks.users({ exists: true, data: () => ({ ...payload }) });
    else callbacks[col](makeSnap(payload));
    flushFrames();
  };

  context.__state().currentUser = { uid: 'u1' };
  context.__attach();
  emit('classes', [
    { id: 'cls-1', data: { name: 'TRX', enrolledCount: 4, capacity: 10 } },
    { id: 'cls-2', data: { name: 'Yoga', enrolledCount: 2, capacity: 10 } },
  ]);
  emit('bookings', [{ id: 'b-1', data: { classId: 'cls-1', className: 'TRX' } }]);
  emit('waitlists', [{ id: 'w-2', data: { classId: 'cls-2', position: 1 } }]);
  emit('attendance', [{ id: 'a-1', data: { classId: 'cls-old', status: 'attended' } }]);
  emit('users', {
    totalPass: false, subscriptionType: 'monthly', subscriptionStatus: 'paid',
    subscriptionGraceUntil: null, lateCancellations: 0, blacklisted: false,
  });
  emit('dailyMessages', [
    { id: 'm1', data: { isActive: true, message: 'Aviso 1' } },
    { id: 'm2', data: { isActive: true, message: 'Aviso 2' } },
  ]);
  renderCount = 0;

  return {
    state: context.__state(), emit, flushFrames, tickIntervals,
    getRenders: () => renderCount, resetRenders: () => { renderCount = 0; },
  };
}

test('attendance, waitlist, and dailyMessage snapshots and rotation ticks only render dependent screens', () => {
  const h = createHarness();
  h.state.selectedClassId = 'cls-1';

  for (const screen of ['agenda', 'classDetails', 'profile']) {
    h.state.currentScreen = screen;
    h.resetRenders();
    h.emit('attendance', [{ id: 'a-2', data: { classId: 'cls-new', status: 'attended' } }]);
    assert.equal(h.getRenders(), 0, `attendance should not render ${screen}`);
  }
  h.state.currentScreen = 'history';
  h.resetRenders();
  h.emit('attendance', [{ id: 'a-3', data: { classId: 'cls-new2', status: 'absent' } }]);
  assert.equal(h.getRenders(), 1);

  for (const screen of ['history', 'profile']) {
    h.state.currentScreen = screen;
    h.resetRenders();
    h.emit('waitlists', [{ id: 'w-9', data: { classId: 'cls-9', position: 2 } }]);
    assert.equal(h.getRenders(), 0, `waitlist should not render ${screen}`);
  }
  h.state.currentScreen = 'agenda';
  h.resetRenders();
  h.emit('waitlists', [{ id: 'w-9', data: { classId: 'cls-9', position: 1 } }]);
  assert.equal(h.getRenders(), 1);

  for (const screen of ['history', 'classDetails', 'profile']) {
    h.state.currentScreen = screen;
    h.resetRenders();
    h.tickIntervals();
    h.flushFrames();
    assert.equal(h.getRenders(), 0, `dailyMessage rotation should not render ${screen}`);
    h.emit('dailyMessages', [{ id: 'm3', data: { isActive: true, message: 'Aviso 3' } }]);
    assert.equal(h.getRenders(), 0, `dailyMessage snapshot should not render ${screen}`);
  }
  h.state.currentScreen = 'agenda';
  h.resetRenders();
  h.emit('dailyMessages', [
    { id: 'm1', data: { isActive: true, message: 'Aviso 1' } },
    { id: 'm2', data: { isActive: true, message: 'Aviso 2' } },
  ]);
  assert.equal(h.getRenders(), 1);
  h.resetRenders();
  h.tickIntervals();
  h.flushFrames();
  assert.equal(h.getRenders(), 1);
});

test('classDetails skips renders when snapshots only change unrelated classes, bookings, or waitlists', () => {
  const h = createHarness();
  h.state.currentScreen = 'classDetails';
  h.state.selectedClassId = 'cls-1';
  h.resetRenders();

  h.emit('classes', [
    { id: 'cls-1', data: { name: 'TRX', enrolledCount: 4, capacity: 10 } },
    { id: 'cls-2', data: { name: 'Yoga', enrolledCount: 9, capacity: 10 } },
  ]);
  assert.equal(h.getRenders(), 0);
  h.emit('classes', [
    { id: 'cls-1', data: { name: 'TRX', enrolledCount: 5, capacity: 10 } },
    { id: 'cls-2', data: { name: 'Yoga', enrolledCount: 9, capacity: 10 } },
  ]);
  assert.equal(h.getRenders(), 1);

  h.resetRenders();
  h.emit('bookings', [
    { id: 'b-1', data: { classId: 'cls-1', className: 'TRX' } },
    { id: 'b-2', data: { classId: 'cls-2', className: 'Yoga' } },
  ]);
  assert.equal(h.getRenders(), 0);
  h.emit('bookings', [{ id: 'b-2', data: { classId: 'cls-2', className: 'Yoga' } }]);
  assert.equal(h.getRenders(), 1);

  h.resetRenders();
  h.emit('waitlists', [{ id: 'w-2', data: { classId: 'cls-2', position: 3 } }]);
  assert.equal(h.getRenders(), 0);
  h.emit('waitlists', [
    { id: 'w-2', data: { classId: 'cls-2', position: 3 } },
    { id: 'w-1', data: { classId: 'cls-1', position: 1 } },
  ]);
  assert.equal(h.getRenders(), 1);
});

test('classDetails keeps agenda updates active when the selected class is missing and falls back to agenda', () => {
  const h = createHarness();
  h.state.currentScreen = 'classDetails';
  h.state.selectedClassId = 'cls-missing';
  h.resetRenders();

  h.emit('classes', [
    { id: 'cls-1', data: { name: 'TRX', enrolledCount: 4, capacity: 10 } },
    { id: 'cls-2', data: { name: 'Yoga', enrolledCount: 3, capacity: 8 } },
  ]);
  assert.equal(h.getRenders(), 1, 'classes snapshot should update fallback agenda');

  h.resetRenders();
  h.emit('bookings', [{ id: 'b-2', data: { classId: 'cls-2', className: 'Yoga' } }]);
  assert.equal(h.getRenders(), 1, 'bookings snapshot should update fallback agenda');

  h.resetRenders();
  h.emit('waitlists', [{ id: 'w-2', data: { classId: 'cls-2', position: 2 } }]);
  assert.equal(h.getRenders(), 1, 'waitlist snapshot should update fallback agenda');

  h.resetRenders();
  h.tickIntervals();
  h.flushFrames();
  assert.equal(h.getRenders(), 1, 'dailyMessage rotation should update fallback agenda');

  h.resetRenders();
  h.emit('attendance', [{ id: 'a-2', data: { classId: 'cls-2', status: 'attended' } }]);
  assert.equal(h.getRenders(), 0, 'attendance should still skip fallback agenda');
});

test('users/{uid} snapshots skip non-UI updates on all screens and scope UI field changes to dependent screens', () => {
  const h = createHarness();
  h.state.selectedClassId = 'cls-1';
  let userDoc = {
    totalPass: false, subscriptionType: 'monthly', subscriptionStatus: 'paid',
    subscriptionGraceUntil: null, lateCancellations: 0, blacklisted: false,
  };

  for (const screen of ['agenda', 'history', 'profile', 'classDetails']) {
    h.state.currentScreen = screen;
    h.resetRenders();
    h.emit('users', { ...userDoc, fcmTokens: { [screen]: true }, fcmUpdatedAt: new Date() });
    assert.equal(h.getRenders(), 0, `metadata-only user snapshot should not render ${screen}`);
  }

  for (const [screen, expected] of [['agenda', 0], ['classDetails', 0], ['history', 1], ['profile', 1]]) {
    h.state.currentScreen = screen;
    h.resetRenders();
    userDoc = { ...userDoc, totalPass: !userDoc.totalPass };
    h.emit('users', userDoc);
    assert.equal(h.getRenders(), expected, `totalPass on ${screen}`);
  }

  for (const [screen, expected, patch] of [
    ['agenda', 0, { subscriptionStatus: 'unpaid' }],
    ['history', 0, { subscriptionType: 'per_class' }],
    ['profile', 1, { subscriptionGraceUntil: new Date('2026-12-25T00:00:00Z') }],
    ['classDetails', 1, { subscriptionStatus: 'paid' }],
  ]) {
    h.state.currentScreen = screen;
    h.resetRenders();
    userDoc = { ...userDoc, ...patch };
    h.emit('users', userDoc);
    assert.equal(h.getRenders(), expected, `subscription field on ${screen}`);
  }

  for (const [screen, expected, patch] of [
    ['agenda', 0, { lateCancellations: 1 }],
    ['history', 0, { blacklisted: true }],
    ['classDetails', 0, { lateCancellations: 2 }],
    ['profile', 1, { blacklisted: false }],
  ]) {
    h.state.currentScreen = screen;
    h.resetRenders();
    userDoc = { ...userDoc, ...patch };
    h.emit('users', userDoc);
    assert.equal(h.getRenders(), expected, `strikes/blacklist on ${screen}`);
  }
});
