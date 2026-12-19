// scripts/cover-image-url.test.cjs
// Unit and regression tests for class cover URL validation, member escaping, admin checks, and Firestore rules.
// Prevents stored XSS attribute breakout via cls.image across member screens and admin class writes.
// RELEVANT FILES: scripts/member/helpers.js, scripts/admin/class-crud.js, scripts/admin/class-modal.js, firestore.rules
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PROBE_IMAGE = 'https://example.com/a.png" data-probe="attr-injected';

function parseImgTags(html) {
  const imgs = [];
  const imgRe = /<img\b([^>]*)>/gi;
  let m;
  while ((m = imgRe.exec(html))) {
    const attrs = new Map();
    const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let a;
    while ((a = attrRe.exec(m[1]))) {
      attrs.set(a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? '');
    }
    imgs.push(attrs);
  }
  return imgs;
}

function createMemberSandbox() {
  const sandbox = {
    console, Date, Intl, Number, String, Object, Array, Map, Set, URL,
    DOMPurify: { sanitize: (v) => String(v ?? '').replace(/<script[\s\S]*?<\/script>/gi, '') },
    state: {
      currentUser: { uid: 'm1', displayName: 'Ana' },
      dailyMessage: null,
      myBookings: [],
      classes: [],
      waitlistEntries: [],
      attendanceRecords: {},
      historyBackfill: null,
      scheduleFilter: 'tomorrow',
      isTotalPass: false,
      subscriptionType: 'monthly',
      subscriptionStatus: 'paid',
      subscriptionGraceUntil: null,
      loading: {},
      errors: {},
    },
    dailyMessageRotation: { messages: [], paused: false },
  };
  vm.createContext(sandbox);
  for (const rel of [
    'scripts/member/helpers.js',
    'scripts/member/screens/class-helpers.js',
    'scripts/member/screens/agenda.js',
    'scripts/member/screens/class-details.js',
    'scripts/member/screens/history.js',
  ]) {
    vm.runInContext(read(rel), sandbox, { filename: rel });
  }
  return sandbox;
}

function createAdminSandbox() {
  const values = new Map();
  const toasts = [];
  const writes = [];
  const getEl = (id) => {
    if (!values.has(id)) {
      values.set(id, { id, value: '', classList: { add() {}, remove() {} }, style: {} });
    }
    return values.get(id);
  };
  const sandbox = {
    console, Date, Intl, Number, String, Object, Array, Map, Set, URL, encodeURIComponent,
    DOMPurify: { sanitize: (v) => String(v ?? '') },
    document: { getElementById: getEl, querySelector: () => null, querySelectorAll: () => [] },
    window: {},
  };
  vm.createContext(sandbox);
  for (const rel of [
    'scripts/admin/core.js',
    'scripts/admin/class-modal.js',
    'scripts/admin/class-crud.js',
  ]) {
    vm.runInContext(read(rel), sandbox, { filename: rel });
  }
  const AdminPanel = vm.runInContext('AdminPanel', sandbox);
  AdminPanel.showToast = (t) => toasts.push(t);
  AdminPanel.hideClassModal = () => {};
  AdminPanel._buildStartEnd = (d, t) => ({ startAt: new Date(), endAt: new Date(), classDate: d, timeUTC: t });
  AdminPanel.db = {
    collection: (name) => ({
      add: async (data) => { writes.push({ op: 'add', name, data }); },
      doc: (id) => ({ set: async (data, opts) => { writes.push({ op: 'set', name, id, data, opts }); } }),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true }) }) }),
    }),
  };
  return { AdminPanel, getEl, toasts, writes };
}

test('coverHelper.safeImageUrl accepts safe https and relative images/ paths and rejects unsafe inputs', () => {
  const ctx = createMemberSandbox();
  const coverHelper = vm.runInContext('coverHelper', ctx);

  assert.equal(coverHelper.safeImageUrl('https://example.com/a.webp'), 'https://example.com/a.webp');
  assert.equal(coverHelper.safeImageUrl('  https://placehold.co/400x250?text=Boxeo  '), 'https://placehold.co/400x250?text=Boxeo');
  assert.equal(coverHelper.safeImageUrl('images/custom.webp'), 'images/custom.webp');
  assert.equal(coverHelper.safeImageUrl('images/thumbs/trx.webp?v=20261218-img'), 'images/thumbs/trx.webp?v=20261218-img');

  const rejected = [
    '',
    '   ',
    null,
    undefined,
    123,
    'javascript:alert(1)',
    'http://example.com/a.png',
    'data:image/svg+xml,<svg onload=alert(1)>',
    PROBE_IMAGE,
    "https://example.com/a.png' onclick='alert(1)",
    'https://example.com/<script>',
    'https://example.com/a b.png',
    'images/../../etc/passwd',
    'images//evil.com/x.png',
    `https://example.com/${'a'.repeat(500)}`,
  ];
  for (const value of rejected) {
    assert.equal(coverHelper.safeImageUrl(value), null, `Expected null for: ${String(value)}`);
    assert.equal(coverHelper.forClass({ name: 'Boxeo', image: value }), 'images/icon-192x192.png');
    assert.equal(coverHelper.thumbForClass({ name: 'Boxeo', image: value }), 'images/icon-192x192.png');
  }
});

