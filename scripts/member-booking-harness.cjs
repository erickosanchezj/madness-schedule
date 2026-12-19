// scripts/member-booking-harness.cjs
// Shared in-memory Firestore test fixtures for member booking and waitlist Cloud Functions.
// Keeps member-booking tests modular and under the repository line-length limit.
// RELEVANT FILES: scripts/member-booking.test.cjs, functions/index.js, functions/src/memberBooking.js, functions/src/waitlistNotifications.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const INDEX_STUBS = [
  './lib/pruneTokenInUsers', './src/memberBooking', './src/cancelClass',
  './src/bookingReminders', './src/totalPassReminders', './src/waitlistNotifications',
  './src/generateDailyClasses', './src/userUnlockNotifications',
];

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

function withIndexMocks(baseMocks) {
  const mocks = { ...baseMocks, 'firebase-functions/v2/scheduler': { onSchedule: () => {} } };
  for (const mod of INDEX_STUBS) mocks[mod] = {};
  return mocks;
}

function firestoreFixture(documents, waiters = [], serverNow = new Date('2026-12-15T12:00:00Z')) {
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
    Timestamp: class { static now() { return { toDate: () => serverNow }; } },
    FieldValue: { serverTimestamp: () => 'now', increment: n => n, delete: () => 'removed' },
  });
  const mocks = {
    'firebase-admin': { initializeApp() {}, firestore },
    'firebase-functions/v2/https': { onCall: (_opts, handler) => handler, HttpsError },
  };
  return { db, tx, reads, writes, mocks };
}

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
    '../lib/fcmTokens': require('../functions/lib/fcmTokens'),
    '../lib/sendMulticast': { sendMulticast: async msg => { sent.push(msg); return { responses: msg.tokens.map(() => ({ success: true })), successCount: msg.tokens.length, failureCount: 0 }; } },
  };
  return {
    docs, sent, tasks,
    ...load('functions/src/memberBooking.js', baseMocks),
    ...load('functions/src/waitlistNotifications.js', baseMocks),
    cancelBooking: load('functions/index.js', withIndexMocks(baseMocks)).cancelBooking,
  };
}

module.exports = { HttpsError, load, withIndexMocks, firestoreFixture, statefulHarness };
