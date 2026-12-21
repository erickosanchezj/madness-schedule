// scripts/auth-bot-protection.test.cjs
// Regression tests verifying client-only Turnstile checks are removed from member and admin auth flows.
// Ensures auth delegates directly to Firebase Auth (Identity Platform reCAPTCHA Enterprise) with clear errors.
// RELEVANT FILES: scripts/admin/init.js, scripts/member/actions.js, scripts/member/auth.js, admin.html
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('no auth entry point references client-only Turnstile widgets or getResponse checks', () => {
  const authFiles = [
    'index.html',
    'admin.html',
    'scripts/member/auth.js',
    'scripts/member/actions.js',
    'scripts/admin/init.js',
  ];
  for (const rel of authFiles) {
    const src = read(rel);
    assert.equal(/turnstile/i.test(src), false, `${rel} must not reference Turnstile`);
    assert.equal(src.includes('challenges.cloudflare.com'), false, `${rel} must not load Cloudflare Turnstile`);
  }
});

test('AdminPanel.login ignores stubbed turnstile global, calls Firebase Auth, and formats bot/rate errors', async () => {
  const turnstileCalls = [];
  const authCalls = [];
  let nextReject = null;
  const errEl = {
    textContent: '',
    hidden: true,
    classList: {
      add(cls) { if (cls === 'hidden') errEl.hidden = true; },
      remove(cls) { if (cls === 'hidden') errEl.hidden = false; },
    },
  };
  const inputs = { 'email-input': { value: ' admin@example.com ' }, 'password-input': { value: 'secret-pass' } };

  const sandbox = {
    AdminPanel: {},
    turnstile: {
      getResponse() { turnstileCalls.push('getResponse'); return 'forged-client-marker-not-verified'; },
      reset() { turnstileCalls.push('reset'); },
    },
    document: {
      getElementById: (id) => (id === 'error-message' ? errEl : inputs[id] || null),
    },
    console,
  };
  vm.runInNewContext(read('scripts/admin/init.js'), sandbox);
  sandbox.AdminPanel.auth = {
    signInWithEmailAndPassword(email, pass) {
      authCalls.push({ email, pass });
      return nextReject ? Promise.reject(nextReject) : Promise.resolve({ user: { uid: 'admin-1' } });
    },
  };

  sandbox.AdminPanel.ensureRecaptchaInitialized = () => Promise.resolve();

  // Normal login delegates directly to Firebase Auth without consulting Turnstile.
  await sandbox.AdminPanel.login();
  assert.equal(turnstileCalls.length, 0, 'AdminPanel.login must never call turnstile.getResponse or reset');
  assert.deepEqual(authCalls, [{ email: 'admin@example.com', pass: 'secret-pass' }]);

  // Empty credentials are rejected locally before calling Firebase Auth.
  inputs['password-input'].value = '';
  await sandbox.AdminPanel.login();
  assert.equal(authCalls.length, 1);
  assert.equal(errEl.hidden, false);
  assert.match(errEl.textContent, /correo y contraseña/i);

  // Bot protection rejection surfaces a clear Spanish security verification message.
  inputs['password-input'].value = 'secret-pass';
  nextReject = Object.assign(new Error('CAPTCHA_CHECK_FAILED'), { code: 'auth/captcha-check-failed' });
  await sandbox.AdminPanel.login();
  assert.equal(errEl.hidden, false);
  assert.match(errEl.textContent, /verificación de seguridad/i);
  assert.equal(turnstileCalls.length, 0, 'AdminPanel.login error path must not call turnstile.reset');

  // Script-load failure in Audit mode (auth/internal-error) shows actionable reCAPTCHA guidance, resets init cache, and allows retry.
  sandbox.AdminPanel._recaptchaInitPromise = Promise.resolve();
  nextReject = Object.assign(new Error('Firebase: Error (auth/internal-error).'), { code: 'auth/internal-error' });
  await sandbox.AdminPanel.login();
  assert.equal(errEl.hidden, false);
  assert.match(errEl.textContent, /reCAPTCHA/i);
  assert.match(errEl.textContent, /intenta de nuevo/i);
  assert.equal(sandbox.AdminPanel._recaptchaInitPromise, null, 'AdminPanel.login must reset cached reCAPTCHA init promise for retry');
  nextReject = null;
  await sandbox.AdminPanel.login();
  assert.equal(errEl.hidden, true, 'Successful retry must clear the inline error message');

  // Rate-limiting rejection surfaces a clear Spanish throttle message.
  nextReject = Object.assign(new Error('TOO_MANY_ATTEMPTS'), { code: 'auth/too-many-requests' });
  await sandbox.AdminPanel.login();
  assert.match(errEl.textContent, /Demasiados intentos/i);
});

