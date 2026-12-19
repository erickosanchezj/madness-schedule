// functions/lib/verifiedAdmins.js
// Filters Firestore user docs to accounts holding the Firebase Auth admin custom claim.
// Prevents self-modified /users documents from receiving staff-only booking notifications.
// RELEVANT FILES: functions/src/bookingReminders.js, firestore.rules, scripts/admin-booking-auth.test.cjs
const admin = require('firebase-admin');

const AUTH_BATCH_SIZE = 100;

/**
 * Verifies every candidate admin Firestore document against Firebase Auth custom claims.
 * Only non-disabled Auth accounts with `customClaims.admin === true` are returned.
 */
async function filterVerifiedAdminDocs(candidateDocs = [], authClient = admin.auth()) {
  if (!Array.isArray(candidateDocs) || candidateDocs.length === 0) {
    return [];
  }

  const verifiedUids = new Set();
  for (let i = 0; i < candidateDocs.length; i += AUTH_BATCH_SIZE) {
    const chunk = candidateDocs.slice(i, i + AUTH_BATCH_SIZE);
    const result = await authClient.getUsers(chunk.map((doc) => ({ uid: doc.id })));
    for (const userRecord of result?.users || []) {
      if (userRecord && userRecord.disabled !== true && userRecord.customClaims?.admin === true) {
        verifiedUids.add(userRecord.uid);
      }
    }
  }

  return candidateDocs.filter((doc) => {
    if (verifiedUids.has(doc.id)) return true;
    console.warn('sendAdminBookingNotification: skipping unverified admin doc.', doc.id);
    return false;
  });
}

module.exports = { filterVerifiedAdminDocs };
