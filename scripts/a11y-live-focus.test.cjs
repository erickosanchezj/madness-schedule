// scripts/a11y-live-focus.test.cjs
// Tests live-region semantics, connection announcements, spinner inertness, and focus preservation.
// Guards WCAG 2.2 SC 4.1.3, 2.4.3, 2.4.1, and 2.4.11 across member and admin scripts.
// RELEVANT FILES: scripts/app-accessibility.js, scripts/member/modal.js, scripts/admin/subscriptions.js, scripts/admin/user-cards.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

function createTimerQueue() {
  let id = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms = 0) { const t = id++; timers.set(t, { fn, ms }); return t; },
    clearTimeout(t) { timers.delete(t); },
    flush(maxMs = Infinity) {
      for (const [t, entry] of [...timers.entries()]) {
        if (entry.ms <= maxMs) { timers.delete(t); entry.fn(); }
      }
    }
  };
}

function createFakeDom() {
  let activeElement = null;
  const byId = new Map();
  const makeNode = (tag, attrs = {}, parent = null) => {
    const classes = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
    let inertVal = false;
    const node = {
      tagName: tag.toUpperCase(), attrs: { ...attrs }, dataset: {}, style: {}, children: [],
      parentElement: parent, isConnected: true, hidden: Boolean(attrs.hidden),
      disabled: Boolean(attrs.disabled), textContent: '',
      get inert() { return inertVal; },
      set inert(v) { inertVal = Boolean(v); if (inertVal && this.contains(activeElement)) activeElement = body; },
      tabIndex: attrs.tabindex !== undefined ? Number(attrs.tabindex) : (['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(tag.toUpperCase()) ? 0 : -1),
      get id() { return this.attrs.id || ''; },
      set id(v) { this.attrs.id = v; if (v) byId.set(v, this); },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        contains: c => classes.has(c),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c)))
      },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      hasAttribute(k) { return k in this.attrs; },
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') byId.set(String(v), this); if (k === 'tabindex') this.tabIndex = Number(v); },
      focus() { if (!this.disabled) activeElement = this; },
      append(...nodes) { nodes.forEach(n => { n.parentElement = this; this.children.push(n); }); },
      prepend(...nodes) { nodes.forEach(n => { n.parentElement = this; this.children.unshift(n); }); },
      contains(target) { for (let cur = target; cur; cur = cur.parentElement) if (cur === this) return true; return false; },
      matches(sel) {
        const clean = sel.replace(/:not\(:disabled\)/g, '').trim();
        if (sel.includes(':not(:disabled)') && this.disabled) return false;
        const tagMatch = clean.match(/^([a-z]+)/i);
        if (tagMatch && this.tagName !== tagMatch[1].toUpperCase()) return false;
        for (const cm of clean.matchAll(/\.([a-z0-9_-]+)/gi)) if (!classes.has(cm[1])) return false;
        for (const am of clean.matchAll(/\[([a-z0-9_-]+)="([^"]*)"\]/gi)) if (this.attrs[am[1]] !== am[2].replace(/\\(.)/g, '$1')) return false;
        return true;
      },
      querySelectorAll(sel) {
        const parts = sel.split(',').map(s => s.trim()), out = [];
        const walk = n => n.children.forEach(c => { if (parts.some(p => c.matches(p))) out.push(c); walk(c); });
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    };
    if (attrs.id) byId.set(attrs.id, node);
    return node;
  };
  const body = makeNode('body');
  activeElement = body;
  const document = {
    body, documentElement: makeNode('html'),
    get activeElement() { return activeElement; }, set activeElement(v) { activeElement = v; },
    createElement: tag => makeNode(tag), getElementById: id => byId.get(id) || null,
    querySelector: sel => body.querySelector(sel), querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() {}
  };
  return { document, body, makeNode };
}

