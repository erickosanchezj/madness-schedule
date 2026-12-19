// functions/src/userUnlockNotifications.js
// Observes user blacklist status updates and sends unlock alerts.
// Keeps members informed when they can book again.
// RELEVANT FILES: functions/index.js, admin.html, index.html

const { onDocumentUpdated } = require('firebase-functions/v2/firestore');
const admin = require('firebase-admin');
const { pruneMultipleTokensInUsers } = require('../lib/pruneTokenInUsers');
const { sendMulticast } = require('../lib/sendMulticast');
const { extractUserTokens, capNotificationLogArray } = require('../lib/fcmTokens');

const db = admin.firestore();
const TITLE = 'Cuenta desbloqueada';
const BODY = '¡Han desbloqueado tu cuenta y puedes hacer reservas nuevamente!';

exports.onUserUnlockNotification = onDocumentUpdated(
  { region: 'us-central1', document: 'users/{userId}' },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;

    const wasBlacklisted = before.blacklisted === true;
    const isBlacklisted = after.blacklisted === true;
    if (!wasBlacklisted || isBlacklisted) return;

    const tokens = extractUserTokens(after.fcmTokens);
    if (tokens.length === 0) return;

    const { successCount, failureCount, responses } = await sendMulticast({
      tokens,
      notification: { title: TITLE, body: BODY },
      data: { type: 'account_unlocked' },
    });
    const invalidTokens = [];
    responses.forEach((response, idx) => {
      if (!response.success) {
        const token = tokens[idx];
        const code = response.error?.errorInfo?.code || response.error?.code || '';
        const invalid =
          code === 'messaging/invalid-registration-token' ||
          code === 'messaging/registration-token-not-registered';
        if (invalid) invalidTokens.push(token);
        else console.error('Unlock notification failure', token, code);
      }
    });

    const userId = event.params?.userId;
    await Promise.all([
      pruneMultipleTokensInUsers(
        invalidTokens,
        userId ? { tokensByUser: { [userId]: invalidTokens } } : undefined
      ),
      db.collection('notifications').add({
        type: 'account_unlocked',
        userId,
        userName: after.displayName || after.email || '', // admin list skips the user read
        sentAt: admin.firestore.FieldValue.serverTimestamp(),
        totalTokens: tokens.length,
        tokensUsed: capNotificationLogArray(tokens),
        successCount,
        failureCount,
      }),
    ]);
  }
);
