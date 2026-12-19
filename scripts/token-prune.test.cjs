// scripts/token-prune.test.cjs
// Checks that invalid FCM tokens are really removed from user docs.
// Guards the nested-merge write and both stored token shapes (true and metadata object).
// RELEVANT FILES: functions/lib/pruneTokenInUsers.js, functions/src/bookingReminders.js, index.html
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class FakeFieldPath {
  constructor(...segments) { this.segments = segments; }
}

function makeFakeFirestore(users, { failOnCommit = false } = {}) {
  const userMap = new Map(users.map(u => [u.id, u]));
  const writes = [];
  const queries = [];
  const docReads = [];
  let commits = 0;
  const DELETE = '<delete>';

  const snapOf = id => {
    const u = userMap.get(id);
    return { id, exists: Boolean(u), ref: { id }, data: () => u, get: k => u?.[k] };
  };

  const db = {
    collection: name => ({
      // Regression guard: token pruning must NEVER scan the entire users collection.
      get: async () => {
        if (name === 'users') throw new Error('FORBIDDEN: full users collection scan');
        return { empty: true, docs: [] };
      },
      doc: id => ({
        id,
        get: async () => { if (name === 'users') docReads.push(id); return snapOf(id); },
        set: async () => {},
      }),
      where: (field, op, value) => {
        const exec = (selected) => {
          queries.push({ collection: name, field, op, value, selected });
          let matched = [];
          if (name === 'users' && field instanceof FakeFieldPath && field.segments[0] === 'fcmTokens') {
            const token = field.segments[1];
            matched = users.filter(u => op === '!=' && value === null ? u.fcmTokens?.[token] != null : false);
          } else if (name === 'users' && field === 'admin' && op === '==' && value === true) {
            matched = users.filter(u => u.admin === true);
          }
          const docs = matched.map(u => snapOf(u.id));
          return { empty: !docs.length, docs, forEach: cb => docs.forEach(cb) };
        };
        return {
          select: (...fields) => ({ get: async () => exec(fields) }),
          get: async () => exec(null),
        };
      },
      add: async () => {},
    }),
    batch: () => ({
      set: (ref, data, opts) => writes.push({
        id: ref.id,
        data: JSON.parse(JSON.stringify(data)),
        opts: opts ? JSON.parse(JSON.stringify(opts)) : opts,
      }),
      delete: () => {},
      commit: async () => {
        if (failOnCommit) throw new Error('batch commit failed');
        commits += 1;
      },
    }),
  };

  const admin = {
    auth: () => ({ getUsers: async (ids) => ({ users: ids.map(({ uid }) => ({ uid, customClaims: userMap.get(uid)?.admin === true ? { admin: true } : {} })) }) }),
    firestore: Object.assign(() => db, {
      FieldPath: FakeFieldPath,
      FieldValue: { delete: () => DELETE, serverTimestamp: () => 'now' },
      Timestamp: { fromMillis: n => n, fromDate: d => ({ toDate: () => d }), now: () => ({ toDate: () => new Date() }) },
    }),
  };

  return { db, admin, writes, queries, docReads, snapOf, DELETE, getCommits: () => commits };
}

function loadModule(relPath, mocks) {
  const filename = path.resolve(__dirname, '..', relPath);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, console: { log() {}, warn() {}, error() {} },
    require: name => {
      if (!(name in mocks)) throw new Error(`Unexpected dependency: ${name}`);
      return mocks[name];
    },
  }, { filename });
  return module.exports;
}

// Loads the helper with a fake firebase-admin that records queries, reads, and batch writes.
function loadPrune(users, opts) {
  const fake = makeFakeFirestore(users, opts);
  const helper = loadModule('functions/lib/pruneTokenInUsers.js', { 'firebase-admin': fake.admin });
  return { ...helper, ...fake };
}

const USERS = [
  { id: 'old-shape', fcmTokens: { 'bad:1': true, keep: true } },
  { id: 'new-shape', fcmTokens: { 'bad:1': { userAgent: 'iPhone' }, 'bad:2': { userAgent: 'Web' } } },
  { id: 'other', fcmTokens: { keep: { userAgent: 'Android' } } },
];

