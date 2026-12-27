// functions/src/holidaySchedule.js
// Saves an admin's holiday timetable and optionally removes existing classes.
// Applies the schedule, cancellations and date overrides as one transaction.
// RELEVANT FILES: functions/index.js, functions/src/generateDailyClasses.js, scripts/admin/holiday-schedule.js

const admin = require('firebase-admin');
const { HttpsError } = require('firebase-functions/v2/https');
const db = admin.firestore();
const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit'
});
const DAY = 86400000;

function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

function invalid(message) { throw new HttpsError('invalid-argument', message); }

exports.saveHolidaySchedule = async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Inicia sesión.');
  if (request.auth.token?.admin !== true) throw new HttpsError('permission-denied', 'Solo administradores.');
  const { start, end, classes, message, removeExisting } = request.data || {};
  const first = dateValue(start), last = dateValue(end);
  const count = first && last ? (last - first) / DAY + 1 : 0;
  if (!first || !last || count < 1 || count > 31) invalid('El periodo debe tener entre 1 y 31 días.');
  if (start < dateFormatter.format(new Date())) invalid('La fecha inicial no puede estar en el pasado.');
  if (!Array.isArray(classes) || classes.length > 30 || typeof removeExisting !== 'boolean') invalid('Horario inválido.');
  if (typeof message !== 'string' || message.length > 2000) invalid('El mensaje debe tener hasta 2000 caracteres.');

  const slots = new Set();
  for (const entry of classes) {
    if (!entry || !Number.isInteger(entry.weekday) || entry.weekday < 0 || entry.weekday > 6 ||
        typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 100 ||
        typeof entry.instructor !== 'string' || entry.instructor.length > 100 ||
        typeof entry.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(entry.time) ||
        !Number.isInteger(entry.capacity) || entry.capacity < 1 || entry.capacity > 30 ||
        !Number.isInteger(entry.duration) || entry.duration < 30 || entry.duration > 960) invalid('Revisa los datos de cada clase.');
    const key = `${entry.weekday}_${entry.time}`;
    if (slots.has(key)) invalid('No se pueden agregar dos clases a la misma hora y día.');
    slots.add(key);
  }

  const dates = Array.from({ length: count }, (_, i) => new Date(first.getTime() + i * DAY));
  const planned = [];
  for (const date of dates) {
    const day = date.toISOString().slice(0, 10);
    for (const entry of classes.filter(item => item.weekday === date.getUTCDay())) {
      const classStart = new Date(`${day}T${entry.time}:00-06:00`);
      const classDate = classStart.toISOString().slice(0, 10);
      const time = classStart.toISOString().slice(11, 16);
      planned.push({ ref: db.collection('classes').doc(), classDate, time, data: {
        name: entry.name.trim(), instructor: entry.instructor.trim() || 'Por Asignar',
        classDate, time, capacity: entry.capacity, duration: entry.duration, enrolledCount: 0,
        startAt: admin.firestore.Timestamp.fromDate(classStart),
        endAt: admin.firestore.Timestamp.fromDate(new Date(classStart.getTime() + entry.duration * 60000)),
        description: `Clase de ${entry.name.trim()}`,
        image: `https://placehold.co/400x250/1f2937/ffffff?text=${encodeURIComponent(entry.name.trim())}`
      } });
    }
  }
  if (planned.length > 300) invalid('Demasiadas clases; reduce el periodo.');
  const endPlusOne = new Date(last.getTime() + DAY).toISOString().slice(0, 10);
  const query = db.collection('classes').where('classDate', '>=', start).where('classDate', '<=', endPlusOne);
  const messageRef = message.trim() ? db.collection('dailyMessages').doc() : null;

  return db.runTransaction(async tx => {
    const snapshot = await tx.get(query);
    const existing = snapshot.docs.filter(doc => {
      const data = doc.data();
      const instant = data.startAt?.toDate?.() || new Date(`${data.classDate}T${data.time}:00Z`);
      if (!(instant instanceof Date) || Number.isNaN(instant.getTime())) return false;
      const day = dateFormatter.format(instant);
      return day >= start && day <= end;
    });
    const related = removeExisting ? await Promise.all(existing.map(async doc => {
      const [bookings, waitlists] = await Promise.all([
        tx.get(db.collection('bookings').where('classId', '==', doc.id)),
        tx.get(db.collection('waitlists').where('classId', '==', doc.id))
      ]);
      return { bookings: bookings.docs, waitlists: waitlists.docs };
    })) : [];
    const occupied = new Set(removeExisting ? [] : existing.map(doc => {
      const data = doc.data(); return `${data.classDate}_${data.time}`;
    }));
    const toCreate = planned.filter(item => !occupied.has(`${item.classDate}_${item.time}`));
    const cancelled = related.reduce((sum, item) => sum + item.bookings.length, 0);
    const waitCount = related.reduce((sum, item) => sum + item.waitlists.length, 0);
    const writes = dates.length + toCreate.length + (messageRef ? 1 : 0) +
      (removeExisting ? existing.length + cancelled + waitCount : 0);
    if (writes > 450) throw new HttpsError('failed-precondition', 'Hay demasiados cambios; divide el periodo en rangos más pequeños.');

    dates.forEach(date => tx.set(db.collection('schedule_template').doc(`holiday_${date.toISOString().slice(0, 10)}`), { classes: [] }));
    if (removeExisting) {
      existing.forEach(doc => tx.delete(doc.ref));
      related.forEach(item => [...item.bookings, ...item.waitlists].forEach(doc => tx.delete(doc.ref)));
    }
    toCreate.forEach(item => tx.set(item.ref, item.data));
    if (messageRef) tx.set(messageRef, {
      message: message.trim(), isActive: true, startDate: start, endDate: end,
      createdAt: admin.firestore.FieldValue.serverTimestamp(), createdBy: request.auth.uid,
      createdByName: request.auth.token.name || request.auth.token.email || ''
    });
    return { created: toCreate.length, removed: removeExisting ? existing.length : 0, cancelled };
  });
};