test('app.handleAuth ignores stubbed turnstile global, calls Firebase Auth, and formats bot/rate errors', async () => {
  const turnstileCalls = [];
  const authCalls = [];
  const alerts = [];
  let resetCalls = 0;
  let nextReject = null;
  let spinnerHidden = true;
  const authErrEl = {
    textContent: '',
    hidden: true,
    classList: {
      add(cls) { if (cls === 'hidden') authErrEl.hidden = true; },
      remove(cls) { if (cls === 'hidden') authErrEl.hidden = false; },
    },
  };

  const inputs = { 'email-input': { value: ' member@example.com ' }, 'password-input': { value: 'member-pass' } };
  const ctx = {
    window: {
      turnstile: {
        getResponse() { turnstileCalls.push('getResponse'); return 'forged-client-marker-not-verified'; },
        reset() { turnstileCalls.push('reset'); },
      },
    },
    document: {
      getElementById: (id) => (id === 'auth-error' ? authErrEl : inputs[id] || null),
    },
    loadingSpinner: {
      classList: {
        remove(cls) { if (cls === 'hidden') spinnerHidden = false; },
        add(cls) { if (cls === 'hidden') spinnerHidden = true; },
      },
    },
    resetAuthRecaptchaReady: () => { resetCalls += 1; },
    auth: {
      signInWithEmailAndPassword(email, pass) {
        authCalls.push({ op: 'signIn', email, pass });
        return nextReject ? Promise.reject(nextReject) : Promise.resolve({ user: { uid: 'm-1' } });
      },
      createUserWithEmailAndPassword(email, pass) {
        authCalls.push({ op: 'signUp', email, pass });
        return nextReject ? Promise.reject(nextReject) : Promise.resolve({ user: { uid: 'm-2' } });
      },
    },
    alert: (msg) => alerts.push(msg),
    Set,
    Promise,
    console,
  };
  const appObj = vm.runInNewContext(`${read('scripts/member/actions.js')}\n;app;`, ctx);

  // Both sign-in and sign-up delegate directly to Firebase Auth without reading window.turnstile.
  await appObj.handleAuth(true);
  await appObj.handleAuth(false);
  assert.equal(turnstileCalls.length, 0, 'app.handleAuth must never call window.turnstile.getResponse');
  assert.deepEqual(authCalls, [
    { op: 'signIn', email: 'member@example.com', pass: 'member-pass' },
    { op: 'signUp', email: 'member@example.com', pass: 'member-pass' },
  ]);

  // Missing reCAPTCHA token rejection shows a clear inline Spanish message and hides the spinner.
  nextReject = Object.assign(new Error('MISSING_RECAPTCHA_TOKEN'), { code: 'auth/missing-recaptcha-token' });
  await appObj.handleAuth(true);
  assert.equal(spinnerHidden, true);
  assert.equal(authErrEl.hidden, false);
  assert.match(authErrEl.textContent, /verificación de seguridad/i);

  // Script-load failure in Audit mode (auth/internal-error) shows actionable reCAPTCHA guidance, resets init cache, and allows retry.
  nextReject = Object.assign(new Error('Firebase: Error (auth/internal-error).'), { code: 'auth/internal-error' });
  await appObj.handleAuth(true);
  assert.equal(spinnerHidden, true);
  assert.equal(authErrEl.hidden, false);
  assert.match(authErrEl.textContent, /reCAPTCHA/i);
  assert.match(authErrEl.textContent, /intenta de nuevo/i);
  assert.equal(resetCalls, 2, 'Retryable reCAPTCHA errors must reset cached init promise');
  nextReject = null;
  await appObj.handleAuth(true);
  assert.equal(authErrEl.hidden, true, 'Successful retry must clear the inline auth error');

  // Rate limiting shows a clear Spanish message and hides the spinner.
  nextReject = Object.assign(new Error('TOO_MANY_ATTEMPTS'), { code: 'auth/too-many-requests' });
  await appObj.handleAuth(false);
  assert.equal(spinnerHidden, true);
  assert.match(authErrEl.textContent, /Demasiados intentos/i);
  assert.equal(alerts.length, 0, 'Inline #auth-error should avoid modal alert dialogs');
});

