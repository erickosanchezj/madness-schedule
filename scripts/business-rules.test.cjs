// scripts/business-rules.test.cjs
// Checks business rules in Cloud Functions with in-memory Firebase fakes.
// Guards rules the owner decided on, so a refactor cannot silently change them.
// RELEVANT FILES: functions/index.js, functions/src/memberBooking.js, firestore.rules, scripts/async-hot-paths.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Runs a functions file with fake modules instead of the real Firebase SDK.
function load(file, mocks) {
  const filename = path.resolve(__dirname, '..', file);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Date, module, exports: module.exports, console: { log() {}, warn() {}, error() {} },
    require: name => {
      if (!(name in mocks)) throw new Error(`Unexpected dependency: ${name}`);
      return mocks[name];
    },
  }, { filename });
  return module.exports;
}

// Loads functions/index.js with a fake users collection and records every write.
function loadIndex(users) {
  const writes = [];
  const DELETE = { delete: true };
  const docs = users.map(u => ({ ref: { id: u.id }, data: () => u }));
  const db = {
    collection: () => ({ get: async () => ({ forEach: cb => docs.forEach(cb) }) }),
    batch: () => ({ set: (ref, fields) => writes.push({ id: ref.id, fields }), commit: async () => {} }),
  };
  const handlers = {};
  const mocks = {
    'firebase-admin': { initializeApp() {}, firestore: Object.assign(() => db, { FieldValue: { delete: () => DELETE } }) },
    'firebase-functions/v2/https': { onCall: (_o, h) => h, HttpsError: Error },
    // Capture scheduled handlers by their cron string so the test can run them directly.
    'firebase-functions/v2/scheduler': { onSchedule: (o, h) => { handlers[o.schedule] = h; return h; } },
    'firebase-admin/functions': { getFunctions: () => ({}) },
    './lib/pruneTokenInUsers': {}, './src/memberBooking': {}, './src/cancelClass': {},
  };
  for (const n of ['bookingReminders', 'totalPassReminders', 'waitlistNotifications', 'generateDailyClasses', 'userUnlockNotifications']) mocks[`./src/${n}`] = {};
  const exportsObj = load('functions/index.js', mocks);
  return { exportsObj, handlers, writes };
}

const USERS = [
  { id: 'blocked', lateCancellations: 3, blacklisted: true, blacklistedAt: 'x' },
  { id: 'two-strikes', lateCancellations: 2 },
  { id: 'clean', lateCancellations: 0 },
];

test('monthly reset clears strikes but keeps blacklisted members blocked', async () => {
  const { exportsObj, writes } = loadIndex(USERS);
  await exportsObj.automaticWhitelisting();
  // JSON round-trip: objects built inside the vm context have a different prototype.
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [{ id: 'two-strikes', fields: { lateCancellations: 0 } }]);
});

test('admin "reset all strikes" still unlocks blacklisted members (manual unlock)', async () => {
  const { exportsObj, writes } = loadIndex(USERS);
  const result = await exportsObj.resetAllStrikes({ auth: { token: { admin: true } }, rawRequest: { headers: {} } });
  assert.equal(result.updated, 2);
  const blocked = writes.find(w => w.id === 'blocked').fields;
  assert.equal(blocked.blacklisted, false);
  assert.equal(blocked.lateCancellations, 0);
});

// Loads functions/src/memberBooking.js with an in-memory user and open class.
function loadMemberBooking(userDoc, now = new Date('2026-12-15T12:00:00Z')) {
  const writes = [];
  const documents = {
    'classes/class-1': { startAt: new Date('2026-12-15T15:00:00Z'), capacity: 10, enrolledCount: 1 },
    ...(userDoc !== undefined ? { 'users/member-1': userDoc } : {}),
  };
  const ref = (col, id) => ({ id, path: `${col}/${id}` });
  const snap = (doc, data) => ({
    id: doc.id, ref: doc, exists: Boolean(data), data: () => data, get: k => data?.[k],
  });
  const tx = {
    getAll: async (...refs) => refs.map(d => snap(d, documents[d.path])),
    get: async () => ({ docs: [] }),
    set: (d, data) => writes.push({ type: 'set', path: d.path, data }),
    update: (d, data) => writes.push({ type: 'update', path: d.path, data }),
    delete: d => writes.push({ type: 'delete', path: d.path }),
  };
  const db = {
    collection: name => ({ doc: id => ref(name, id), where: () => ({}) }),
    runTransaction: handler => handler(tx),
  };
  const firestore = Object.assign(() => db, {
    Timestamp: class { static now() { return { toDate: () => now }; } },
    FieldValue: { serverTimestamp: () => 'now', increment: n => n, delete: () => 'removed' },
  });
  const mod = load('functions/src/memberBooking.js', {
    'firebase-admin': { initializeApp() {}, firestore },
    'firebase-functions/v2/https': { HttpsError },
  });
  return { ...mod, writes };
}

