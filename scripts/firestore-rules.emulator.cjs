// scripts/firestore-rules.emulator.cjs
// Tests /users/{userId} Firestore security rules against the real Firebase Emulator.
// Verifies member self-update allowlist, type checks, field deletion blocks, and admin access.
// RELEVANT FILES: firestore.rules, package.json, scripts/admin-booking-auth.test.cjs
const { test, before, after, beforeEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} = require('@firebase/rules-unit-testing');
const { doc, setDoc, updateDoc, deleteField, Timestamp } = require('firebase/firestore');

const PROJECT_ID = 'madness-rules-test';
const MEMBER_UID = 'member-1';
const ADMIN_UID = 'admin-1';

let testEnv;

function parseHostPort(hostPort) {
  const [host, portStr] = (hostPort || '127.0.0.1:8080').split(':');
  return { host, port: Number(portStr) };
}

before(async () => {
  const { host, port } = parseHostPort(process.env.FIRESTORE_EMULATOR_HOST);
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host,
      port,
      rules: fs.readFileSync(path.resolve(__dirname, '../firestore.rules'), 'utf8'),
    },
  });
});

after(async () => {
  if (testEnv) await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users', MEMBER_UID), {
      email: 'ana@example.com',
      displayName: 'Ana',
      photoURL: '',
      createdAt: Timestamp.fromDate(new Date('2026-01-01T00:00:00Z')),
      subscriptionType: 'monthly',
      subscriptionStatus: 'unpaid',
      subscriptionGraceUntil: Timestamp.fromDate(new Date('2026-06-10T00:00:00Z')),
      blacklisted: true,
      lateCancellations: 3,
      blacklistedAt: Timestamp.fromDate(new Date('2026-06-01T00:00:00Z')),
      lastCancelAt: Timestamp.fromDate(new Date('2026-06-01T00:00:00Z')),
      fcmTokens: { 'tok-old': { platform: 'iOS' } },
    });
  });
});

function memberDb() {
  return testEnv.authenticatedContext(MEMBER_UID).firestore();
}

function adminDb() {
  return testEnv.authenticatedContext(ADMIN_UID, { admin: true }).firestore();
}

test('member cannot add admin: true or totalPassVerified: true', async () => {
  const ref = doc(memberDb(), 'users', MEMBER_UID);
  await assertFails(setDoc(ref, { admin: true }, { merge: true }));
  await assertFails(setDoc(ref, { totalPassVerified: true }, { merge: true }));
});

test('member cannot delete blacklisted, lateCancellations, blacklistedAt, or subscriptionStatus', async () => {
  const ref = doc(memberDb(), 'users', MEMBER_UID);
  await assertFails(updateDoc(ref, { blacklisted: deleteField() }));
  await assertFails(updateDoc(ref, { lateCancellations: deleteField() }));
  await assertFails(updateDoc(ref, { blacklistedAt: deleteField() }));
  await assertFails(updateDoc(ref, { subscriptionStatus: deleteField() }));
});

test('member cannot delete required profile fields email or createdAt or overwrite whole doc', async () => {
  const ref = doc(memberDb(), 'users', MEMBER_UID);
  await assertFails(updateDoc(ref, { email: deleteField() }));
  await assertFails(updateDoc(ref, { createdAt: deleteField() }));
  await assertFails(setDoc(ref, { displayName: 'Wiped' }));
});

test('member cannot modify lastCancelAt, subscriptionType, subscriptionGraceUntil, photoURL, or lastActivity', async () => {
  const ref = doc(memberDb(), 'users', MEMBER_UID);
  await assertFails(setDoc(ref, { lastCancelAt: Timestamp.now() }, { merge: true }));
  await assertFails(setDoc(ref, { subscriptionType: 'dropin' }, { merge: true }));
  await assertFails(setDoc(ref, { subscriptionGraceUntil: Timestamp.now() }, { merge: true }));
  await assertFails(updateDoc(ref, { subscriptionGraceUntil: deleteField() }));
  await assertFails(setDoc(ref, { photoURL: 'https://evil.test/x.png' }, { merge: true }));
  await assertFails(setDoc(ref, { lastActivity: Timestamp.now() }, { merge: true }));
});