test('HTML and view templates expose live-region semantics and auth main landmark', () => {
  const adminHtml = read('admin.html');
  assert.match(adminHtml, /<p id="error-message"[^>]*role="alert"[^>]*aria-atomic="true"/);
  assert.match(adminHtml, /<p id="daily-message-form-status"[^>]*role="status"[^>]*aria-live="polite"/);
  const classModalView = read('scripts/admin/views/class-modal.js');
  assert.match(classModalView, /<p id="class-time-warning"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(classModalView, /<div id="attendance-status-message"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(read('scripts/admin/views/reports.js'), /<div id="subscription-loading"[^>]*role="status"[^>]*aria-live="polite"/);
  const indexHtml = read('index.html');
  assert.match(indexHtml, /<main id="auth-container" tabindex="-1"/);
  assert.match(indexHtml, /<div id="loading-spinner"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(indexHtml, /id="loading-spinner"[\s\S]*?<span class="sr-only">Cargando…<\/span>/);
});

test('app-accessibility.js handles connection transitions, announce(), and #loading-spinner inertness', () => {
  const { document, body, makeNode } = createFakeDom();
  const timers = createTimerQueue();
  const listeners = new Map();
  let spinnerObserverCb = null;
  const add = (tag, attrs, p) => { const n = makeNode(tag, attrs, p); p.append(n); return n; };
  const appContainer = add('div', { id: 'app-container', class: 'hidden' }, body);
  const mainContent = add('main', { id: 'main-content', tabindex: '-1' }, appContainer);
  const authContainer = add('main', { id: 'auth-container', tabindex: '-1', class: 'hidden' }, body);
  const authBtn = add('button', { id: 'auth-button' }, authContainer);
  const spinner = add('div', { id: 'loading-spinner' }, body);
  const genericModal = add('dialog', { id: 'generic-modal', class: 'hidden' }, body);
  const windowObj = { addEventListener: (t, fn) => (listeners.get(t) || listeners.set(t, []).get(t)).push(fn) };
  const FakeHTMLElement = function () {}; FakeHTMLElement.prototype.inert = false;
  vm.runInNewContext(read('scripts/app-accessibility.js'), {
    document, window: windowObj, navigator: { onLine: true }, HTMLElement: FakeHTMLElement,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    MutationObserver: class { constructor(cb) { spinnerObserverCb = cb; } observe() {} }
  });

  const toggleSpinner = show => { spinner.classList.toggle('hidden', !show); spinnerObserverCb(); };
  assert.equal(appContainer.inert, true); assert.equal(authContainer.inert, true);
  toggleSpinner(false);
  assert.equal(appContainer.inert, false); assert.equal(authContainer.inert, false);
  assert.equal(document.activeElement, body);

  // Failed login: spinner blurs #auth-button via inert, then restores it when hidden.
  appContainer.style.display = 'none'; authContainer.style.display = 'flex';
  authBtn.focus(); toggleSpinner(true);
  assert.equal(document.activeElement, body);
  toggleSpinner(false);
  assert.equal(document.activeElement, authBtn);

  // Successful login: authContainer hides and appContainer shows, so focus falls back to #main-content.
  toggleSpinner(true);
  authContainer.style.display = 'none'; appContainer.style.display = 'flex';
  toggleSpinner(false);
  assert.equal(document.activeElement, mainContent);

  // Profile edit: replaced control is restored by descriptor after spinner hides.
  const oldEdit = add('button', { 'data-action': 'edit-name' }, mainContent);
  oldEdit.focus(); toggleSpinner(true);
  oldEdit.isConnected = false; mainContent.children = [];
  const newEdit = add('button', { 'data-action': 'edit-name' }, mainContent);
  toggleSpinner(false);
  assert.equal(document.activeElement, newEdit);

  genericModal.open = true; genericModal.classList.remove('hidden');
  toggleSpinner(true); toggleSpinner(false);
  assert.equal(appContainer.inert, true); assert.equal(document.activeElement, body);

  const conn = body.children.find(c => c.className === 'connection-status');
  assert.equal(conn.getAttribute('role'), 'status');
  assert.equal(conn.getAttribute('aria-live'), 'polite');
  assert.equal(conn.hidden, true);
  listeners.get('offline').forEach(fn => fn({ type: 'offline' }));
  assert.equal(conn.hidden, false);
  assert.equal(conn.textContent, '');
  timers.flush(0);
  assert.match(conn.textContent, /Sin conexión/);
  listeners.get('online').forEach(fn => fn({ type: 'online' }));
  assert.equal(conn.textContent, '');
  timers.flush(0);
  assert.equal(conn.textContent, 'Conexión restablecida.');
  timers.flush(3000);
  assert.equal(conn.hidden, true);
  assert.equal(conn.textContent, '');
  windowObj.madnessA11y.announce('Guardado', 'polite');
  windowObj.madnessA11y.announce('Error crítico', 'assertive');
  timers.flush(0);
  assert.equal(body.children.find(c => c.dataset.a11yLive === 'polite').textContent, 'Guardado');
  assert.equal(body.children.find(c => c.dataset.a11yLive === 'assertive').textContent, 'Error crítico');
});

test('withPreservedFocus replays focus by id or data-* selector and falls back cleanly', () => {
  const { document, body, makeNode } = createFakeDom();
  const windowObj = { addEventListener() {} };
  vm.runInNewContext(read('scripts/app-accessibility.js'), {
    document, window: windowObj, navigator: { onLine: true }, setTimeout, clearTimeout
  });

  const container = makeNode('div', { id: 'main-content', tabindex: '-1' }, body);
  const oldBtn = makeNode('button', { 'data-action': 'cancel-booking', 'data-class-id': 'cls-9' }, container);
  container.append(oldBtn);
  body.append(container);
  oldBtn.focus();

  windowObj.madnessA11y.withPreservedFocus(container, () => {
    oldBtn.isConnected = false;
    container.children = [];
    document.activeElement = body;
    container.append(makeNode('button', { 'data-action': 'cancel-booking', 'data-class-id': 'cls-9' }, container));
  }, { fallback: container });
  assert.equal(document.activeElement.getAttribute('data-class-id'), 'cls-9');
  assert.notEqual(document.activeElement, oldBtn);

  windowObj.madnessA11y.withPreservedFocus(container, () => {
    container.children = [];
    document.activeElement = body;
  }, { fallback: container });
  assert.equal(document.activeElement, container);
});

test('member hideModal restores trigger on same screen and #main-content when leaving classDetails', () => {
  const { document, body, makeNode } = createFakeDom();
  const timers = createTimerQueue();
  const windowObj = { addEventListener() {} };
  const FakeHTMLElement = function () {};
  FakeHTMLElement.prototype.inert = false;

  vm.runInNewContext(read('scripts/app-accessibility.js'), {
    document, window: windowObj, navigator: { onLine: true }, HTMLElement: FakeHTMLElement,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout
  });

  const modal = (id, attrs, p) => { const n = makeNode(id, attrs, p); p.append(n); return n; };
  const appContainer = modal('div', { id: 'app-container' }, body);
  const authContainer = modal('main', { id: 'auth-container', tabindex: '-1' }, body);
  const mainContent = modal('main', { id: 'main-content', tabindex: '-1' }, appContainer);
  const loadingSpinner = modal('div', { id: 'loading-spinner', class: 'hidden' }, body);
  const genericModal = modal('dialog', { id: 'generic-modal', class: 'hidden' }, body);
  const modalContent = modal('div', { id: 'modal-content' }, genericModal);
  modal('button', { id: 'modal-close-btn' }, modalContent);
  const navBar = modal('div', { id: 'nav-bar' }, appContainer);
  genericModal.showModal = () => { genericModal.open = true; };
  genericModal.close = () => { genericModal.open = false; };
  const trigger = modal('button', { 'data-action': 'send-totalpass-daily', 'data-class-id': 'c1' }, mainContent);

  const state = { currentScreen: 'history' };
  const ctx = {
    document, window: windowObj, HTMLElement: FakeHTMLElement, state,
    appContainer, authContainer, mainContent, loadingSpinner, navBar,
    DOMPurify: { sanitize: s => String(s) }, lucide: { createIcons() {} },
    requestAnimationFrame: fn => fn(), setTimeout: timers.setTimeout,
    app: {
      navigateTo(screen) {
        state.currentScreen = screen;
        trigger.isConnected = false;
        mainContent.children = [];
        mainContent.append(makeNode('button', { 'data-action': 'send-totalpass-daily', 'data-class-id': 'c1' }, mainContent));
        mainContent.focus();
      }
    }
  };
  vm.runInNewContext(read('scripts/member/modal.js') + '\nthis.showModal=showModal;this.hideModal=hideModal;', ctx);

  trigger.focus();
  ctx.showModal({ success: true, title: 'Listo' });
  ctx.hideModal();
  timers.flush(200);
  assert.equal(document.activeElement.getAttribute('data-action'), 'send-totalpass-daily');

  state.currentScreen = 'classDetails';
  ctx.showModal({ success: true, title: 'Reservado' });
  ctx.hideModal();
  timers.flush(200);
  assert.equal(state.currentScreen, 'agenda');
  assert.equal(document.activeElement, mainContent);
});

test('scroll-to-schedule focuses #horario with tabindex="-1" and auth updates .skip-link href', async () => {
  const { document, body, makeNode } = createFakeDom();
  const horario = makeNode('h2', { id: 'horario' }, body);
  let scrolled = false;
  horario.scrollIntoView = () => { scrolled = true; };
  const btn = makeNode('button', { 'data-action': 'scroll-to-schedule' }, body);
  btn.dataset = { action: 'scroll-to-schedule' };
  btn.closest = () => btn;
  body.append(horario, btn);

  const iCtx = { document, mainContent: body, Map, WeakMap };
  vm.runInNewContext(read('scripts/member/interactions.js') + '\nthis.handleInteraction=handleInteraction;', iCtx);
  iCtx.handleInteraction({ target: btn });
  assert.equal(scrolled, true);
  assert.equal(horario.getAttribute('tabindex'), '-1');
  assert.equal(document.activeElement, horario);

  const skipLink = makeNode('a', { class: 'skip-link', href: '#main-content' }, body);
  body.append(skipLink);
  const authSrc = read('scripts/member/auth.js');
  const cbSrc = '(' + authSrc.match(/auth\.onAuthStateChanged\((async user => \{[\s\S]*?)\n  \}\);/)[1] + '\n})';
  const handler = vm.runInNewContext(cbSrc, {
    console, document, window: { addEventListener() {} },
    state: { currentScreen: 'agenda' }, loadingSpinner: { classList: { remove() {}, add() {} } },
    db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => ({}) }) }) }) },
    authContainer: { style: {} }, appContainer: { style: {} },
    ensureFreshFcmToken: async () => {}, detachListeners() {}, renderAuthScreen() {},
    resumeRefreshHandlersAttached: false, AGENDA_SCREENS: ['agenda'],
    refreshAgendaListenersOnResume() {}, attachAgendaListeners() {}, applyUserData() {}, scheduleRender() {}
  });
  await handler(null);
  assert.equal(skipLink.getAttribute('href'), '#auth-container');
  await handler({ uid: 'u1' });
  assert.equal(skipLink.getAttribute('href'), '#main-content');
});