test('single-token prune removes the token in both stored shapes, as a nested merge', async () => {
  const { pruneTokenInUsers, writes, queries, docReads, DELETE } = loadPrune(USERS);
  const result = await pruneTokenInUsers('bad:1');
  assert.equal(result.prunedDocs, 2);
  assert.equal(docReads.length, 0);
  assert.equal(queries.length, 1);
  assert.ok(queries[0].field instanceof FakeFieldPath);
  assert.deepEqual(queries[0].field.segments, ['fcmTokens', 'bad:1']);
  assert.deepEqual(queries[0].selected, []); // .select() fetches doc refs only
  assert.deepEqual(writes.map(w => w.id), ['old-shape', 'new-shape']);
  // A dotted key ("fcmTokens.bad:1") would be a literal field with set+merge; it must be nested.
  for (const w of writes) {
    assert.deepEqual(w.data, { fcmTokens: { 'bad:1': DELETE } });
    assert.equal(w.opts.merge, true);
  }
});

test('multi-token prune leaves users without bad tokens untouched and merges per doc', async () => {
  const { pruneMultipleTokensInUsers, writes, queries, DELETE } = loadPrune(USERS);
  assert.equal((await pruneMultipleTokensInUsers(['nope'])).prunedDocs, 0);
  assert.equal(writes.length, 0);
  const res = await pruneMultipleTokensInUsers(['bad:1', 'bad:2']);
  assert.equal(res.prunedDocs, 2);
  assert.equal(queries.length, 3);
  const newShapeWrite = writes.find(w => w.id === 'new-shape');
  assert.deepEqual(newShapeWrite.data, { fcmTokens: { 'bad:1': DELETE, 'bad:2': DELETE } });
});

test('targeted pruning with userSnaps and tokensByUser performs 0 reads and chunks 500 writes', async () => {
  const { pruneMultipleTokensInUsers, writes, queries, docReads, snapOf, DELETE } = loadPrune(USERS);
  const res = await pruneMultipleTokensInUsers(['bad:1'], { userSnaps: [snapOf('old-shape'), snapOf('other')] });
  assert.equal(res.prunedDocs, 1);
  assert.equal(queries.length, 0);
  assert.equal(docReads.length, 0);
  assert.deepEqual(writes, [{ id: 'old-shape', data: { fcmTokens: { 'bad:1': DELETE } }, opts: { merge: true } }]);

  // 501 targeted users must commit in 2 batches (500 + 1) with 0 reads.
  const many = loadPrune([]);
  const tokensByUser = new Map(Array.from({ length: 501 }, (_, i) => [`u${i}`, [`t${i}`]]));
  const chunkRes = await many.pruneMultipleTokensInUsers([], { tokensByUser });
  assert.equal(chunkRes.prunedDocs, 501);
  assert.equal(many.getCommits(), 2);
  assert.equal(many.docReads.length, 0);
  assert.equal(many.queries.length, 0);

  // Batch commit failure returns { prunedDocs: 0, error } instead of throwing.
  const failing = loadPrune(USERS, { failOnCommit: true });
  const errRes = await failing.pruneMultipleTokensInUsers(['bad:1'], { tokensByUser: { 'old-shape': ['bad:1'] } });
  assert.equal(errRes.prunedDocs, 0);
  assert.match(errRes.error, /batch commit failed/);
});

test('targeted userId reads once and never creates ghost docs for missing or non-matching users', async () => {
  const { pruneTokenInUsers, writes, queries, docReads, DELETE } = loadPrune(USERS);
  assert.equal((await pruneTokenInUsers('bad:1', { userId: 'old-shape' })).prunedDocs, 1);
  assert.deepEqual(docReads, ['old-shape']);
  assert.equal(queries.length, 0);
  assert.deepEqual(writes[0].data, { fcmTokens: { 'bad:1': DELETE } });

  // Missing user or user without that token: 1 read, 0 writes.
  assert.equal((await pruneTokenInUsers('bad:1', { userId: 'ghost' })).prunedDocs, 0);
  assert.equal((await pruneTokenInUsers('bad:1', { userId: 'other' })).prunedDocs, 0);
  assert.equal(writes.length, 1);
  assert.deepEqual(docReads, ['old-shape', 'ghost', 'other']);
});

