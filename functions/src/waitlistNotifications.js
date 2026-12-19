// functions/src/waitlistNotifications.js
// Handles waitlist push notifications when spots open.
// Alerts users and manages expiration queue.
// RELEVANT FILES: functions/index.js, index.html, firestore.rules

const { onDocumentDeleted } = require('firebase-functions/v2/firestore');
const { onTaskDispatched } = require('firebase-functions/v2/tasks');
const admin = require('firebase-admin');
const { getFunctions } = require('firebase-admin/functions');
const { pruneMultipleTokensInUsers } = require('../lib/pruneTokenInUsers');
const { sendMulticast } = require('../lib/sendMulticast');
const { extractUserTokens, capNotificationLogArray } = require('../lib/fcmTokens');

const db = admin.firestore();
const WAITLIST_EXPIRATION_FQFN = 'projects/madnessscheds/locations/us-central1/functions/onWaitlistExpiration';
const NOTIFICATION_WINDOW_MS = 5 * 60 * 1000;

function toMillis(value) {
  if (typeof value?.toDate === 'function') return value.toDate().getTime();
  if (typeof value?.getTime === 'function') return value.getTime();
  return typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
}

function resolveClassStartMillis(classSnap) {
  const startMs = toMillis(classSnap.get('startAt'));
  if (Number.isFinite(startMs)) return startMs;
  const dateStr = typeof classSnap.get('classDate') === 'string' ? classSnap.get('classDate').trim() : '';
  const timeStr = typeof classSnap.get('time') === 'string' ? classSnap.get('time').trim() : '';
  if (!dateStr || !timeStr) return NaN;
  const normalizedTime = /^\d{1,2}:\d{2}$/.test(timeStr) ? `${timeStr.padStart(5, '0')}:00` : timeStr;
  return Date.parse(`${dateStr}T${normalizedTime}Z`);
}

function hasOpenUnheldSpot(classSnap) {
  if (!classSnap?.exists) return false;
  // Never promote waitlist spots if the class already started or has no valid start time.
  const startMs = resolveClassStartMillis(classSnap);
  if (!Number.isFinite(startMs) || startMs <= Date.now()) return false;
  const capacity = Number(classSnap.get('capacity') || 0);
  const enrolled = Number(classSnap.get('enrolledCount') || 0);
  if (!Number.isFinite(capacity) || capacity < 1 || !Number.isFinite(enrolled) || enrolled >= capacity) {
    return false;
  }
  const holdExpiresMs = toMillis(classSnap.get('waitlistHoldExpiresAt'));
  const holdActive = Boolean(
    classSnap.get('waitlistHoldUserId') && classSnap.get('waitlistHoldWaitlistId') && holdExpiresMs > Date.now()
  );
  return !holdActive;
}

async function notifyNextIfSpotOpen(classId) {
  const classSnap = await db.collection('classes').doc(classId).get();
  if (!hasOpenUnheldSpot(classSnap)) return;
  const nextEntry = await findNextEligibleEntry(classId);
  if (nextEntry) await processWaitlistNotification(nextEntry);
}

async function clearClassHoldIfMatches(classId, waitlistId) {
  if (!classId || !waitlistId) return false;
  const classRef = db.collection('classes').doc(classId);
  const classSnap = await classRef.get();
  if (!classSnap.exists) return false;
  const holdId = classSnap.get('waitlistHoldWaitlistId');
  if (holdId !== waitlistId) return false;
  await classRef.set(
    {
      waitlistHoldUserId: admin.firestore.FieldValue.delete(),
      waitlistHoldWaitlistId: admin.firestore.FieldValue.delete(),
      waitlistHoldExpiresAt: admin.firestore.FieldValue.delete(),
    },
    { merge: true }
  );
  return true;
}

async function rebalanceWaitlistPositions(classId, removedPosition) {
  if (!classId || !removedPosition) return;

  // Keep waitlist positions compact after removing someone from the queue.
  const snap = await db
    .collection('waitlists')
    .where('classId', '==', classId)
    .where('position', '>', removedPosition)
    .get();
  if (snap.empty) return;

  const batch = db.batch();
  snap.forEach((doc) =>
    batch.update(doc.ref, { position: (doc.get('position') || 1) - 1 })
  );
  await batch.commit();
}

async function findNextEligibleEntry(classId) {
  if (!classId) return null;

  // Look at the front of the queue only. This keeps the function cheap and simple.
  const snap = await db
    .collection('waitlists')
    .where('classId', '==', classId)
    .orderBy('position')
    .limit(10)
    .get();

  for (const doc of snap.docs) {
    const userId = doc.get('userId');
    const userSnap = userId ? await db.collection('users').doc(userId).get() : null;
    if (userSnap?.get('blacklisted') === true) {
      // Remove blacklisted users from the queue as we encounter them so they never block it.
      await db.collection('waitlists').doc(doc.id).delete();
      await rebalanceWaitlistPositions(classId, doc.get('position') || 1);
      continue;
    }

    // Skip users who already have an active 5-minute booking window.
    const expires = doc.get('expiresAt');
    const alreadyActive =
      doc.get('notifiedAt') &&
      expires?.toDate &&
      expires.toDate().getTime() > Date.now();
    if (alreadyActive) continue;

    return { id: doc.id, ...doc.data() };
  }

  return null;
}