const BOOKING_REQ = { auth: { uid: 'member-1', token: { email: 'm@example.com' } }, data: { classId: 'class-1' } };

test('createBooking rejects unpaid monthly members and missing or invalid subscriptionType values', async () => {
  const now = new Date('2026-12-15T12:00:00Z');
  const pastGrace = new Date('2026-12-10T23:59:59Z');
  const blockedProfiles = [
    { subscriptionType: 'monthly', subscriptionStatus: 'unpaid', subscriptionGraceUntil: pastGrace },
    { subscriptionType: 'monthly', subscriptionStatus: 'unpaid' },
    { subscriptionStatus: 'unpaid', subscriptionGraceUntil: pastGrace },
    {},
    undefined,
    { subscriptionType: '', subscriptionStatus: 'unpaid' },
    { subscriptionType: 'free', subscriptionStatus: 'unpaid' },
    { subscriptionType: 123, subscriptionStatus: 'unpaid' },
    { subscriptionType: 'totalpass', totalPassVerified: false },
    { subscriptionType: 'totalpass', subscriptionStatus: 'paid' },
  ];

  for (const profile of blockedProfiles) {
    const { createBooking, writes } = loadMemberBooking(profile, now);
    await assert.rejects(
      () => createBooking(BOOKING_REQ),
      err => err.code === 'failed-precondition'
    );
    assert.equal(writes.length, 0);
  }
});

test('createBooking allows paid monthly, active grace, dropin, and verified totalpass members', async () => {
  const now = new Date('2026-12-15T12:00:00Z');
  const futureGrace = new Date('2026-12-20T00:00:00Z');
  const allowedProfiles = [
    { subscriptionType: 'monthly', subscriptionStatus: 'paid' },
    { subscriptionType: 'monthly', subscriptionStatus: 'unpaid', subscriptionGraceUntil: futureGrace },
    { subscriptionStatus: 'paid' },
    { subscriptionType: 'dropin' },
    { subscriptionType: 'totalpass', totalPassVerified: true },
  ];

  for (const profile of allowedProfiles) {
    const { createBooking, writes } = loadMemberBooking(profile, now);
    const result = await createBooking(BOOKING_REQ);
    assert.equal(result.ok, true);
    assert.equal(writes.length, 2);
  }
});

test('firestore.rules locks subscriptionType on create and blocks member writes to subscriptionType and subscriptionGraceUntil', () => {
  const rules = fs.readFileSync(path.resolve(__dirname, '../firestore.rules'), 'utf8');
  const allowlistMatch = rules.match(/affected\.hasOnly\(\[([\s\S]*?)\]\)/);
  assert.ok(allowlistMatch, 'member update allowlist must exist');
  assert.doesNotMatch(allowlistMatch[1], /'subscriptionType'/);
  assert.doesNotMatch(allowlistMatch[1], /'subscriptionGraceUntil'/);

  const denylistMatch = rules.match(/!request\.resource\.data\.diff\(resource\.data\)\.affectedKeys\(\)\.hasAny\(\[([\s\S]*?)\]\)/);
  assert.ok(denylistMatch, 'member update denylist must exist');
  assert.match(denylistMatch[1], /'subscriptionType'/);
  assert.match(denylistMatch[1], /'subscriptionGraceUntil'/);

  assert.match(
    rules,
    /allow create:[\s\S]*?\(!\('subscriptionType' in request\.resource\.data\) \|\| request\.resource\.data\.subscriptionType == 'monthly'\)/
  );
});