test('member cannot self-assign dropin or totalpass on create, but can omit subscriptionType', async () => {
  const dropinUid = 'new-dropin';
  await assertFails(setDoc(doc(testEnv.authenticatedContext(dropinUid).firestore(), 'users', dropinUid), {
    email: 'dropin@example.com',
    displayName: '',
    photoURL: '',
    subscriptionType: 'dropin',
    createdAt: Timestamp.now(),
  }));

  const tpUid = 'new-totalpass';
  await assertFails(setDoc(doc(testEnv.authenticatedContext(tpUid).firestore(), 'users', tpUid), {
    email: 'tp@example.com',
    displayName: '',
    photoURL: '',
    subscriptionType: 'totalpass',
    createdAt: Timestamp.now(),
  }));

  const omittedUid = 'new-omitted';
  await assertSucceeds(setDoc(doc(testEnv.authenticatedContext(omittedUid).firestore(), 'users', omittedUid), {
    email: 'omitted@example.com',
    displayName: '',
    photoURL: '',
    createdAt: Timestamp.now(),
  }));
});

test('member cannot write invalid types to allowed fields', async () => {
  const ref = doc(memberDb(), 'users', MEMBER_UID);
  await assertFails(setDoc(ref, { displayName: 12345 }, { merge: true }));
  await assertFails(setDoc(ref, { totalPass: 'true' }, { merge: true }));
  await assertFails(setDoc(ref, { fcmTokens: ['tok-1'] }, { merge: true }));
  await assertFails(setDoc(ref, { fcmUpdatedAt: '2026-12-18' }, { merge: true }));
});

test('member can update displayName, totalPass, fcmTokens, and fcmUpdatedAt', async () => {
  const ref = doc(memberDb(), 'users', MEMBER_UID);
  await assertSucceeds(setDoc(ref, { displayName: 'Ana María' }, { merge: true }));
  await assertSucceeds(setDoc(ref, { totalPass: true }, { merge: true }));
  await assertSucceeds(setDoc(ref, {
    fcmTokens: { 'tok-new': { platform: 'Web' }, 'tok-old': deleteField() },
    fcmUpdatedAt: new Date(),
  }, { merge: true }));
  // Removing the last token leaves fcmTokens as an empty map and must still succeed.
  await assertSucceeds(setDoc(ref, {
    fcmTokens: { 'tok-new': deleteField() },
    fcmUpdatedAt: new Date(),
  }, { merge: true }));
});

