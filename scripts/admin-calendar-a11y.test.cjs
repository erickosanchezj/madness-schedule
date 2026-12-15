// scripts/admin-calendar-a11y.test.cjs
// Unit tests for admin weekly calendar semantics, mobile weekday switcher, and modal focus return.
// Prevents regressions in WCAG 2.2 SC 2.5.3, 4.1.2, 1.4.10, 2.4.3, and 2.4.7.
// RELEVANT FILES: scripts/admin/calendar.js, scripts/admin/views/week.js, scripts/app-accessibility.js, styles/admin.css

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeEl, buildCalendarHarness } = require('./admin-calendar-a11y-harness.cjs');

const root = path.resolve(__dirname, '..');
const weekViewSrc = fs.readFileSync(path.join(root, 'scripts/admin/views/week.js'), 'utf8');
const a11ySrc = fs.readFileSync(path.join(root, 'scripts/app-accessibility.js'), 'utf8');
const classModalSrc = fs.readFileSync(path.join(root, 'scripts/admin/class-modal.js'), 'utf8');
const adminCssSrc = fs.readFileSync(path.join(root, 'styles/admin.css'), 'utf8');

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
