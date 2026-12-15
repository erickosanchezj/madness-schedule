// scripts/admin-calendar-a11y.test.cjs
// Unit tests for admin weekly calendar semantics, mobile weekday switcher, and modal focus return.
// Prevents regressions in WCAG 2.2 SC 2.5.3, 4.1.2, 1.4.10, 2.4.3, and 2.4.7.
// RELEVANT FILES: scripts/admin/calendar.js, scripts/admin/views/week.js, scripts/app-accessibility.js, styles/admin.css

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const calendarSrc = fs.readFileSync(path.join(root, 'scripts/admin/calendar.js'), 'utf8');
const weekViewSrc = fs.readFileSync(path.join(root, 'scripts/admin/views/week.js'), 'utf8');
const a11ySrc = fs.readFileSync(path.join(root, 'scripts/app-accessibility.js'), 'utf8');
const classModalSrc = fs.readFileSync(path.join(root, 'scripts/admin/class-modal.js'), 'utf8');
const adminCssSrc = fs.readFileSync(path.join(root, 'styles/admin.css'), 'utf8');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach(c => set.add(c)),
    remove: (...cls) => cls.forEach(c => set.delete(c)),
    contains: c => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      }
      if (force) set.add(c); else set.delete(c);
      return !!force;
    },
    values: () => [...set]
  };
}

function makeEl(tag, { id = '', classes = [], dataset = {}, attrs = {} } = {}) {
  const attributes = new Map(Object.entries(attrs));
  const listeners = new Map();
  const styles = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    type: '',
    className: classes.join(' '),
    classList: makeClassList(classes),
    dataset: { ...dataset },
    children: [],
    parentNode: null,
    isConnected: true,
    innerHTML: '',
    textContent: '',
    title: '',
    disabled: false,
    style: {
      setProperty: (k, v) => styles.set(k, v),
      getPropertyValue: (k) => styles.get(k) || '',
      top: '', left: '', width: ''
    },
    setAttribute(k, v) { attributes.set(k, String(v)); },
    getAttribute(k) { return attributes.has(k) ? attributes.get(k) : null; },
    hasAttribute(k) { return attributes.has(k); },
    appendChild(child) {
      if (child.tagName === '#FRAGMENT') {
        child.children.forEach(c => { c.parentNode = el; el.children.push(c); });
        return child;
      }
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    remove() {
      el.isConnected = false;
      if (el.parentNode) {
        el.parentNode.children = el.parentNode.children.filter(c => c !== el);
      }
    },
    querySelector(sel) {
      if (sel === '.current-time-line') return el.children.find(c => c.className === 'current-time-line') || null;
      return null;
    },
    getBoundingClientRect: () => ({ left: 52, width: 200, top: 0, height: 600 }),
    getClientRects: () => [{ width: 100, height: 44 }],
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, evt = {}) {
      (listeners.get(type) || []).forEach(fn => fn(evt));
    },
    closest(sel) {
      if (sel.includes('.day-picker-btn') && el.classList.contains('day-picker-btn')) return el;
      if (sel.includes('button') && el.tagName === 'BUTTON') return el;
      return null;
    },
    contains(other) {
      let cur = other;
      while (cur) { if (cur === el) return true; cur = cur.parentNode; }
      return false;
    },
    focus() { el._focused = true; }
  };
  return el;
}