test('member fcmTokens updates enforce a 10-entry cap while allowing legacy over-cap maps to shrink', async () => {
  const ref = doc(memberDb(), 'users', MEMBER_UID);
  const makeTokens = (count, prefix = 'tok') =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}-${i}`, { platform: 'Web' }]));

  // Writes up to 10 total entries succeed (replaces initial tok-old via updateDoc).
  await assertSucceeds(updateDoc(ref, { fcmTokens: makeTokens(10), fcmUpdatedAt: Timestamp.now() }));
  // Writing 11 entries fails.
  await assertFails(updateDoc(ref, { fcmTokens: makeTokens(11), fcmUpdatedAt: Timestamp.now() }));
  // Adding an 11th token via merge fails.
  await assertFails(setDoc(ref, { fcmTokens: { 'tok-overflow': { platform: 'Web' } }, fcmUpdatedAt: Timestamp.now() }, { merge: true }));
  // Registering a new device at the 10-token cap while atomically evicting the oldest succeeds.
  await assertSucceeds(setDoc(ref, {
    fcmTokens: { 'tok-0': deleteField(), 'tok-new-device': { platform: 'Web' } },
    fcmUpdatedAt: Timestamp.now(),
  }, { merge: true }));

  // Seed a legacy account that already has 12 tokens above the cap.
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(ctx.firestore(), 'users', MEMBER_UID), { fcmTokens: makeTokens(12, 'legacy') });
  });

  // Unrelated profile updates still succeed without touching fcmTokens.
  await assertSucceeds(setDoc(ref, { displayName: 'Ana Legacy' }, { merge: true }));
  // Adding another token or rotating without shrinking (12 -> 12) fails.
  await assertFails(setDoc(ref, { fcmTokens: { 'legacy-extra': { platform: 'Web' } } }, { merge: true }));
  await assertFails(setDoc(ref, {
    fcmTokens: { 'legacy-0': deleteField(), 'legacy-rotated': { platform: 'Web' } },
  }, { merge: true }));
  // Rotating a token on a legacy over-cap account while atomically pruning down to 10 succeeds.
  await assertSucceeds(setDoc(ref, {
    fcmTokens: {
      'legacy-5': deleteField(),
      'legacy-0': deleteField(),
      'legacy-1': deleteField(),
      'legacy-rotated': { platform: 'Web' },
    },
    fcmUpdatedAt: Timestamp.now(),
  }, { merge: true }));

  // Re-seed 12 legacy tokens and confirm single-token deletion (12 -> 11) still succeeds.
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(ctx.firestore(), 'users', MEMBER_UID), { fcmTokens: makeTokens(12, 'legacy') });
  });
  await assertSucceeds(setDoc(ref, {
    fcmTokens: { 'legacy-0': deleteField() },
    fcmUpdatedAt: Timestamp.now(),
  }, { merge: true }));
});

test('member can still create initial profile matching scripts/member/auth.js', async () => {
  const newUid = 'new-member-2';
  const ref = doc(testEnv.authenticatedContext(newUid).firestore(), 'users', newUid);
  await assertSucceeds(setDoc(ref, {
    email: 'new@example.com',
    displayName: '',
    photoURL: '',
    subscriptionType: 'monthly',
    createdAt: Timestamp.now(),
  }));
});

test('admin with Auth custom claim retains full update permissions', async () => {
  const ref = doc(adminDb(), 'users', MEMBER_UID);
  await assertSucceeds(updateDoc(ref, {
    blacklisted: false,
    lateCancellations: 0,
    totalPassVerified: true,
    subscriptionStatus: 'paid',
  }));
});

test('admin class writes validate image on create and when image changes, while preserving legacy covers on unrelated edits', async () => {
  const ref = doc(adminDb(), 'classes', 'cls-cover-test');
  await assertFails(setDoc(ref, { name: 'Boxeo', image: 'javascript:alert(1)' }));
  await assertFails(setDoc(ref, { name: 'Boxeo', image: 'http://example.com/boxeo.webp' }));
  await assertSucceeds(setDoc(ref, { name: 'Boxeo' }));
  await assertSucceeds(setDoc(ref, { name: 'Boxeo', image: '' }, { merge: true }));
  await assertSucceeds(setDoc(ref, { name: 'Boxeo', image: 'https://example.com/boxeo.webp' }, { merge: true }));

  await assertFails(setDoc(ref, { name: 'Boxeo', image: 'javascript:alert(1)' }, { merge: true }));
  await assertFails(setDoc(ref, { name: 'Boxeo', image: 'http://example.com/boxeo.webp' }, { merge: true }));
  await assertFails(setDoc(ref, { name: 'Boxeo', image: 'https://example.com/a.png" data-probe="attr-injected' }, { merge: true }));
  await assertFails(setDoc(ref, { name: 'Boxeo', image: 'https://example.com/<svg>' }, { merge: true }));
  await assertFails(setDoc(ref, { name: 'Boxeo', image: `https://example.com/${'a'.repeat(500)}` }, { merge: true }));
  await assertFails(setDoc(ref, { name: 'Boxeo', image: 12345 }, { merge: true }));

  // Seed a legacy class doc with a non-https cover and verify unrelated admin edits still succeed.
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'classes', 'cls-legacy-cover'), {
      name: 'Boxeo',
      enrolledCount: 2,
      image: 'http://legacy.invalid/boxeo.png',
    });
  });

  const legacyRef = doc(adminDb(), 'classes', 'cls-legacy-cover');
  await assertSucceeds(setDoc(legacyRef, { name: 'Boxeo Nocturno' }, { merge: true }));
  await assertSucceeds(updateDoc(legacyRef, { enrolledCount: 5 }));
  await assertFails(updateDoc(legacyRef, { image: 'http://insecure.example/new.png' }));
  await assertFails(updateDoc(legacyRef, { image: 'javascript:alert(1)' }));
  await assertSucceeds(updateDoc(legacyRef, { image: 'https://example.com/boxeo-new.webp' }));
});
