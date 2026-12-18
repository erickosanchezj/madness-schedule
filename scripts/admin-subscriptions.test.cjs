// scripts/admin-subscriptions.test.cjs
// Tests accessible table markup, labeled selectors, explicit Aplicar flow, and escaping.
// Runs in Node without Firebase or a browser so regressions fail fast in npm test.
// RELEVANT FILES: scripts/admin/views/reports.js, scripts/admin/subscriptions.js, scripts/admin/subscription-actions.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function loadAdminSubscriptionsContext() {
  const reportsPlaceholder = { outerHTML: '' };
  const subscriptionPlaceholder = { outerHTML: '' };
  const tbody = { innerHTML: '' };
  const loading = { classList: { add() {}, remove() {} } };
  const filter = { value: 'all' };

  const updates = [];
  const toasts = [];
  let confirmCalls = [];
  let confirmResult = false;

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
    DOMPurify: { sanitize: (v) => String(v ?? '') },
    lucide: { createIcons() {} },
    document: {
      querySelector(sel) {
        if (sel === '[data-view="subscriptions"]') return subscriptionPlaceholder;
        if (sel === '[data-view="reports"]') return reportsPlaceholder;
        return null;
      },
      getElementById(id) {
        if (id === 'subscription-users-list') return tbody;
        if (id === 'subscription-loading') return loading;
        if (id === 'subscription-filter') return filter;
        return null;
      },
    },
    AdminPanel: {
      state: { subscriptionUsers: [], subscriptionAllUsers: [] },
      fullDateFmt: new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', dateStyle: 'medium', timeStyle: 'short' }),
      dayShortFmt: new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: 'short' }),
      db: {
        collection(name) {
          return {
            doc(id) {
              return {
                async update(payload) {
                  updates.push({ collection: name, id, payload });
                },
              };
            },
          };
        },
      },
      confirmDialog(opts) {
        confirmCalls.push(opts);
        return Promise.resolve(confirmResult);
      },
      showToast(toast) {
        toasts.push(toast);
      },
    },
  };

  vm.createContext(sandbox);
  for (const rel of [
    'scripts/admin/views/reports.js',
    'scripts/admin/subscriptions.js',
    'scripts/admin/subscription-actions.js',
  ]) {
    vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), sandbox, { filename: rel });
  }

  return {
    AdminPanel: sandbox.AdminPanel,
    document: sandbox.document,
    reportsHtml: subscriptionPlaceholder.outerHTML,
    tbody,
    updates,
    toasts,
    getConfirmCalls: () => confirmCalls,
    setConfirmResult: (v) => { confirmResult = v; },
    resetSpies: () => {
      updates.length = 0;
      toasts.length = 0;
      confirmCalls = [];
    },
  };
}

test('reports.js renders table caption, scope="col", and explicit ARIA table roles', () => {
  const { reportsHtml } = loadAdminSubscriptionsContext();
  assert.match(reportsHtml, /<table[^>]*role="table"/);
  assert.match(reportsHtml, /<caption class="sr-only">Lista de suscripciones de usuarios<\/caption>/);
  assert.match(reportsHtml, /<thead[^>]*role="rowgroup"/);
  assert.match(reportsHtml, /<tr[^>]*role="row"/);
  assert.match(reportsHtml, /<tbody id="subscription-users-list"[^>]*role="rowgroup"/);
  const colHeaders = reportsHtml.match(/<th\b[^>]*scope="col"[^>]*role="columnheader"/g) || [];
  assert.equal(colHeaders.length, 6, 'all six table headers must declare scope="col" and role="columnheader"');
});