test('all five notification triggers prune with 0 extra users reads and target only affected docs', async () => {
  const badRes = (tokens) => ({
    responses: tokens.map(t => t.startsWith('bad')
      ? { success: false, error: { code: 'messaging/registration-token-not-registered' } }
      : { success: true }),
    successCount: tokens.filter(t => !t.startsWith('bad')).length,
    failureCount: tokens.filter(t => t.startsWith('bad')).length,
  });

  // 1) sendAdminBookingNotification (via onBookingCreate): multi-admin token mapping, 0 extra reads.
  const admins = [
    { id: 'admin-1', admin: true, fcmTokens: { 'bad-a1': true, 'ok-a1': { platform: 'iOS' } } },
    { id: 'admin-2', admin: true, fcmTokens: { 'ok-a2': true } },
    { id: 'member-1', fcmTokens: { 'bad-a1': true } },
  ];
  const fake = makeFakeFirestore(admins);
  const pruneLib = loadModule('functions/lib/pruneTokenInUsers.js', { 'firebase-admin': fake.admin });
  const verifiedAdminsLib = loadModule('functions/lib/verifiedAdmins.js', { 'firebase-admin': fake.admin });
  const bookingMod = loadModule('functions/src/bookingReminders.js', {
    'firebase-functions/v2/firestore': { onDocumentCreated: (_o, h) => h },
    'firebase-functions/v2/tasks': { onTaskDispatched: (_o, h) => h },
    'firebase-admin': fake.admin,
    'firebase-admin/functions': { getFunctions: () => ({ taskQueue: () => ({ enqueue: async () => ({}) }) }) },
    '../lib/pruneTokenInUsers': pruneLib,
    '../lib/verifiedAdmins': verifiedAdminsLib,
    '../lib/fcmTokens': require('../functions/lib/fcmTokens'),
    '../lib/sendMulticast': { sendMulticast: async ({ tokens }) => badRes(tokens) },
  });
  await bookingMod.onBookingCreate({
    params: { bookingId: 'b1' },
    data: { data: () => ({ classId: 'c1', userId: 'member-1' }), ref: { get: async () => ({ exists: true }), set: async () => {} } },
  });
  assert.equal(fake.queries.length, 1); // only the admin == true query; 0 prune reads
  assert.equal(fake.docReads.length, 0);
  assert.deepEqual(fake.writes.map(w => w.id), ['admin-1']);
  assert.deepEqual(fake.writes[0].data, { fcmTokens: { 'bad-a1': fake.DELETE } });

  // 2) sendBookingReminder, 3) sendTotalPassReminder, 4) onUserUnlockNotification, 5) processWaitlistNotification
  const member = { id: 'u1', displayName: 'Ana', fcmTokens: { 'bad-u1': { ua: 'x' }, 'ok-u1': true } };
  for (const [label, file, exportName, extraMocks, invoke] of [
    ['sendBookingReminder', 'functions/src/bookingReminders.js', 'sendBookingReminder', { '../lib/verifiedAdmins': {} },
      fn => fn({ data: { classId: 'c1', userId: 'u1', interval: 15 } })],
    ['sendTotalPassReminder', 'functions/src/totalPassReminders.js', 'sendTotalPassReminder', {},
      fn => fn({ data: { classId: 'c1', userId: 'u1', delayMinutes: 5 } })],
    ['onUserUnlockNotification', 'functions/src/userUnlockNotifications.js', 'onUserUnlockNotification', {},
      fn => fn({ params: { userId: 'u1' }, data: { before: { data: () => ({ blacklisted: true }) }, after: { data: () => ({ ...member, blacklisted: false }) } } })],
    ['processWaitlistNotification', 'functions/src/waitlistNotifications.js', 'processWaitlistNotification', {},
      fn => fn({ id: 'w1', classId: 'c1', userId: 'u1' })],
  ]) {
    const f = makeFakeFirestore([member]);
    const origCollection = f.db.collection;
    const futureStart = new Date(Date.now() + 60 * 60 * 1000);
    const classDoc = { name: 'TRX', startAt: futureStart, capacity: 4, enrolledCount: 3 };
    f.db.collection = name => name === 'bookings' || name === 'classes'
      ? { doc: id => ({ id, get: async () => ({ exists: true, data: () => classDoc, get: k => classDoc[k] }), set: async () => {} }) }
      : origCollection(name);
    const pLib = loadModule('functions/lib/pruneTokenInUsers.js', { 'firebase-admin': f.admin });
    const mod = loadModule(file, {
      'firebase-functions/v2/firestore': { onDocumentCreated: (_o, h) => h, onDocumentUpdated: (_o, h) => h, onDocumentDeleted: (_o, h) => h },
      'firebase-functions/v2/tasks': { onTaskDispatched: (_o, h) => h },
      'firebase-admin': f.admin,
      'firebase-admin/functions': { getFunctions: () => ({ taskQueue: () => ({ enqueue: async () => ({}) }) }) },
      '../lib/pruneTokenInUsers': pLib,
      '../lib/fcmTokens': require('../functions/lib/fcmTokens'),
      '../lib/sendMulticast': { sendMulticast: async ({ tokens }) => badRes(tokens) },
      ...extraMocks,
    });
    await invoke(mod[exportName]);
    const expectedReads = label === 'onUserUnlockNotification' ? 0 : 1; // 1 initial userSnap load, 0 extra prune reads
    assert.equal(f.docReads.length, expectedReads, `${label} should perform 0 extra user reads`);
    assert.equal(f.queries.length, 0, `${label} should perform 0 user queries`);
    assert.deepEqual(f.writes.map(w => w.id), ['u1'], `${label} should prune only u1`);
    assert.deepEqual(f.writes[0].data, { fcmTokens: { 'bad-u1': f.DELETE } });
  }
});

