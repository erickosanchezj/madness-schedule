// functions/lib/pruneTokenInUsers.js
// Shared helpers to remove invalid FCM tokens from user documents.
// Keeps notification flows efficient by pruning stale device tokens.
// RELEVANT FILES: functions/src/bookingReminders.js, functions/src/waitlistNotifications.js, functions/src/totalPassReminders.js, functions/src/userUnlockNotifications.js
const admin = require('firebase-admin');

/**
 * Extract the fcmTokens map from a Firestore snapshot or lightweight test fake.
 */
function readTokenMap(snap) {
  if (!snap || snap.exists === false) return {};
  if (typeof snap.get === 'function') return snap.get('fcmTokens') || {};
  if (typeof snap.data === 'function') return snap.data()?.fcmTokens || {};
  return {};
}

/**
 * Normalize a Map or plain object of { [userId]: string[] | Set<string> } into Map<string, string[]>.
 */
function normalizeTokensByUser(tokensByUser) {
  const entries =
    tokensByUser && typeof tokensByUser.entries === 'function'
      ? [...tokensByUser.entries()]
      : Object.entries(tokensByUser || {});
  const normalized = new Map();

  for (const [rawUserId, rawTokens] of entries) {
    const userId = typeof rawUserId === 'string' ? rawUserId.trim() : '';
    if (!userId) continue;
    const tokenList =
      typeof rawTokens === 'string'
        ? [rawTokens]
        : rawTokens && typeof rawTokens[Symbol.iterator] === 'function'
          ? [...rawTokens]
          : [];
    const unique = [...new Set(tokenList.filter(Boolean))];
    if (unique.length) normalized.set(userId, unique);
  }

  return normalized;
}

/**
 * Build prune entries from already-loaded user snapshots (0 Firestore reads).
 */
function collectEntriesFromSnaps(db, snaps, uniqueTokens) {
  const entries = [];
  const seenIds = new Set();

  for (const snap of snaps) {
    if (!snap || snap.exists === false) continue;
    const ref = snap.ref || (snap.id ? db.collection('users').doc(snap.id) : null);
    if (!ref) continue;
    const dedupeKey = ref.id || snap.id;
    if (dedupeKey && seenIds.has(dedupeKey)) continue;
    if (dedupeKey) seenIds.add(dedupeKey);

    const tokenMap = readTokenMap(snap);
    const matchingTokens = uniqueTokens.filter((token) => Boolean(tokenMap[token]));
    if (matchingTokens.length) {
      entries.push({ ref, tokens: matchingTokens });
    }
  }

  return entries;
}

/**
 * Commit nested-merge token deletions in chunks of 500 writes.
 */
async function writePruneBatches(db, entries) {
  let batch = db.batch();
  let pendingWrites = 0;
  let prunedDocs = 0;
  const MAX_BATCH_WRITES = 500;

  for (const { ref, tokens } of entries) {
    if (!ref || !tokens.length) continue;
    // Nested object on purpose: with set(..., { merge: true }) a dotted key like
    // "fcmTokens.<token>" is a literal top-level field name, so it would delete nothing.
    const updates = { fcmTokens: {} };
    for (const token of tokens) {
      updates.fcmTokens[token] = admin.firestore.FieldValue.delete();
    }

    batch.set(ref, updates, { merge: true });
    pendingWrites += 1;
    prunedDocs += 1;

    if (pendingWrites === MAX_BATCH_WRITES) {
      // Firestore write batches have a hard limit of 500 operations.
      // Commit and start a new batch to avoid all-or-nothing failures.
      // eslint-disable-next-line no-await-in-loop
      await batch.commit();
      batch = db.batch();
      pendingWrites = 0;
    }
  }

  if (pendingWrites > 0) {
    await batch.commit();
  }

  return prunedDocs;
}

/**
 * Remove one bad FCM token from target user(s), or fall back to an indexed lookup.
 * Delegates to the multi-token helper so both stored shapes work:
 * the old `fcmTokens.<token> = true` and the current metadata object.
 *
 * @param {string} token The FCM token to remove.
 * @param {object} [options] Optional target context ({ userId, userSnap, userSnaps, tokensByUser }).
 * @returns {Promise<{prunedDocs: number, error?: string}>}
 */
