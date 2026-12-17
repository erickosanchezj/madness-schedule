// scripts/member-scoped-icons-modal.test.cjs
// Tests scoped Lucide icon scans and no-navigation modal dismissal in the member app.
// Prevents full-document icon rescans and scroll resets when closing modals on non-detail screens.
// RELEVANT FILES: scripts/member/render.js, scripts/member/modal.js, scripts/member/auth.js, scripts/member/main.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readMember = rel => fs.readFileSync(path.join(__dirname, 'member', rel), 'utf8');

test('lucide.createIcons is scoped to mainContent, modalContent, and authContainer on dynamic updates', () => {
  const iconCalls = [];
  const lucide = { createIcons: opts => iconCalls.push(opts) };

  const mainContent = { innerHTML: '', contains: () => false, classList: { toggle() {} }, querySelector: () => null };
  vm.runInNewContext(readMember('render.js') + '\nrender();', {
    state: { currentScreen: 'agenda' },
    document: { body: { append() {} }, getElementById: id => (id === 'agenda-background' ? { hidden: false } : null) },
    mainContent, toastEl: {}, lucide,
    getAgendaScreenHTML: () => '<i data-lucide="x"></i>',
    syncBookingActionButtons() {}, updateNavButtons() {},
  });
  assert.strictEqual(iconCalls[0]?.root, mainContent);

  const modalContent = { innerHTML: '', classList: { remove() {}, add() {} }, querySelector: () => null };
  const genericModal = { open: false, classList: { remove() {}, add() {} }, showModal() { this.open = true; }, close() {} };
  vm.runInNewContext(readMember('modal.js') + '\nshowModal({ success: true, title: "Listo" });', {
    document: {
      activeElement: null,
      getElementById: id => (id === 'generic-modal' ? genericModal : id === 'modal-content' ? modalContent : id === 'modal-close-btn' ? {} : null),
    },
    appContainer: {}, authContainer: {}, DOMPurify: { sanitize: s => s },
    requestAnimationFrame: fn => fn(), setTimeout: () => 1, lucide,
  });
  assert.strictEqual(iconCalls[1]?.root, modalContent);

  const authContainer = { innerHTML: '' };
  vm.runInNewContext(readMember('auth.js') + '\nrenderAuthScreen(true);', {
    authContainer,
    document: { getElementById: id => (id === 'auth-button' || id === 'auth-toggle' ? { disabled: false, onclick: null } : null) },
    window: {}, app: { handleAuth() {} }, lucide,
  });
  assert.strictEqual(iconCalls[2]?.root, authContainer);
  assert.equal(iconCalls.length, 3);
  assert.match(readMember('main.js'), /lucide\.createIcons\(\);/);
});

test('hideModal preserves mainContent.scrollTop and focus on agenda, history, and profile, but navigates from classDetails', () => {
  const timers = [], navCalls = [];
  const flush = () => { while (timers.length) timers.shift()(); };
  let activeEl = null;
  const makeFocusEl = name => ({ name, isConnected: true, focus() { activeEl = this; } });
  const mainContent = { scrollTop: 240, focus() { activeEl = this; } };
  const modalContent = { innerHTML: '', classList: { remove() {}, add() {} }, querySelector: () => null };
  const genericModal = { open: false, classList: { remove() {}, add() {} }, showModal() { this.open = true; }, close() { this.open = false; } };
  const state = { currentScreen: 'agenda' };

  const ctx = {
    state, mainContent, appContainer: {}, authContainer: {},
    loadingSpinner: { classList: { contains: () => true } },
    document: {
      get activeElement() { return activeEl; },
      getElementById: id => (id === 'generic-modal' ? genericModal : id === 'modal-content' ? modalContent : id === 'modal-close-btn' ? {} : null),
    },
    DOMPurify: { sanitize: s => s }, lucide: { createIcons() {} },
    requestAnimationFrame: () => 1, setTimeout: fn => { timers.push(fn); return timers.length; },
    app: { navigateTo(screen) { navCalls.push(screen); state.currentScreen = screen; mainContent.scrollTop = 0; } },
  };
  vm.runInNewContext(readMember('modal.js') + '\nthis.showModal=showModal;this.hideModal=hideModal;', ctx);

  for (const screen of ['agenda', 'history', 'profile']) {
    state.currentScreen = screen;
    mainContent.scrollTop = 315;
    const trigger = makeFocusEl(`trigger-${screen}`);
    trigger.focus();
    ctx.showModal({ success: true, title: 'Aviso' });
    ctx.hideModal();
    flush();
    assert.equal(navCalls.length, 0, `hideModal should not navigate on ${screen}`);
    assert.equal(mainContent.scrollTop, 315, `scrollTop should be preserved on ${screen}`);
    assert.strictEqual(activeEl, trigger, `focus should return to trigger on ${screen}`);
    assert.equal(genericModal.open, false);
  }

  state.currentScreen = 'classDetails';
  mainContent.scrollTop = 180;
  ctx.showModal({ success: true, title: '¡Reserva Exitosa!' });
  ctx.hideModal();
  flush();
  assert.deepEqual(navCalls, ['agenda']);
  assert.equal(state.currentScreen, 'agenda');
  assert.equal(mainContent.scrollTop, 0);
  assert.strictEqual(activeEl, mainContent);
});