test('subscriptions.js renders accessible labels, row roles, explicit Aplicar button, and escapes quotes', () => {
  const { AdminPanel, tbody } = loadAdminSubscriptionsContext();
  AdminPanel.state.subscriptionUsers = [
    {
      id: 'u1',
      displayName: 'Ana "La" López',
      email: 'ana@example.com',
      subscriptionType: 'monthly',
      subscriptionStatus: 'unpaid',
      totalPass: true,
      totalPassVerified: false,
    },
    {
      id: 'u2',
      displayName: '',
      email: 'fallback@example.com',
      subscriptionType: 'dropin',
      subscriptionStatus: 'paid',
    },
  ];

  AdminPanel.renderSubscriptionUsers();
  const html = tbody.innerHTML;

  // Row and cell semantics
  assert.equal((html.match(/<tr role="row">/g) || []).length, 2);
  assert.equal((html.match(/<th scope="row" role="rowheader"/g) || []).length, 2);
  assert.equal((html.match(/<td role="cell"/g) || []).length, 10);

  // Quotes escaped in aria-label and label text
  assert.match(html, /aria-label="Marcar como pagado a Ana &quot;La&quot; López"/);
  assert.match(html, /aria-label="Verificar TotalPass de Ana &quot;La&quot; López"/);
  assert.match(html, /aria-label="Rechazar TotalPass de Ana &quot;La&quot; López"/);
  assert.match(html, /aria-label="Aplicar tipo de suscripción para Ana &quot;La&quot; López"/);
  assert.match(html, /<label class="sr-only" for="subscription-type-u1">Tipo de suscripción para Ana &quot;La&quot; López<\/label>/);

  // Missing displayName falls back to email for accessible labels
  assert.match(html, /<label class="sr-only" for="subscription-type-u2">Tipo de suscripción para fallback@example\.com<\/label>/);
  assert.match(html, /aria-label="Aplicar tipo de suscripción para fallback@example\.com"/);

  // Select uses onSubscriptionTypeChange, never showSubscriptionTypeModal directly
  assert.match(html, /onchange="AdminPanel\.onSubscriptionTypeChange\(this\)"/);
  assert.doesNotMatch(html, /onchange="AdminPanel\.showSubscriptionTypeModal/);

  // Aplicar button starts disabled and has type="button"
  assert.match(html, /<button type="button" data-subscription-apply="u1"[^>]*disabled/);
});

test('empty state row keeps explicit row and cell roles', () => {
  const { AdminPanel, tbody } = loadAdminSubscriptionsContext();
  AdminPanel.state.subscriptionUsers = [];
  AdminPanel.renderSubscriptionUsers();
  assert.match(tbody.innerHTML, /<tr role="row"><td role="cell" colspan="6"/);
});

test('onSubscriptionTypeChange only toggles Aplicar; applySubscriptionType confirms and resets on cancel or write', async () => {
  const { AdminPanel, updates, getConfirmCalls, setConfirmResult, resetSpies } = loadAdminSubscriptionsContext();
  AdminPanel.state.subscriptionUsers = [
    { id: 'u1', displayName: 'Ana López', email: 'ana@example.com', subscriptionType: 'monthly' },
  ];

  const applyBtn = { disabled: true };
  const selectEl = { value: '' };
  const group = {
    querySelector(sel) {
      if (sel === '[data-subscription-apply]') return applyBtn;
      if (sel === '[data-subscription-select]') return selectEl;
      return null;
    },
  };
  selectEl.closest = () => group;
  applyBtn.closest = () => group;

  // Selecting an option enables Aplicar without confirming or writing to Firestore.
  selectEl.value = 'totalpass';
  AdminPanel.onSubscriptionTypeChange(selectEl);
  assert.equal(applyBtn.disabled, false);
  assert.equal(getConfirmCalls().length, 0);
  assert.equal(updates.length, 0);

  // Cancelling confirmation resets select and disables Aplicar without writing.
  setConfirmResult(false);
  await AdminPanel.applySubscriptionType('u1', applyBtn);
  assert.equal(getConfirmCalls().length, 1);
  assert.equal(updates.length, 0);
  assert.equal(selectEl.value, '');
  assert.equal(applyBtn.disabled, true);

  // Confirming writes to Firestore, then resets select and disables Aplicar.
  resetSpies();
  selectEl.value = 'dropin';
  AdminPanel.onSubscriptionTypeChange(selectEl);
  assert.equal(applyBtn.disabled, false);
  setConfirmResult(true);
  await AdminPanel.applySubscriptionType('u1', applyBtn);
  assert.equal(getConfirmCalls().length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(updates)), [{ collection: 'users', id: 'u1', payload: { subscriptionType: 'dropin' } }]);
  assert.equal(selectEl.value, '');
  assert.equal(applyBtn.disabled, true);
});

