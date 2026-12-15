// scripts/admin-calendar-a11y-harness.cjs
// Reusable fake DOM and AdminPanel calendar harness for accessibility unit tests.
// Keeps admin calendar regression tests modular and under the 300-line file limit.
// RELEVANT FILES: scripts/admin-calendar-a11y.test.cjs, scripts/admin/calendar.js, scripts/app-accessibility.js

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const calendarSrc = fs.readFileSync(path.join(root, 'scripts/admin/calendar.js'), 'utf8');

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

module.exports = { makeClassList, makeEl, buildCalendarHarness };