test('both member and admin entry points initialize Firebase reCAPTCHA Enterprise before auth', async () => {
  // 1. Member entry point: ensureAuthRecaptchaReady calls initializeRecaptchaConfig(auth), deduplicates, and recovers on failure.
  const memberAuth = { name: 'member-auth' };
  const memberLoadedUrls = [];
  const memberInitCalls = [];
  let failMemberInit = true;
  const memberCtx = {
    firebase: {
      initializeApp() {},
      firestore: () => ({}),
      auth: () => memberAuth,
      app: () => ({ functions: () => ({ httpsCallable: () => () => {} }) }),
    },
    console: { warn() {} },
    Promise,
  };
  vm.runInNewContext(read('scripts/member/firebase.js'), memberCtx);

  const memberLoader = async (url) => {
    memberLoadedUrls.push(url);
    return {
      initializeRecaptchaConfig: async (a) => {
        memberInitCalls.push(a);
        if (failMemberInit) throw new Error('recaptchaKey undefined');
      },
    };
  };
  await memberCtx.ensureAuthRecaptchaReady(memberLoader);
  assert.equal(memberInitCalls.length, 1);
  assert.equal(memberInitCalls[0], memberAuth);
  assert.equal(memberLoadedUrls[0], 'https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js');

  // After a failed init, a retry succeeds and subsequent calls are memoized.
  failMemberInit = false;
  await Promise.all([
    memberCtx.ensureAuthRecaptchaReady(memberLoader),
    memberCtx.ensureAuthRecaptchaReady(memberLoader),
  ]);
  assert.equal(memberInitCalls.length, 2, 'Successful reCAPTCHA init must be memoized across concurrent calls');

  // Member renderAuthScreen triggers ensureAuthRecaptchaReady proactively, and handleAuth awaits it before sign-in/sign-up.
  const order = [];
  const inputs = { 'email-input': { value: 'u@example.com' }, 'password-input': { value: 'pass123' } };
  const authBtn = { onclick: null };
  const memberFlowCtx = {
    document: { getElementById: (id) => (id === 'auth-button' ? authBtn : id === 'auth-toggle' ? {} : inputs[id] || null) },
    authContainer: { innerHTML: '' },
    loadingSpinner: { classList: { remove() {}, add() {} } },
    lucide: { createIcons() {} },
    ensureAuthRecaptchaReady: async () => { order.push('recaptcha'); },
    auth: {
      signInWithEmailAndPassword: async () => { order.push('signIn'); },
      createUserWithEmailAndPassword: async () => { order.push('signUp'); },
    },
    alert() {},
    Set,
    Promise,
    console,
  };
  const memberApp = vm.runInNewContext(`${read('scripts/member/auth.js')}\n${read('scripts/member/actions.js')}\n;app;`, memberFlowCtx);
  memberFlowCtx.renderAuthScreen(true);
  await memberApp.handleAuth(true);
  await memberApp.handleAuth(false);
  assert.deepEqual(order, ['recaptcha', 'recaptcha', 'signIn', 'recaptcha', 'signUp']);

  // 2. Admin entry point: ensureRecaptchaInitialized calls initializeRecaptchaConfig(this.auth) and login awaits it.
  const adminOrder = [];
  const adminLoadedUrls = [];
  const adminAuth = {
    signInWithEmailAndPassword: async () => { adminOrder.push('adminSignIn'); },
  };
  const errEl = { textContent: '', classList: { add() {}, remove() {} } };
  const adminCtx = {
    AdminPanel: {},
    document: { getElementById: (id) => (id === 'error-message' ? errEl : inputs[id] || null) },
    console: { warn() {} },
    Promise,
  };
  vm.runInNewContext(read('scripts/admin/init.js'), adminCtx);
  adminCtx.AdminPanel.auth = adminAuth;

  await adminCtx.AdminPanel.ensureRecaptchaInitialized(async (url) => {
    adminLoadedUrls.push(url);
    return {
      initializeRecaptchaConfig: async (a) => {
        assert.equal(a, adminAuth);
        adminOrder.push('adminRecaptcha');
      },
    };
  });
  await adminCtx.AdminPanel.login();
  assert.equal(adminLoadedUrls[0], 'https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js');
  assert.deepEqual(adminOrder, ['adminRecaptcha', 'adminSignIn']);
});
