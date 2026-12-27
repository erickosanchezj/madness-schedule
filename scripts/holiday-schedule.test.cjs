// scripts/holiday-schedule.test.cjs
// Checks holiday schedules against a fake Firestore transaction.
// Protects bookings, date boundaries and holiday overrides from regressions.
// RELEVANT FILES: functions/src/holidaySchedule.js, scripts/admin/holiday-schedule.js, functions/src/generateDailyClasses.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function makeHandler() {
  const writes = [];
  let nextId = 0;
  const localDay = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  const weekday = new Date(`${localDay}T00:00:00Z`).getUTCDay();
  const classStart = new Date(`${localDay}T23:00:00-06:00`);
  const oldClass = { classDate: classStart.toISOString().slice(0, 10), time: '05:00', startAt: { toDate: () => classStart } };
  const doc = (collection, id, data) => ({ id, ref: { collection, id }, data: () => data });
  const collection = name => ({
    doc: id => ({ collection: name, id: id || `new-${++nextId}` }),
    where: () => ({ name, where() { return this; } })
  });
  const tx = {
    get: async query => ({ docs: query.name === 'classes' ? [doc('classes', 'old', oldClass)] :
      query.name === 'bookings' ? [doc('bookings', 'booking', {})] : [doc('waitlists', 'wait', {})] }),
    set: (ref, data) => writes.push({ type: 'set', ref, data }),
    delete: ref => writes.push({ type: 'delete', ref })
  };
  const db = { collection, runTransaction: callback => callback(tx) };
  const firestore = Object.assign(() => db, {
    Timestamp: { fromDate: date => ({ toDate: () => date }) },
    FieldValue: { serverTimestamp: () => 'now' }
  });
  const module = { exports: {} };
  class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
  const filename = path.resolve(__dirname, '../functions/src/holidaySchedule.js');
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, Date, Intl, Set, Number, Array, Object,
    require: name => name === 'firebase-admin' ? { firestore } : { HttpsError }
  }, { filename });
  return { handler: module.exports.saveHolidaySchedule, writes, localDay, weekday };
}

function request(localDay, weekday, removeExisting) {
  return { auth: { uid: 'admin', token: { admin: true } }, data: {
    start: localDay, end: localDay, removeExisting, message: 'Horario festivo',
    classes: [{ weekday, time: '23:00', name: 'Yoga', instructor: '', capacity: 15, duration: 60 }]
  } };
}

test('replacing classes removes their bookings and waitlist, including UTC rollover', async () => {
  const { handler, writes, localDay, weekday } = makeHandler();
  const result = await handler(request(localDay, weekday, true));
  assert.equal(result.created, 1);
  assert.equal(result.removed, 1);
  assert.equal(result.cancelled, 1);
  assert.deepEqual(writes.filter(w => w.type === 'delete').map(w => w.ref.collection).sort(), ['bookings', 'classes', 'waitlists']);
  assert.ok(writes.some(w => w.ref.id === `holiday_${localDay}`));
  assert.ok(writes.some(w => w.ref.collection === 'dailyMessages' && w.data.startDate === localDay && w.data.endDate === localDay));
});

test('keeping classes avoids a duplicate time and leaves bookings untouched', async () => {
  const { handler, writes, localDay, weekday } = makeHandler();
  const result = await handler(request(localDay, weekday, false));
  assert.equal(result.created, 0);
  assert.equal(result.removed, 0);
  assert.ok(writes.every(w => w.type !== 'delete'));
  assert.ok(writes.some(w => w.ref.id === `holiday_${localDay}`));
});

test('only admins can apply a holiday schedule', async () => {
  const { handler, writes, localDay, weekday } = makeHandler();
  const input = request(localDay, weekday, true);
  input.auth.token.admin = false;
  await assert.rejects(handler(input), error => error.code === 'permission-denied');
  assert.equal(writes.length, 0);
});

test('schedule banner follows the selected day and appears before the empty state', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../scripts/member/screens/agenda.js'), 'utf8');
  const state = { scheduleFilter: 'today', classes: [], errors: {}, loading: {}, holidayMessages: [
    { isActive: true, message: 'Nos vemos pronto', startDate: '2030-01-02', endDate: '2030-01-03' }
  ] };
  const dateHelper = { today: '2030-01-01', tomorrow: '2030-01-02' };
  const context = vm.createContext({ state, dateHelper, Date, MX_TZ: 'America/Mexico_City',
    DOMPurify: { sanitize: text => text }, isDailyMessageExpired: () => false });
  vm.runInContext(source, context);
  const render = () => vm.runInContext('agendaScheduleHTML(() => "error")', context);
  assert.doesNotMatch(render(), /Nos vemos pronto/);
  state.scheduleFilter = 'tomorrow';
  const tomorrow = render();
  assert.ok(tomorrow.indexOf('Nos vemos pronto') < tomorrow.indexOf('No hay más clases por mañana.'));
  dateHelper.tomorrow = '2030-01-03';
  assert.match(render(), /Nos vemos pronto/);
  dateHelper.tomorrow = '2030-01-04';
  assert.doesNotMatch(render(), /Nos vemos pronto/);
  state.holidayMessages[0].isActive = false;
  dateHelper.tomorrow = '2030-01-02';
  assert.doesNotMatch(render(), /Nos vemos pronto/);
});

test('holiday messages are not shown as general daily announcements', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../scripts/member/listeners.js'), 'utf8').split('function dayKeyForTimestamp')[0];
  const state = { dailyMessage: null };
  const context = vm.createContext({ state, readDismissedMessages: () => [],
    dismissKey: msg => msg.id, isDailyMessageExpired: () => false,
    stopDailyMessageRotation() {}, scheduleRenderFor() {}, startDailyMessageRotation() {} });
  vm.runInContext(source, context);
  context.fixture = [{ id: 'holiday', data: () => ({ isActive: true, message: 'Aviso', startDate: '2030-01-02', endDate: '2030-01-03' }) }];
  vm.runInContext('dailyMessageDocs = fixture; refreshVisibleDailyMessages()', context);
  assert.equal(state.dailyMessage, null);
});

test('weekly generator respects overrides saved while it is running', async () => {
  const filename = path.resolve(__dirname, '../functions/src/generateDailyClasses.js');
  const module = { exports: {} };
  const writes = [];
  const docs = Array.from({ length: 7 }, (_, day) => ({ id: String(day), data: () => ({ classes: [{ name: 'Yoga', time: '10:00' }] }) }));
  const db = {
    collection: name => name === 'schedule_template' ? {
      get: async () => ({ empty: false, forEach: cb => docs.forEach(cb) }), doc: id => ({ id })
    } : { doc: id => ({ id }), where: () => ({ get: async () => ({ docs: [] }) }) },
    runTransaction: callback => callback({ get: async () => ({ exists: true }), set: (...args) => writes.push(args) })
  };
  const firestore = Object.assign(() => db, {
    Timestamp: { fromDate: date => ({ toDate: () => date }) },
    FieldValue: { increment: value => value }
  });
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, console, require: name => {
      if (name === 'firebase-admin') return { firestore };
      if (name === 'firebase-functions/v2/scheduler') return { onSchedule: (_options, handler) => handler };
      if (name === '../lib/mapConcurrent') return { mapConcurrent: async (values, fn) => Promise.all(values.map(fn)) };
      throw new Error(name);
    }
  }, { filename });
  const result = await module.exports.generateDailyClasses();
  assert.equal(result.created, 0);
  assert.equal(writes.length, 0);
});
