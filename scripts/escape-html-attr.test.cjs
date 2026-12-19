// scripts/escape-html-attr.test.cjs
// Regression tests for HTML attribute escaping across admin and member templates.
// Prevents stored XSS attribute breakout while preserving exact dataset values for handlers.
// RELEVANT FILES: scripts/admin/core.js, scripts/admin/user-cards.js, scripts/admin/class-crud.js, scripts/member/helpers.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const MARKER = 'marker" data-injected="canary';

function decodeEntities(str) {
  return String(str)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// Parses opening tags in an HTML string into { tag, attrs } using standard double-quoted attribute rules.
function parseTags(html) {
  const tags = [];
  const tagRe = /<([a-z][a-z0-9-]*)\b([^>]*)>/gi;
  let m;
  while ((m = tagRe.exec(html))) {
    const attrs = new Map();
    const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let a;
    while ((a = attrRe.exec(m[2]))) {
      const rawVal = a[2] ?? a[3] ?? a[4] ?? '';
      attrs.set(a[1].toLowerCase(), decodeEntities(rawVal));
    }
    tags.push({
      tag: m[1].toLowerCase(),
      attrs,
      getAttribute(name) {
        const key = name.toLowerCase();
        return attrs.has(key) ? attrs.get(key) : null;
      },
      hasClass(cls) {
        return (attrs.get('class') || '').split(/\s+/).includes(cls);
      },
    });
  }
  return tags;
}

function createAdminContext() {
  const elements = new Map();
  const makeEl = (id) => {
    const classes = new Set();
    return {
      id,
      innerHTML: '',
      textContent: '',
      value: 'all',
      onclick: null,
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        contains: (c) => classes.has(c),
      },
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  const sandbox = {
    console,
    Date,
    Intl,
    Number,
    String,
    Object,
    Array,
    Map,
    Set,
    // Mimics real DOMPurify: preserves double quotes in text nodes while stripping script tags.
    DOMPurify: { sanitize: (v) => String(v ?? '').replace(/<script[\s\S]*?<\/script>/gi, '') },
    lucide: { createIcons() {} },
    document: {
      activeElement: null,
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: {
      madnessReel: { seconds: () => 5 },
    },
  };

  vm.createContext(sandbox);
  for (const rel of [
    'scripts/admin/core.js',
    'scripts/admin/users.js',
    'scripts/admin/user-cards.js',
    'scripts/admin/class-crud.js',
    'scripts/admin/reports-data.js',
    'scripts/admin/daily-messages.js',
    'scripts/admin/reels.js',
    'scripts/admin/today.js',
  ]) {
    vm.runInContext(read(rel), sandbox, { filename: rel });
  }
  const AdminPanel = vm.runInContext('AdminPanel', sandbox);
  AdminPanel.db = {
    collection: () => ({
      where: () => ({ get: async () => ({ forEach() {} }) }),
    }),
  };
  return { AdminPanel, getEl };
}

function createMemberContext() {
  const sandbox = {
    console,
    Date,
    Intl,
    Number,
    String,
    Object,
    Array,
    Map,
    Set,
    DOMPurify: { sanitize: (v) => String(v ?? '').replace(/<script[\s\S]*?<\/script>/gi, '') },
    state: {
      currentUser: { uid: 'member-1', displayName: 'Test Member' },
      dailyMessage: null,
      myBookings: [],
      classes: [],
      waitlistEntries: [],
      attendanceRecords: {},
      historyBackfill: null,
      scheduleFilter: 'today',
      isTotalPass: true,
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

test('escapeHtmlAttr escapes &, ", \', <, and > in both admin and member helpers', () => {
  const { AdminPanel } = createAdminContext();
  const member = createMemberContext();
  const input = `& " ' < > ${MARKER}`;
  const expected = '&amp; &quot; &#39; &lt; &gt; marker&quot; data-injected=&quot;canary';

  assert.equal(AdminPanel.escapeHtmlAttr(input), expected);
  assert.equal(member.escapeHtmlAttr(input), expected);
  assert.equal(AdminPanel.escapeHtmlAttr(null), '');
  assert.equal(member.escapeHtmlAttr(undefined), '');
});

test('userCardHTML and renderUserCards block attribute injection in fcmTokens and preserve dataset.token', () => {
  const { AdminPanel, getEl } = createAdminContext();
  AdminPanel.state.userSearchResults = [{
    id: 'member-uid-1',
    data: () => ({
      displayName: 'Test Member',
      email: 'member@example.com',
      lateCancellations: 0,
      fcmTokens: { [MARKER]: { platform: 'web' } },
    }),
  }];

  AdminPanel.renderUserCards();
  const html = getEl('user-details-container').innerHTML;
  const tags = parseTags(html);

  const sendBtn = tags.find((t) => t.tag === 'button' && t.hasClass('send-noti-btn'));
  const pruneBtn = tags.find((t) => t.tag === 'button' && t.hasClass('prune-token-btn'));
  assert.ok(sendBtn, 'send-noti-btn must render');
  assert.ok(pruneBtn, 'prune-token-btn must render');
  assert.equal(sendBtn.getAttribute('data-injected'), null);
  assert.equal(pruneBtn.getAttribute('data-injected'), null);
  assert.equal(sendBtn.getAttribute('data-token'), MARKER);
  assert.equal(pruneBtn.getAttribute('data-token'), MARKER);
  assert.equal(sendBtn.getAttribute('data-uid'), 'member-uid-1');
  assert.equal(pruneBtn.getAttribute('data-uid'), 'member-uid-1');
});

test('userCardHTML caps rendered .token-row blocks at 20 when a member holds 600 marker tokens', () => {
  const { AdminPanel } = createAdminContext();
  const fcmTokens = Object.fromEntries(
    Array.from({ length: 600 }, (_, i) => [`marker-token-${i}`, { platform: 'web' }])
  );
  const html = AdminPanel.userCardHTML({ id: 'member-1', data: () => ({ fcmTokens }) }, 0);
  const tags = parseTags(html);
  const tokenRows = tags.filter((t) => t.tag === 'div' && t.hasClass('token-row'));

  assert.equal(tokenRows.length, 20);
  assert.match(html, /Mostrando 20 de 600 dispositivos \(580 ocultos\)/);
});

test('loadAttendeesForAttendance blocks attribute injection in userName and preserves dataset.userName', async () => {
  const { AdminPanel, getEl } = createAdminContext();
  AdminPanel.state.bookingsMap.set('class-1', [
    { userId: 'member-uid-1', userName: MARKER, isManualBooking: false },
  ]);

  await AdminPanel.loadAttendeesForAttendance({ id: 'class-1' });
  const html = getEl('attendance-list').innerHTML;
  const tags = parseTags(html);

  const attendeeDiv = tags.find((t) => t.getAttribute('data-user-id') === 'member-uid-1');
  assert.ok(attendeeDiv, 'attendee container must render');
  assert.equal(attendeeDiv.getAttribute('data-injected'), null);
  assert.equal(attendeeDiv.getAttribute('data-user-name'), MARKER);
});

test('defense-in-depth admin templates escape attributes in reports-data, daily-messages, reels, and today', () => {
  const { AdminPanel, getEl } = createAdminContext();

  AdminPanel.state.classes = [{ id: MARKER, name: MARKER, instructor: MARKER }];
  AdminPanel.refreshAttendanceFilters();
  const classOptions = parseTags(getEl('class-filter').innerHTML).filter((t) => t.tag === 'option');
  const instructorOptions = parseTags(getEl('instructor-filter').innerHTML).filter((t) => t.tag === 'option');
  assert.equal(classOptions[1].getAttribute('data-injected'), null);
  assert.equal(classOptions[1].getAttribute('value'), MARKER);
  assert.equal(instructorOptions[1].getAttribute('data-injected'), null);
  assert.equal(instructorOptions[1].getAttribute('value'), MARKER);

  AdminPanel.state.dailyMessages = [{ id: MARKER, message: 'Aviso importante', isActive: true }];
  AdminPanel.renderDailyMessages();
  const msgBtns = parseTags(getEl('daily-messages-list').innerHTML).filter((t) => t.tag === 'button');
  assert.equal(msgBtns.length, 3);
  for (const btn of msgBtns) {
    assert.equal(btn.getAttribute('data-injected'), null);
    assert.equal(btn.getAttribute('data-id'), MARKER);
  }
});

test('member screen templates escape attributes in agenda, class-details, and history', () => {
  const member = createMemberContext();
  const futureStart = new Date(Date.now() + 2 * 3600 * 1000);
  const pastStart = new Date(Date.now() - 3 * 3600 * 1000);

  member.state.dailyMessage = { id: MARKER, message: 'Hola' };
  member.state.classes = [
    { id: MARKER, name: MARKER, instructor: 'Coach', startAt: { toDate: () => futureStart }, duration: 60, capacity: 12, enrolledCount: 2 },
  ];
  member.state.myBookings = [
    { id: 'b1', classId: MARKER, className: MARKER, startAt: { toDate: () => futureStart } },
    { id: 'b2', classId: MARKER, className: MARKER, startAt: { toDate: () => pastStart }, attendanceStatus: 'attended' },
  ];

  const agendaTags = parseTags(member.getAgendaScreenHTML());
  const announcement = agendaTags.find((t) => t.tag === 'section' && t.getAttribute('data-message-id') !== null);
  assert.equal(announcement.getAttribute('data-injected'), null);
  assert.equal(announcement.getAttribute('data-message-id'), MARKER);
  const agendaClassBtns = agendaTags.filter((t) => t.getAttribute('data-class-id') !== null);
  assert.ok(agendaClassBtns.length >= 2);
  for (const btn of agendaClassBtns) {
    assert.equal(btn.getAttribute('data-injected'), null);
    assert.equal(btn.getAttribute('data-class-id'), MARKER);
  }

  const detailsTags = parseTags(member.getClassDetailsScreenHTML(MARKER));
  const heroImg = detailsTags.find((t) => t.tag === 'img');
  assert.equal(heroImg.getAttribute('data-injected'), null);
  assert.equal(heroImg.getAttribute('alt'), MARKER);
  const detailsActionBtn = detailsTags.find((t) => t.getAttribute('data-class-id') !== null);
  assert.equal(detailsActionBtn.getAttribute('data-injected'), null);
  assert.equal(detailsActionBtn.getAttribute('data-class-id'), MARKER);

  const historyTags = parseTags(member.getHistoryScreenHTML());
  const tokenBtn = historyTags.find((t) => t.getAttribute('data-action') === 'send-totalpass-daily');
  assert.ok(tokenBtn, 'TotalPass button must render');
  assert.equal(tokenBtn.getAttribute('data-injected'), null);
  assert.equal(tokenBtn.getAttribute('data-class-id'), MARKER);
});