test('resetSubscriptionControl returns focus to selector before disabling Aplicar only when Aplicar is focused', async () => {
  const { AdminPanel, document, setConfirmResult } = loadAdminSubscriptionsContext();
  AdminPanel.state.subscriptionUsers = [
    { id: 'u1', displayName: 'Ana López', email: 'ana@example.com', subscriptionType: 'monthly' },
  ];

  const events = [];
  const applyBtn = {
    _disabled: true,
    get disabled() { return this._disabled; },
    set disabled(v) {
      this._disabled = v;
      events.push(`disabled:${v}`);
    },
  };
  const selectEl = {
    value: 'totalpass',
    isConnected: true,
    focus() {
      events.push('focus:select');
      document.activeElement = selectEl;
    },
  };
  const group = {
    querySelector(sel) {
      if (sel === '[data-subscription-apply]') return applyBtn;
      if (sel === '[data-subscription-select]') return selectEl;
      return null;
    },
  };
  selectEl.closest = () => group;
  applyBtn.closest = () => group;

  // Enable Aplicar, simulate focus restored to Aplicar on cancel, and verify focus moves before disabling.
  AdminPanel.onSubscriptionTypeChange(selectEl);
  events.length = 0;
  document.activeElement = applyBtn;
  setConfirmResult(false);
  await AdminPanel.applySubscriptionType('u1', applyBtn);
  assert.deepEqual(events, ['focus:select', 'disabled:true']);
  assert.equal(document.activeElement, selectEl);
  assert.equal(selectEl.value, '');
  assert.equal(applyBtn.disabled, true);

  // When focus is elsewhere, resetting must not steal focus.
  events.length = 0;
  const otherEl = { id: 'other' };
  document.activeElement = otherEl;
  selectEl.value = 'dropin';
  applyBtn._disabled = false;
  AdminPanel.resetSubscriptionControl(selectEl, applyBtn);
  assert.deepEqual(events, ['disabled:true']);
  assert.equal(document.activeElement, otherEl);

  // When the selector is disconnected (e.g. row already re-rendered), do not focus it.
  events.length = 0;
  selectEl.isConnected = false;
  document.activeElement = applyBtn;
  applyBtn._disabled = false;
  AdminPanel.resetSubscriptionControl(selectEl, applyBtn);
  assert.deepEqual(events, ['disabled:true']);
});

test('unrecognized or non-string subscriptionStatus never injects raw HTML and firestore.rules enforces affectedKeys()', () => {
  const { AdminPanel, tbody } = loadAdminSubscriptionsContext();
  const probe = '<b data-probe="status-xss">status-probe</b>';
  AdminPanel.state.subscriptionUsers = [
    { id: 'u-xss', displayName: 'Eva', email: 'eva@example.com', subscriptionType: 'monthly', subscriptionStatus: probe },
    { id: 'u-num', displayName: 'Leo', email: 'leo@example.com', subscriptionType: 'monthly', subscriptionStatus: 123 },
    { id: 'u-tp', displayName: 'Mia', email: 'mia@example.com', subscriptionType: 'totalpass', subscriptionStatus: probe },
    { id: 'u-gr', displayName: 'Sol', email: 'sol@example.com', subscriptionType: 'monthly', subscriptionStatus: 'grace_period' },
  ];
  AdminPanel.renderSubscriptionUsers();
  const html = tbody.innerHTML;
  assert.doesNotMatch(html, /data-probe="status-xss"/);
  assert.doesNotMatch(html, /<b\b/);
  assert.equal((html.match(/text-zinc-400">Desconocido<\/td>/g) || []).length, 2);
  assert.match(html, /text-purple-400">TotalPass<\/td>/);
  assert.match(html, /text-amber-400">Periodo de gracia<\/td>/);
  const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  assert.doesNotMatch(rules, /changedKeys\(\)/);
  assert.equal((rules.match(/affectedKeys\(\)/g) || []).length, 2);
});