test('sendDirectNotification uses 1 doc read with userId, indexed fallback without, and admin panel sends userId', async () => {
  class HttpsError extends Error {
    constructor(code, message, details) { super(message); this.code = code; this.details = details; }
  }
  const loadDirect = (users) => {
    const f = makeFakeFirestore(users);
    f.admin.initializeApp = () => {};
    f.admin.messaging = () => ({ send: async () => { throw { code: 'messaging/registration-token-not-registered' }; } });
    const pLib = loadModule('functions/lib/pruneTokenInUsers.js', { 'firebase-admin': f.admin });
    const stub = {};
    const mod = loadModule('functions/index.js', {
      'firebase-admin': f.admin,
      'firebase-functions/v2/https': { onCall: (_o, h) => h, HttpsError },
      'firebase-functions/v2/scheduler': { onSchedule: () => {} },
      './lib/pruneTokenInUsers': pLib,
      './src/memberBooking': stub, './src/cancelClass': stub, './src/bookingReminders': stub,
      './src/totalPassReminders': stub, './src/waitlistNotifications': stub,
      './src/generateDailyClasses': stub, './src/userUnlockNotifications': stub,
    });
    return { sendDirectNotification: mod.sendDirectNotification, ...f };
  };

  // With userId: 1 doc read, 0 queries, nested merge write.
  const withUid = loadDirect(USERS);
  await assert.rejects(
    withUid.sendDirectNotification({ auth: { token: { admin: true } }, data: { token: 'bad:1', title: 'T', body: 'B', userId: 'old-shape' } }),
    err => err.code === 'failed-precondition' && err.details.prunedDocs === 1
  );
  assert.deepEqual(withUid.docReads, ['old-shape']);
  assert.equal(withUid.queries.length, 0);
  assert.deepEqual(withUid.writes[0].data, { fcmTokens: { 'bad:1': withUid.DELETE } });

  // Without userId (older cached admin client): indexed FieldPath query, never full collection scan.
  const noUid = loadDirect(USERS);
  await assert.rejects(
    noUid.sendDirectNotification({ auth: { token: { admin: true } }, data: { token: 'bad:1', title: 'T', body: 'B' } }),
    err => err.code === 'failed-precondition' && err.details.prunedDocs === 2
  );
  assert.equal(noUid.docReads.length, 0);
  assert.equal(noUid.queries.length, 1);
  assert.deepEqual(noUid.queries[0].field.segments, ['fcmTokens', 'bad:1']);

  // Admin panel client passes userId: uid in sendDirectNotification payload.
  const cardSrc = fs.readFileSync(path.resolve(__dirname, '../scripts/admin/user-cards.js'), 'utf8');
  assert.match(cardSrc, /send\(\{\s*token,\s*title,\s*body,\s*userId:\s*uid\s*\}\)/);
});

