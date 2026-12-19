// functions/lib/fcmTokens.js
// Caps per-user FCM token extraction and notification log arrays.
// Prevents oversized fcmTokens maps from causing multicast fanout or 1 MiB log writes.
// RELEVANT FILES: functions/lib/sendMulticast.js, functions/src/cancelClass.js, functions/src/bookingReminders.js, functions/src/waitlistNotifications.js

const MAX_TOKENS_PER_USER = 10;
const MAX_LOGGED_TOKENS = 50;

// Extracts at most maxTokens valid non-empty string keys from a user's fcmTokens map.
function extractUserTokens(fcmTokens, maxTokens = MAX_TOKENS_PER_USER) {
  if (!fcmTokens || typeof fcmTokens !== 'object' || Array.isArray(fcmTokens)) return [];
  const limit = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : MAX_TOKENS_PER_USER;
  const tokens = [];
  for (const key of Object.keys(fcmTokens)) {
    if (typeof key === 'string' && key.trim().length > 0 && Boolean(fcmTokens[key])) {
      tokens.push(key);
      if (tokens.length >= limit) break;
    }
  }
  return tokens;
}

// Bounds token arrays stored in /notifications so a single log document cannot grow unbounded.
function capNotificationLogArray(items, maxItems = MAX_LOGGED_TOKENS) {
  if (!Array.isArray(items)) return [];
  const limit = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : MAX_LOGGED_TOKENS;
  return items.slice(0, limit);
}

module.exports = {
  MAX_TOKENS_PER_USER,
  MAX_LOGGED_TOKENS,
  extractUserTokens,
  capNotificationLogArray,
};