test('agenda, classDetails, and history block img attribute breakout from cls.image', () => {
  const ctx = createMemberSandbox();
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
  const past = new Date(Date.now() - 3 * 3600 * 1000);

  ctx.state.classes = [
    { id: 'cls-upcoming', name: 'Boxeo', duration: 60, startAt: { toDate: () => tomorrow }, capacity: 12, enrolledCount: 1, image: PROBE_IMAGE },
    { id: 'cls-past', name: 'Boxeo', duration: 60, startAt: { toDate: () => past }, capacity: 12, enrolledCount: 1, image: PROBE_IMAGE },
  ];
  ctx.state.myBookings = [
    { id: 'b-past', classId: 'cls-past', className: 'Boxeo', startAt: { toDate: () => past }, attendanceStatus: 'attended' },
  ];

  const screens = [
    ['agenda', ctx.getAgendaScreenHTML()],
    ['classDetails', ctx.getClassDetailsScreenHTML('cls-upcoming')],
    ['history', ctx.getHistoryScreenHTML()],
  ];

  for (const [name, html] of screens) {
    const imgs = parseImgTags(html);
    assert.ok(imgs.length >= 1, `${name} must render at least one <img>`);
    for (const attrs of imgs) {
      assert.equal(attrs.has('data-probe'), false, `${name} must not allow data-probe attribute injection`);
      assert.equal(attrs.get('src'), 'images/icon-192x192.png', `${name} must fall back to safe default icon`);
    }
  }
});

test('admin createClass and saveClass reject non-https or quoted image URLs and accept valid https URLs', async () => {
  const { AdminPanel, getEl, toasts, writes } = createAdminSandbox();

  // 1. createClass rejects javascript: and quoted URLs without writing to Firestore.
  getEl('class-name').value = 'Boxeo';
  getEl('class-time').value = '10:00';
  getEl('class-date').value = '2026-12-20';
  getEl('class-capacity').value = '15';
  getEl('class-duration').value = '60';
  getEl('class-image').value = 'javascript:alert(1)';
  await AdminPanel.createClass();
  assert.equal(writes.length, 0);
  assert.equal(toasts[0]?.variant, 'error');

  getEl('class-image').value = PROBE_IMAGE;
  await AdminPanel.createClass();
  assert.equal(writes.length, 0);
  assert.equal(toasts[1]?.variant, 'error');

  // 2. createClass accepts valid https:// URL.
  getEl('class-image').value = 'https://example.com/boxeo.webp';
  await AdminPanel.createClass();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].data.image, 'https://example.com/boxeo.webp');

  // 3. saveClass preserves unchanged legacy covers during unrelated edits (rename + enrollment).
  AdminPanel.state.classes = [
    { id: 'cls-1', name: 'Boxeo', localDate: '2026-12-20', localTime: '10:00', duration: 60, capacity: 15, enrolledCount: 2, image: 'http://legacy.invalid/x.png' },
    { id: 'cls-2', name: 'Funcional', localDate: '2026-12-20', localTime: '11:00', duration: 60, capacity: 15, enrolledCount: 0, image: '' },
  ];
  getEl('class-id').value = 'cls-1';
  getEl('class-name').value = 'Boxeo Nocturno';
  getEl('class-enrolled').value = '5';
  getEl('class-image').value = 'http://legacy.invalid/x.png';
  await AdminPanel.saveClass();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].data.name, 'Boxeo Nocturno');
  assert.equal(writes[1].data.enrolledCount, 5);
  assert.equal('image' in writes[1].data, false, 'unchanged legacy cover must be preserved without rewriting image');

  // 4. saveClass still rejects invalid replacement URLs on a class with a legacy cover.
  getEl('class-image').value = 'http://insecure.example/new.png';
  await AdminPanel.saveClass();
  assert.equal(writes.length, 2);
  assert.equal(toasts[toasts.length - 1]?.variant, 'error');

  getEl('class-image').value = PROBE_IMAGE;
  await AdminPanel.saveClass();
  assert.equal(writes.length, 2);
  assert.equal(toasts[toasts.length - 1]?.variant, 'error');

  // 5. saveClass accepts valid https:// replacement URL and preserves existing cover when input is blank.
  getEl('class-image').value = 'https://example.com/boxeo-new.webp';
  await AdminPanel.saveClass();
  assert.equal(writes.length, 3);
  assert.equal(writes[2].data.image, 'https://example.com/boxeo-new.webp');

  getEl('class-image').value = '';
  await AdminPanel.saveClass();
  assert.equal(writes.length, 4);
  assert.equal('image' in writes[3].data, false, 'clearing image input must preserve existing cover');

  // 6. saveClass fills placeholder when both existing cover and input are empty.
  getEl('class-id').value = 'cls-2';
  getEl('class-name').value = 'Funcional Plus';
  getEl('class-image').value = '';
  await AdminPanel.saveClass();
  assert.equal(writes.length, 5);
  assert.match(writes[4].data.image, /^https:\/\/placehold\.co\//);
});

test('firestore.rules enforces validClassImage on create and when image changes on update', () => {
  const rules = read('firestore.rules');
  assert.match(rules, /function validClassImage\(d\)/);
  assert.match(rules, /function classImageUnchanged\(\)/);
  assert.match(rules, /d\.image\.size\(\)\s*<=\s*500/);
  assert.match(rules, /d\.image == '' \|\| d\.image\.matches\('https:\/\/\[\^/);
  assert.match(
    rules,
    /match \/classes\/\{classId\}\s*\{[\s\S]*?allow create:\s*if isAdmin\(\) && validClassImage\(request\.resource\.data\);[\s\S]*?allow update:\s*if isAdmin\(\) && \(classImageUnchanged\(\) \|\| validClassImage\(request\.resource\.data\)\);[\s\S]*?allow delete:\s*if isAdmin\(\);/
  );
});