test('all notification triggers cap per-user tokens at 10 and bound notification log arrays at 50', async () => {
  const fcmTokensLib = require('../functions/lib/fcmTokens');
  const bloatedTokens = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`tok-${i}`, { platform: 'web' }]));

  // Multi-admin booking notification: 6 admins x 60 tokens -> 60 dispatched (10/admin), logs capped at 50.
  const admins = Array.from({ length: 6 }, (_, idx) => ({
    id: `admin-${idx}`,
    admin: true,
    fcmTokens: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`a${idx}-t${i}`, { platform: 'web' }])),
  }));
  const fake = makeFakeFirestore(admins);
  const notifs = [];
  const origCol = fake.db.collection;
  fake.db.collection = name => name === 'notifications'
    ? { add: async rec => notifs.push(rec) }
    : origCol(name);
  const sentCounts = [];
  const bookingMod = loadModule('functions/src/bookingReminders.js', {
    'firebase-functions/v2/firestore': { onDocumentCreated: (_o, h) => h },
    'firebase-functions/v2/tasks': { onTaskDispatched: (_o, h) => h },
    'firebase-admin': fake.admin,
    'firebase-admin/functions': { getFunctions: () => ({ taskQueue: () => ({ enqueue: async () => ({}) }) }) },
    '../lib/pruneTokenInUsers': { pruneMultipleTokensInUsers: async () => ({ prunedDocs: 0 }) },
    '../lib/verifiedAdmins': loadModule('functions/lib/verifiedAdmins.js', { 'firebase-admin': fake.admin }),
    '../lib/fcmTokens': fcmTokensLib,
    '../lib/sendMulticast': { sendMulticast: async ({ tokens }) => {
      sentCounts.push(tokens.length);
      return {
        responses: tokens.map(() => ({ success: false, error: { code: 'messaging/internal-error' } })),
        successCount: 0,
        failureCount: tokens.length,
      };
    } },
  });
  await bookingMod.onBookingCreate({
    params: { bookingId: 'b-cap' },
    data: { data: () => ({ classId: 'c1', userId: 'member-1' }), ref: { get: async () => ({ exists: true }), set: async () => {} } },
  });
  assert.deepEqual(sentCounts, [60]);
  assert.equal(notifs[0].totalTokens, 60);
  assert.equal(notifs[0].tokensUsed.length, 50);
  assert.equal(notifs[0].failedTokens.length, 50);

  // Per-member senders: 60 tokens on one member -> 10 dispatched and logged.
  const member = { id: 'u-cap', displayName: 'Ana', fcmTokens: bloatedTokens };
  for (const [label, file, exportName, extraMocks, invoke] of [
    ['sendBookingReminder', 'functions/src/bookingReminders.js', 'sendBookingReminder', { '../lib/verifiedAdmins': {} },
      fn => fn({ data: { classId: 'c1', userId: 'u-cap', interval: 15 } })],
    ['sendTotalPassReminder', 'functions/src/totalPassReminders.js', 'sendTotalPassReminder', {},
      fn => fn({ data: { classId: 'c1', userId: 'u-cap', delayMinutes: 5 } })],
    ['onUserUnlockNotification', 'functions/src/userUnlockNotifications.js', 'onUserUnlockNotification', {},
      fn => fn({ params: { userId: 'u-cap' }, data: { before: { data: () => ({ blacklisted: true }) }, after: { data: () => ({ ...member, blacklisted: false }) } } })],
    ['processWaitlistNotification', 'functions/src/waitlistNotifications.js', 'processWaitlistNotification', {},
      fn => fn({ id: 'w1', classId: 'c1', userId: 'u-cap' })],
  ]) {
    const f = makeFakeFirestore([member]);
    const logged = [];
    const dispatched = [];
    const baseCol = f.db.collection;
    const futureStart = new Date(Date.now() + 60 * 60 * 1000);
    const classDoc = { name: 'TRX', startAt: futureStart, capacity: 4, enrolledCount: 3 };
    f.db.collection = name => name === 'notifications'
      ? { add: async rec => logged.push(rec) }
      : (name === 'bookings' || name === 'classes'
        ? { doc: id => ({ id, get: async () => ({ exists: true, data: () => classDoc, get: k => classDoc[k] }), set: async () => {} }) }
        : baseCol(name));
    const mod = loadModule(file, {
      'firebase-functions/v2/firestore': { onDocumentCreated: (_o, h) => h, onDocumentUpdated: (_o, h) => h, onDocumentDeleted: (_o, h) => h },
      'firebase-functions/v2/tasks': { onTaskDispatched: (_o, h) => h },
      'firebase-admin': f.admin,
      'firebase-admin/functions': { getFunctions: () => ({ taskQueue: () => ({ enqueue: async () => ({}) }) }) },
      '../lib/pruneTokenInUsers': { pruneMultipleTokensInUsers: async () => ({ prunedDocs: 0 }) },
      '../lib/fcmTokens': fcmTokensLib,
      '../lib/sendMulticast': { sendMulticast: async ({ tokens }) => {
        dispatched.push(tokens.length);
        return { responses: tokens.map(() => ({ success: true })), successCount: tokens.length, failureCount: 0 };
      } },
      ...extraMocks,
    });
    await invoke(mod[exportName]);
    assert.deepEqual(dispatched, [10], `${label} must cap dispatched tokens at 10`);
    assert.equal(logged[0].totalTokens, 10, `${label} must log totalTokens=10`);
    assert.equal(logged[0].tokensUsed.length, 10, `${label} must log 10 tokensUsed`);
  }
});

