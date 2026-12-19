// functions/lib/fcmTokens.js
// Caps per-user FCM token extraction and notification log arrays.
// Prevents oversized fcmTokens maps from causing multicast fanout or 1 MiB log writes.
// RELEVANT FILES: functions/lib/sendMulticast.js, functions/src/cancelClass.js, functions/src/bookingReminders.js, functions/src/waitlistNotifications.js

const MAX_TOKENS_PER_USER = 10;
const MAX_LOGGED_TOKENS = 50;

// Extracts a numeric timestamp (ms) from token metadata so recent devices sort first.
function getTokenTimestampMs(meta) {
  if (!meta || typeof meta !== 'object') return 0;
  const raw = meta.registeredAt ?? meta.updatedAt ?? meta.lastSeenAt;
  if (!raw) return 0;
  if (typeof raw.toMillis === 'function') return raw.toMillis();
  if (typeof raw.toDate === 'function') {
    const ms = raw.toDate().getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof raw.getTime === 'function') {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const seconds = typeof raw.seconds === 'number' ? raw.seconds : raw._seconds;
  const nanos = typeof raw.nanoseconds === 'number' ? raw.nanoseconds : raw._nanoseconds;
  if (typeof seconds === 'number' && Number.isFinite(seconds)) {
    return seconds * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6);
  }
  return 0;
}

// Extracts at most maxTokens valid non-empty string keys from a user's fcmTokens map,
// prioritizing the most recent registrations when a legacy account is over the cap.
function extractUserTokens(fcmTokens, maxTokens = MAX_TOKENS_PER_USER) {
  if (!fcmTokens || typeof fcmTokens !== 'object' || Array.isArray(fcmTokens)) return [];
  const limit = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : MAX_TOKENS_PER_USER;
  const entries = [];
  for (const key of Object.keys(fcmTokens)) {
    if (typeof key === 'string' && key.trim().length > 0 && Boolean(fcmTokens[key])) {
      entries.push({ token: key, ts: getTokenTimestampMs(fcmTokens[key]) });
    }
  }
  entries.sort((a, b) => b.ts - a.ts);
  return entries.slice(0, limit).map((entry) => entry.token);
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
