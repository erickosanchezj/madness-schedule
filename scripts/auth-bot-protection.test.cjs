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

  // Normal login delegates directly to Firebase Auth without consulting Turnstile.
  sandbox.AdminPanel.login();
  assert.equal(turnstileCalls.length, 0, 'AdminPanel.login must never call turnstile.getResponse or reset');
  assert.deepEqual(authCalls, [{ email: 'admin@example.com', pass: 'secret-pass' }]);

  // Empty credentials are rejected locally before calling Firebase Auth.
  inputs['password-input'].value = '';
  sandbox.AdminPanel.login();
  assert.equal(authCalls.length, 1);
  assert.equal(errEl.hidden, false);
  assert.match(errEl.textContent, /correo y contraseña/i);

  // Bot protection rejection surfaces a clear Spanish security verification message.
  inputs['password-input'].value = 'secret-pass';
  nextReject = Object.assign(new Error('CAPTCHA_CHECK_FAILED'), { code: 'auth/captcha-check-failed' });
  sandbox.AdminPanel.login();
  await tick();
  assert.equal(errEl.hidden, false);
  assert.match(errEl.textContent, /verificación de seguridad/i);
  assert.equal(turnstileCalls.length, 0, 'AdminPanel.login error path must not call turnstile.reset');

  // Rate-limiting rejection surfaces a clear Spanish throttle message.
  nextReject = Object.assign(new Error('TOO_MANY_ATTEMPTS'), { code: 'auth/too-many-requests' });
  sandbox.AdminPanel.login();
  await tick();
  assert.match(errEl.textContent, /Demasiados intentos/i);
});

test('app.handleAuth ignores stubbed turnstile global, calls Firebase Auth, and formats bot/rate errors', async () => {
  const turnstileCalls = [];
  const authCalls = [];
  const alerts = [];
  let nextReject = null;
  let spinnerHidden = true;

  const inputs = { 'email-input': { value: ' member@example.com ' }, 'password-input': { value: 'member-pass' } };
  const ctx = {
    window: {
      turnstile: {
        getResponse() { turnstileCalls.push('getResponse'); return 'forged-client-marker-not-verified'; },
        reset() { turnstileCalls.push('reset'); },
      },
    },
    document: {
      getElementById: (id) => inputs[id] || null,
    },
    loadingSpinner: {
      classList: {
        remove(cls) { if (cls === 'hidden') spinnerHidden = false; },
        add(cls) { if (cls === 'hidden') spinnerHidden = true; },
      },
    },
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
  appObj.handleAuth(true);
  appObj.handleAuth(false);
  assert.equal(turnstileCalls.length, 0, 'app.handleAuth must never call window.turnstile.getResponse');
  assert.deepEqual(authCalls, [
    { op: 'signIn', email: 'member@example.com', pass: 'member-pass' },
    { op: 'signUp', email: 'member@example.com', pass: 'member-pass' },
  ]);

  // Missing reCAPTCHA token rejection shows a clear Spanish message and hides the spinner.
  nextReject = Object.assign(new Error('MISSING_RECAPTCHA_TOKEN'), { code: 'auth/missing-recaptcha-token' });
  appObj.handleAuth(true);
  await tick();
  assert.equal(spinnerHidden, true);
  assert.match(alerts[alerts.length - 1], /verificación de seguridad/i);

  // Rate limiting shows a clear Spanish message and hides the spinner.
  nextReject = Object.assign(new Error('TOO_MANY_ATTEMPTS'), { code: 'auth/too-many-requests' });
  appObj.handleAuth(false);
  await tick();
  assert.equal(spinnerHidden, true);
  assert.match(alerts[alerts.length - 1], /Demasiados intentos/i);
});