test('extractUserTokens prioritizes the most recent registrations for legacy accounts over the 10-token cap', () => {
  const { extractUserTokens } = require('../functions/lib/fcmTokens');
  const legacyOverCap = {
    'old-bool': true,
    'old-no-ts': { platform: 'iOS' },
    'ts-100': { registeredAt: new Date(100) },
    'ts-900': { registeredAt: { toMillis: () => 900 } },
    'ts-200': { registeredAt: '1970-01-01T00:00:00.200Z' },
    'ts-1200': { registeredAt: { _seconds: 1, _nanoseconds: 200_000_000 } },
    'ts-300': { registeredAt: new Date(300) },
    'ts-1100': { registeredAt: new Date(1100) },
    'ts-400': { registeredAt: new Date(400) },
    'ts-1000': { registeredAt: { toDate: () => new Date(1000) } },
    'ts-500': { registeredAt: new Date(500) },
    'ts-800': { registeredAt: new Date(800) },
    'ts-600': { registeredAt: new Date(600) },
    'ts-700': { registeredAt: new Date(700) },
  };
  const selected = extractUserTokens(legacyOverCap);
  assert.deepEqual(selected, [
    'ts-1200', 'ts-1100', 'ts-1000', 'ts-900', 'ts-800',
    'ts-700', 'ts-600', 'ts-500', 'ts-400', 'ts-300',
  ]);
});
