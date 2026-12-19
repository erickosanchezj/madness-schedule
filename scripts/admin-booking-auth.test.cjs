// scripts/admin-booking-auth.test.cjs
// Verifies admin booking notifications require Firebase Auth admin custom claims.
// Also guards static firestore.rules invariants for member profile self-updates.
// RELEVANT FILES: functions/src/bookingReminders.js, functions/lib/verifiedAdmins.js, firestore.rules
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadModule(relPath, mocks) {
  const filename = path.resolve(__dirname, '..', relPath);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module,
    exports: module.exports,
    console: { log() {}, warn() {}, error() {} },
    require: (name) => {
      if (!(name in mocks)) throw new Error(`Unexpected dependency: ${name}`);
      return mocks[name];
    },
  }, { filename });
  return module.exports;
}

function buildHarness(users, authRecords) {
  const userMap = new Map(users.map((u) => [u.id, u]));
  const sentPayloads = [];
  const notifications = [];
  const authCalls = [];

  const snapOf = (id) => {
    const data = userMap.get(id);
    return { id, exists: Boolean(data), ref: { id }, data: () => data, get: (k) => data?.[k] };
  };

  const db = {
    collection: (name) => ({
      doc: (id) => ({
        id,
        get: async () => (name === 'classes'
          ? { exists: true, data: () => ({ name: 'HIIT', classDate: '2026-12-20', time: '09:00' }), get: () => null }
          : snapOf(id)),
      }),
      where: (field, op, value) => ({
        get: async () => {
          const matched = name === 'users' && field === 'admin' && op === '==' && value === true
            ? users.filter((u) => u.admin === true)
            : [];
          const docs = matched.map((u) => snapOf(u.id));
          return { empty: docs.length === 0, docs, forEach: (cb) => docs.forEach(cb) };
        },
      }),
      add: async (record) => { notifications.push(record); },
    }),
    batch: () => ({ set() {}, commit: async () => {} }),
  };

  const admin = {
    auth: () => ({
      getUsers: async (identifiers) => {
        authCalls.push(identifiers.map((x) => x.uid));
        return {
          users: identifiers
            .map(({ uid }) => authRecords.get(uid))
            .filter(Boolean),
        };
      },
    }),
    firestore: Object.assign(() => db, {
      FieldValue: { delete: () => '<del>', serverTimestamp: () => 'ts' },
    }),
  };

  const verifiedAdminsLib = loadModule('functions/lib/verifiedAdmins.js', { 'firebase-admin': admin });
  const bookingMod = loadModule('functions/src/bookingReminders.js', {
    'firebase-functions/v2/firestore': { onDocumentCreated: (_o, h) => h },
    'firebase-functions/v2/tasks': { onTaskDispatched: (_o, h) => h },
    'firebase-admin': admin,
    'firebase-admin/functions': { getFunctions: () => ({ taskQueue: () => ({ enqueue: async () => ({}) }) }) },
    '../lib/pruneTokenInUsers': { pruneMultipleTokensInUsers: async () => ({ prunedDocs: 0 }) },
    '../lib/verifiedAdmins': verifiedAdminsLib,
    '../lib/fcmTokens': require('../functions/lib/fcmTokens'),
    '../lib/sendMulticast': {
      sendMulticast: async (payload) => {
        sentPayloads.push(JSON.parse(JSON.stringify(payload)));
        return { responses: payload.tokens.map(() => ({ success: true })), successCount: payload.tokens.length, failureCount: 0 };
      },
    },
  });

  return { bookingMod, sentPayloads, notifications, authCalls };
}

test('sendAdminBookingNotification ignores user docs with admin:true that lack Auth admin custom claim', async () => {
  const users = [
    { id: 'spoofed-member', admin: true, fcmTokens: { 'tok-spoofed': true } },
    { id: 'disabled-admin', admin: true, fcmTokens: { 'tok-disabled': true } },
    { id: 'ghost-admin', admin: true, fcmTokens: { 'tok-ghost': true } },
    { id: 'real-admin', admin: true, fcmTokens: { 'tok-real': { platform: 'iOS' } } },
  ];
  const authRecords = new Map([
    ['spoofed-member', { uid: 'spoofed-member', customClaims: {} }],
    ['disabled-admin', { uid: 'disabled-admin', disabled: true, customClaims: { admin: true } }],
    ['real-admin', { uid: 'real-admin', disabled: false, customClaims: { admin: true } }],
  ]);

  const { bookingMod, sentPayloads, notifications, authCalls } = buildHarness(users, authRecords);
  await bookingMod.onBookingCreate({
    params: { bookingId: 'b-101' },
    data: {
      data: () => ({ classId: 'c1', userId: 'member-1', userName: 'Ana' }),
      ref: { get: async () => ({ exists: true }), set: async () => {} },
    },
  });

  assert.equal(authCalls.length, 1);
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0].tokens, ['tok-real']);
  assert.equal(notifications.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(notifications[0].tokensUsed)), ['tok-real']);
});

test('sendAdminBookingNotification sends nothing when only unverified admin:true docs exist', async () => {
  const users = [
    { id: 'spoofed-member', admin: true, fcmTokens: { 'tok-spoofed': true } },
  ];
  const authRecords = new Map([
    ['spoofed-member', { uid: 'spoofed-member', customClaims: { admin: false } }],
  ]);

  const { bookingMod, sentPayloads, notifications } = buildHarness(users, authRecords);
  await bookingMod.onBookingCreate({
    params: { bookingId: 'b-102' },
    data: {
      data: () => ({ classId: 'c1', userId: 'member-1', userName: 'Luis' }),
      ref: { get: async () => ({ exists: true }), set: async () => {} },
    },
  });

  assert.equal(sentPayloads.length, 0);
  assert.equal(notifications.length, 0);
});

test('firestore.rules narrows member self-update allowlist and validates field types', () => {
  const rules = fs.readFileSync(path.resolve(__dirname, '../firestore.rules'), 'utf8');
  assert.doesNotMatch(rules, /changedKeys\(\)/);
  assert.match(rules, /hasOnly\(\[\s*'displayName',\s*'totalPass',\s*'fcmTokens',\s*'fcmUpdatedAt'\s*\]\)/);
  assert.match(rules, /displayName is string/);
  assert.match(rules, /totalPass is bool/);
  assert.match(rules, /fcmTokens is map/);
  assert.match(rules, /fcmUpdatedAt is timestamp/);
  assert.match(rules, /'email' in request\.resource\.data/);
  assert.match(rules, /'createdAt' in request\.resource\.data/);
});