async function processWaitlistNotification(entry) {
  const { id, classId, userId } = entry || {};
  if (!id || !classId || !userId) return;

  const [userSnap, classSnap] = await Promise.all([
    db.collection('users').doc(userId).get(),
    db.collection('classes').doc(classId).get(),
  ]);

  // Stop if the class was deleted, is full, or already has an active waitlist hold.
  if (!hasOpenUnheldSpot(classSnap)) return;

  if (userSnap.get('blacklisted') === true) {
    // Blacklisted users cannot take waitlist spots, so remove them and move on.
    await db.collection('waitlists').doc(id).delete();
    await rebalanceWaitlistPositions(classId, entry.position || 1);
    const nextEntry = await findNextEligibleEntry(classId);
    if (nextEntry) await processWaitlistNotification(nextEntry);
    return;
  }

  const tokens = extractUserTokens(userSnap.get('fcmTokens'));
  if (tokens.length === 0) {
    // A member who cannot receive the opportunity must not block the queue.
    await db.collection('waitlists').doc(id).delete();
    await rebalanceWaitlistPositions(classId, entry.position || 1);
    const nextEntry = await findNextEligibleEntry(classId);
    if (nextEntry) await processWaitlistNotification(nextEntry);
    return;
  }

  const className = classSnap.get('name') || classSnap.get('title') || 'Clase';
  const expirationTime = Date.now() + NOTIFICATION_WINDOW_MS;
  const expiresAt = admin.firestore.Timestamp.fromMillis(expirationTime);

  const title = 'Cupo disponible';
  const body = `Hay un cupo disponible en ${className}`;

  const res = await sendMulticast({
    tokens,
    notification: { title, body },
    data: { type: 'waitlist_opportunity', classId, waitlistId: id },
  });

  const invalidTokens = [];
  const failedTokens = [];
  res.responses.forEach((r, idx) => {
    if (!r.success) {
      const token = tokens[idx];
      const code = r.error?.errorInfo?.code || r.error?.code || '';
      const invalid =
        code === 'messaging/invalid-registration-token' ||
        code === 'messaging/registration-token-not-registered';
      if (invalid) {
        invalidTokens.push(token);
      } else {
        console.error('Notification failure', token, classId, code);
      }
      failedTokens.push({ token, errorCode: code || 'unknown' });
    }
  });

  const notificationRecord = {
    classId,
    userId,
    type: 'waitlist',
    waitlistId: id,
    // Names stored so the admin list does not read class and user again.
    className,
    userName: userSnap.get('displayName') || userSnap.get('email') || '',
    sentAt: admin.firestore.FieldValue.serverTimestamp(),
    totalTokens: tokens.length,
    tokensUsed: capNotificationLogArray(tokens),
    successCount: res.successCount,
    failureCount: res.failureCount,
    failedTokens: capNotificationLogArray(failedTokens),
  };

  // Logging and token cleanup do not gate the independent hold writes.
  await Promise.all([
    pruneMultipleTokensInUsers(invalidTokens, { userSnaps: [userSnap] }),
    db.collection('notifications').add(notificationRecord),
    db.collection('waitlists').doc(id).set(
      { notifiedAt: admin.firestore.FieldValue.serverTimestamp(), expiresAt },
      { merge: true }
    ),
    db.collection('classes').doc(classId).set(
      { waitlistHoldUserId: userId, waitlistHoldWaitlistId: id, waitlistHoldExpiresAt: expiresAt },
      { merge: true }
    ),
  ]);

  const queue = getFunctions().taskQueue(WAITLIST_EXPIRATION_FQFN);
  await queue.enqueue({ classId, waitlistId: id }, { scheduleTime: new Date(expirationTime) });
}

exports.processWaitlistNotification = processWaitlistNotification;

async function deleteReminderTasks(target, taskNames) {
  if (!Array.isArray(taskNames)) return;
  // Admin SDK deletion takes an ID, including for older records storing a full task name.
  const taskIds = taskNames
    .filter(name => typeof name === 'string')
    .map(name => name.trim().split('/').pop())
    .filter(Boolean);
  if (!taskIds.length) return;

  try {
    const queue = getFunctions().taskQueue(target);
    await Promise.all(taskIds.map(async id => {
      try {
        await queue.delete(id);
      } catch (err) {
        console.error('onBookingDelete: failed to delete reminder task', target, id, err);
      }
    }));
  } catch (err) {
    console.error('onBookingDelete: reminder cleanup failed', target, err);
  }
}

exports.onBookingDelete = onDocumentDeleted(
  { region: 'us-central1', document: 'bookings/{bookingId}' },
  async (event) => {
    const booking = event.data?.data();
    if (!booking) return;

    // Do cleanup after the booking is deleted, alongside the waitlist notification.
    const cleanup = Promise.all([
      deleteReminderTasks('locations/us-central1/functions/sendBookingReminder', booking.reminderTaskNames),
      deleteReminderTasks('locations/us-central1/functions/sendTotalPassReminder', booking.totalPassTaskNames),
    ]);
    try {
      const entry = await findNextEligibleEntry(booking.classId);
      if (entry) await processWaitlistNotification(entry);
    } finally {
      await cleanup;
    }
  }
);

exports.onWaitlistExpiration = onTaskDispatched(
  { region: 'us-central1', rateLimits: { maxConcurrentDispatches: 5 } },
  async (request) => {
    const { classId, waitlistId } = request.data || {};
    if (!classId || !waitlistId) return;

    const ref = db.collection('waitlists').doc(waitlistId);
    const snap = await ref.get();
    if (!snap.exists) {
      await clearClassHoldIfMatches(classId, waitlistId);
      await notifyNextIfSpotOpen(classId);
      return;
    }

    const expires = snap.get('expiresAt');
    if (expires?.toDate && expires.toDate().getTime() > Date.now()) return;

    const position = snap.get('position') || 1;
    await Promise.all([clearClassHoldIfMatches(classId, waitlistId), ref.delete()]);

    await rebalanceWaitlistPositions(classId, position);
    await notifyNextIfSpotOpen(classId);
  }
);