function buildCalendarHarness({ today = '2026-12-15', isMobile = true } = {}) {
  const dayIds = [
    ['monday-grid', 1], ['tuesday-grid', 2], ['wednesday-grid', 3],
    ['thursday-grid', 4], ['friday-grid', 5], ['saturday-grid', 6], ['sunday-grid', 0]
  ];
  const dayLabels = dayIds.map(([, idx]) => makeEl('div', { classes: ['day-label'], dataset: { dayIndex: String(idx) } }));
  const dayGrids = dayIds.map(([id, idx]) => makeEl('div', { id, classes: ['day-grid'], dataset: { dayIndex: String(idx) } }));
  const pickerButtons = dayIds.map(([, idx]) => makeEl('button', {
    classes: ['day-picker-btn'], dataset: { dayIndex: String(idx) }, attrs: { 'aria-pressed': 'false' }
  }));
  const picker = makeEl('div', { classes: ['calendar-day-picker'] });
  pickerButtons.forEach(b => picker.appendChild(b));
  const calendarGrid = makeEl('div', { classes: ['calendar-grid'] });
  dayGrids.forEach(g => calendarGrid.appendChild(g));

  const byId = new Map(dayGrids.map(g => [g.id, g]));
  const document = {
    documentElement: makeEl('html'),
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => {
      if (sel === '.calendar-grid') return calendarGrid;
      if (sel === '.calendar-day-picker') return picker;
      if (sel === '.calendar-grid .current-time-line') return calendarGrid.querySelector('.current-time-line');
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '.calendar-header .day-label') return dayLabels;
      if (sel === '.day-grid') return dayGrids;
      if (sel === '.calendar-day-picker .day-picker-btn') return pickerButtons;
      return [];
    },
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => makeEl('#fragment')
  };

  let openedClass = null;
  const AdminPanel = {
    calendarStartHour: 6,
    calendarEndHour: 22,
    currentTimeTicker: null,
    state: {
      classes: [],
      weekDates: ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'],
      selectedMobileDay: null
    },
    dateHelper: { today: () => today },
    timeFmt: { format: (d) => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}` },
    timePartsFmt: { formatToParts: () => [{ type: 'hour', value: '12' }, { type: 'minute', value: '30' }] },
    formatWeekdayLabel: (iso) => iso,
    updateCalendarHours: () => {},
    renderTodayPanel: () => {},
    showClassModal: (cls) => { openedClass = cls; }
  };

  const sandbox = {
    AdminPanel,
    document,
    window: { matchMedia: () => ({ matches: isMobile }) },
    getComputedStyle: () => ({ getPropertyValue: () => '64px' }),
    DOMPurify: { sanitize: (s) => String(s) },
    setInterval: () => 1,
    clearInterval: () => {}
  };
  vm.runInNewContext(calendarSrc, sandbox);
  return { AdminPanel, dayLabels, dayGrids, picker, pickerButtons, calendarGrid, getOpenedClass: () => openedClass };
}

test('week.js exposes 7 region landmarks and a 7-button mobile weekday switcher', () => {
  const regionMatches = weekViewSrc.match(/class="day-grid"\s+role="region"\s+data-day-index="[0-6]"\s+aria-label="Clases del /g) || [];
  assert.equal(regionMatches.length, 7);
  assert.match(weekViewSrc, /class="calendar-day-picker"\s+role="group"\s+aria-label="Seleccionar día de la semana"/);
  const pickerMatches = weekViewSrc.match(/<button type="button" class="day-picker-btn" data-day-index="[0-6]" aria-pressed="false">/g) || [];
  assert.equal(pickerMatches.length, 7);
});

test('calendar.js renders native button class blocks with visible label first and sr-only suffix', () => {
  const h = buildCalendarHarness({ today: '2026-12-15', isMobile: false });
  h.AdminPanel.state.classes = [{
    id: 'cls-trx-1',
    name: 'TRX',
    instructor: 'Carlos',
    classDate: '2026-12-15',
    localDate: '2026-12-15',
    time: '10:00',
    localTime: '10:00',
    duration: 60,
    enrolledCount: 12,
    capacity: 15
  }];
  h.AdminPanel.renderCalendarGrid();

  const tuesdayGrid = h.dayGrids.find(g => g.id === 'tuesday-grid');
  assert.equal(tuesdayGrid.children.length, 1);
  const block = tuesdayGrid.children[0];
  assert.equal(block.tagName, 'BUTTON');
  assert.equal(block.type, 'button');
  assert.equal(block.dataset.classId, 'cls-trx-1');
  assert.equal(block.hasAttribute('aria-label'), false);
  assert.equal(block.hasAttribute('role'), false);
  assert.equal(block.onkeydown, undefined);
  assert.match(block.innerHTML, /class="class-capacity text-xs text-zinc-300">Carlos<\/span>/);
  assert.match(block.innerHTML, /<span class="sr-only">, termina 11:00, editar clase<\/span>/);
  block.onclick();
  assert.equal(h.getOpenedClass().id, 'cls-trx-1');
});

test('selectCalendarDay switches mobile weekday, preserves selection on re-render, and hides time line off today', () => {
  // 2026-12-15 is Tuesday (dayIndex 2)
  const h = buildCalendarHarness({ today: '2026-12-15', isMobile: true });
  h.AdminPanel.renderCalendarGrid();

  assert.equal(h.AdminPanel.state.selectedMobileDay, 2);
  assert.ok(h.dayGrids.find(g => g.id === 'tuesday-grid').classList.contains('active-mobile-day'));
  assert.equal(h.pickerButtons.find(b => b.dataset.dayIndex === '2').getAttribute('aria-pressed'), 'true');
  assert.ok(h.calendarGrid.querySelector('.current-time-line'));

  // Select Friday (dayIndex 5) via picker click delegation
  const fridayBtn = h.pickerButtons.find(b => b.dataset.dayIndex === '5');
  h.picker.dispatch('click', { target: fridayBtn });

  assert.equal(h.AdminPanel.state.selectedMobileDay, 5);
  assert.ok(h.dayGrids.find(g => g.id === 'friday-grid').classList.contains('active-mobile-day'));
  assert.equal(h.dayGrids.find(g => g.id === 'tuesday-grid').classList.contains('active-mobile-day'), false);
  assert.equal(fridayBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(h.calendarGrid.querySelector('.current-time-line'), null);

  // Live re-render preserves user's selected day
  h.AdminPanel.renderCalendarGrid();
  assert.equal(h.AdminPanel.state.selectedMobileDay, 5);
  assert.ok(h.dayGrids.find(g => g.id === 'friday-grid').classList.contains('active-mobile-day'));
});

test('app-accessibility.js captures keyboard triggers, re-queries class-id on re-render, and falls back when deleted', () => {
  const docListeners = new Map();
  const main = makeEl('main', { id: 'main-content' });
  const createBtn = makeEl('button', { id: 'create-class-btn' });
  const modal = makeEl('div', { id: 'class-modal', classes: ['hidden'] });
  const panel = makeEl('div');
  const firstModalBtn = makeEl('button', { id: 'tab-details' });
  panel.appendChild(firstModalBtn);
  modal.appendChild(panel);
  modal.firstElementChild = panel;
  modal.querySelectorAll = () => [firstModalBtn];

  let currentCard = makeEl('button', { classes: ['class-block'], dataset: { classId: 'cls-42' } });
  let cards = [currentCard];
  let activeElement = currentCard;
  let observerCb = null;

  const focusOf = (el) => { el.focus = () => { activeElement = el; }; };
  [main, createBtn, firstModalBtn, currentCard].forEach(focusOf);

  const document = {
    body: { prepend: () => {} },
    get activeElement() { return activeElement; },
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => ({ 'class-modal': modal, 'main-content': main, 'create-class-btn': createBtn }[id] || null),
    querySelectorAll: (sel) => sel === '.class-block[data-class-id]' ? cards : [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };

  vm.runInNewContext(a11ySrc, {
    document,
    navigator: { onLine: true },
    window: { addEventListener: () => {} },
    MutationObserver: class { constructor(cb) { observerCb = cb; } observe() {} }
  });

  // 1. Keyboard Enter activates card, opens modal, then Firestore re-renders card before close
  docListeners.get('keydown').forEach(fn => fn({ key: 'Enter', target: currentCard }));
  modal.classList.remove('hidden');
  observerCb();
  assert.equal(activeElement, firstModalBtn);

  // Simulate Firestore re-render replacing the card node
  currentCard.isConnected = false;
  const rerenderedCard = makeEl('button', { classes: ['class-block'], dataset: { classId: 'cls-42' } });
  focusOf(rerenderedCard);
  cards = [rerenderedCard];

  modal.classList.add('hidden');
  observerCb();
  assert.equal(activeElement, rerenderedCard);

  // 2. When the class is deleted while modal is open, focus falls back to #create-class-btn
  docListeners.get('keydown').forEach(fn => fn({ key: ' ', target: rerenderedCard }));
  modal.classList.remove('hidden');
  observerCb();
  rerenderedCard.isConnected = false;
  cards = [];

  modal.classList.add('hidden');
  observerCb();
  assert.equal(activeElement, createBtn);
});

test('class-modal.js and admin.css uphold focus handoff, unclipped outlines, and container query rules', () => {
  assert.equal(classModalSrc.includes('saveBtnEl?.focus()'), false);
  assert.match(adminCssSrc, /\.day-grid\s*\{[^}]*overflow:\s*visible;/);
  assert.match(adminCssSrc, /\.day-grid::before\s*\{[^}]*border-radius:\s*inherit;\s*overflow:\s*hidden;/);
  assert.match(adminCssSrc, /\.class-block\s*\{[^}]*text-align:\s*left;/);
  assert.match(adminCssSrc, /\.class-block:focus-visible\s*\{\s*z-index:\s*6;\s*outline-offset:\s*2px;\s*\}/);
  assert.match(adminCssSrc, /\.class-block\s+\.class-capacity\s*\{\s*display:\s*none;\s*\}/);
  assert.equal(adminCssSrc.includes('.class-block > span { display: none; }'), false);
});