async function pruneTokenInUsers(token, options) {
  return pruneMultipleTokensInUsers([token], options);
}

/**
 * Remove bad FCM tokens using caller-provided user targets when available,
 * or an indexed FieldPath query when unscoped. Never scans the full users collection.
 *
 * @param {string[]} tokens Invalid FCM tokens to remove.
 * @param {object} [options] Optional target context:
 *   - tokensByUser: Map<string, string[]|Set<string>> | Record<string, string[]> (0 reads)
 *   - userSnaps / userSnap: already-loaded user DocumentSnapshot(s) (0 reads)
 *   - userId: single user ID to read once and verify before writing (1 read)
 * @returns {Promise<{prunedDocs: number, error?: string}>}
 */
async function pruneMultipleTokensInUsers(tokens = [], options = {}) {
  const db = admin.firestore();
  const opts = options && typeof options === 'object' ? options : {};

  try {
    // Mode 1: Caller already mapped each userId to its invalid tokens (0 reads).
    if (opts.tokensByUser != null) {
      const byUser = normalizeTokensByUser(opts.tokensByUser);
      if (!byUser.size) return { prunedDocs: 0 };
      const entries = [...byUser.entries()].map(([userId, userTokens]) => ({
        ref: db.collection('users').doc(userId),
        tokens: userTokens,
      }));
      const prunedDocs = await writePruneBatches(db, entries);
      return { prunedDocs };
    }

    const uniqueTokens = [...new Set((tokens || []).filter(Boolean))];
    if (!uniqueTokens.length) return { prunedDocs: 0 };

    // Mode 2: Caller already loaded user snapshot(s) (0 reads).
    const providedSnaps = Array.isArray(opts.userSnaps)
      ? opts.userSnaps
      : opts.userSnap
        ? [opts.userSnap]
        : null;
    if (providedSnaps !== null) {
      const entries = collectEntriesFromSnaps(db, providedSnaps, uniqueTokens);
      if (!entries.length) return { prunedDocs: 0 };
      const prunedDocs = await writePruneBatches(db, entries);
      return { prunedDocs };
    }

    // Mode 3: Caller supplied a single userId; read once to avoid creating ghost docs (1 read).
    const targetUserId = typeof opts.userId === 'string' ? opts.userId.trim() : '';
    if (targetUserId) {
      const snap = await db.collection('users').doc(targetUserId).get();
      if (!snap || !snap.exists) return { prunedDocs: 0 };
      const entries = collectEntriesFromSnaps(db, [snap], uniqueTokens);
      if (!entries.length) return { prunedDocs: 0 };
      const prunedDocs = await writePruneBatches(db, entries);
      return { prunedDocs };
    }

    // Mode 4: Unscoped fallback using indexed FieldPath queries (no full collection scan).
    const usersCol = db.collection('users');
    const querySnaps = await Promise.all(
      uniqueTokens.map((token) => {
        const fieldPath = new admin.firestore.FieldPath('fcmTokens', token);
        return usersCol.where(fieldPath, '!=', null).select().get();
      })
    );

    const byDocId = new Map();
    querySnaps.forEach((snap, idx) => {
      const token = uniqueTokens[idx];
      if (!snap || snap.empty) return;
      for (const doc of snap.docs) {
        const ref = doc.ref || (doc.id ? usersCol.doc(doc.id) : null);
        if (!ref) continue;
        const key = ref.id || doc.id;
        if (!byDocId.has(key)) byDocId.set(key, { ref, tokens: new Set() });
        byDocId.get(key).tokens.add(token);
      }
    });

    if (!byDocId.size) return { prunedDocs: 0 };

    const entries = [...byDocId.values()].map(({ ref, tokens: tokenSet }) => ({
      ref,
      tokens: [...tokenSet],
    }));
    const prunedDocs = await writePruneBatches(db, entries);
    return { prunedDocs };
  } catch (e) {
    console.error('Failed pruning tokens in users:', e);
    return { prunedDocs: 0, error: e?.message };
  }
}

module.exports = { pruneTokenInUsers, pruneMultipleTokensInUsers };
