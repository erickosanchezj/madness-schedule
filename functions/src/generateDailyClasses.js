// functions/src/generateDailyClasses.js
// Scheduled Cloud Function to auto-generate classes from the weekly template.
// Ensures the upcoming week's classes are prepared without manual admin actions.
// RELEVANT FILES: admin.html, functions/index.js, functions/src/bookingReminders.js

const { onSchedule } = require("firebase-functions/v2/scheduler");
const admin = require("firebase-admin");
const { mapConcurrent } = require("../lib/mapConcurrent");

const db = admin.firestore();
const TIME_ZONE = "America/Mexico_City";
const WEEKLY_CRON = "0 16 * * 6"; // 4 PM every Saturday

const timeFormatter = new Intl.DateTimeFormat("es-MX", {
  timeZone: TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function toTimeZone(date, timeZone) {
  const invdate = new Date(date.toLocaleString("en-US", { timeZone }));
  const diff = date.getTime() - invdate.getTime();
  return new Date(date.getTime() - diff);
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 86400000);
}

function buildStartEnd(dateStr, timeStr, duration = 60) {
  const start = new Date(`${dateStr}T${timeStr}:00-06:00`);
  const end = new Date(start.getTime() + Number(duration || 60) * 60000);
  return {
    startAt: admin.firestore.Timestamp.fromDate(start),
    endAt: admin.firestore.Timestamp.fromDate(end),
    classDate: start.toISOString().slice(0, 10),
    timeUTC: start.toISOString().slice(11, 16),
  };
}

exports.generateDailyClasses = onSchedule(
  { region: "us-central1", schedule: WEEKLY_CRON, timeZone: TIME_ZONE },
  async () => {
    console.log("[generateDailyClasses] Starting weekly scheduled run");

    const templateSnap = await db.collection("schedule_template").get();
    if (templateSnap.empty) {
      console.warn("[generateDailyClasses] No schedule_template documents found");
      return { created: 0, reason: "no-template" };
    }

    const weeklySchedule = {};
    templateSnap.forEach((doc) => {
      weeklySchedule[doc.id] = doc.data()?.classes || [];
    });

    const now = toTimeZone(new Date(), TIME_ZONE);
    // Calculate next Monday (start of next week)
    const daysUntilNextMonday = (8 - now.getUTCDay()) % 7 || 7;
    const nextMonday = addDays(now, daysUntilNextMonday);

    // Generate Monday through Saturday (6 days)
    const targets = [];
    for (let i = 0; i < 6; i++) {
      const targetDate = addDays(nextMonday, i);
      targets.push({
        date: targetDate.toISOString().slice(0, 10),
        dow: targetDate.getUTCDay(),
      });
    }

    const pending = [];
    const planned = [];

    for (const target of targets) {
      // Holiday dates are set up separately by an admin, including closed days.
      if (Object.hasOwn(weeklySchedule, `holiday_${target.date}`)) continue;
      const templateForDay = weeklySchedule[String(target.dow)] || [];
      if (!templateForDay.length) continue;

      for (const entry of templateForDay) {
        const rawTime = (entry?.time || "").trim();
        if (!rawTime) continue;

        const duration = Number(entry?.duration || 60);
        const { startAt, endAt, classDate, timeUTC } = buildStartEnd(
          target.date,
          rawTime,
          duration
        );

        planned.push({ entry, duration, startAt, endAt, classDate, timeUTC, localDate: target.date });
      }
    }

    // Read each UTC date once, concurrently, including late classes that roll into Sunday.
    const dates = [...new Set(planned.map((item) => item.classDate))];
    const existingTimesByDate = new Map(await mapConcurrent(dates, async (classDate) => {
      const snap = await db.collection("classes").where("classDate", "==", classDate).get();
      return [classDate, new Set(snap.docs.map((doc) => doc.get("time")))];
    }));

    // Build the batch in template order so duplicate time slots are still skipped.
    for (const { entry, duration, startAt, endAt, classDate, timeUTC, localDate } of planned) {
      const existingTimes = existingTimesByDate.get(classDate);
      if (existingTimes.has(timeUTC)) {
        continue;
      }

      const isTRX = /trx/i.test(entry?.name || "");
      const capacity =
        typeof entry?.capacity === "number"
          ? entry.capacity
          : isTRX
          ? 13
          : 15;

      // Stable IDs make scheduler retries and overlapping runs idempotent.
      const classKey = `${classDate}_${timeUTC.replace(":", "")}`;
      const docRef = db.collection("classes").doc(`generated_${classKey}`);
      const data = {
        name: entry?.name,
        time: timeUTC,
        instructor: entry?.instructor || "Por Asignar",
        duration,
        classDate,
        capacity,
        // Incrementing by zero initializes new classes without resetting live counts.
        enrolledCount: admin.firestore.FieldValue.increment(0),
        startAt,
        endAt,
        description: `Clase de ${entry?.name}`,
        image:
          entry?.image ||
          `https://placehold.co/400x250/1f2937/ffffff?text=${encodeURIComponent(
            entry?.name || "Clase"
          )}`,
      };

      existingTimes.add(timeUTC);
      pending.push({ docRef, data, localDate, summary: {
        id: docRef.id,
        date: classDate,
        time: timeFormatter.format(startAt.toDate()),
        name: entry?.name,
      } });
    }

    if (!pending.length) {
      console.log("[generateDailyClasses] Schedule already up to date");
      return { created: 0 };
    }

    // A holiday can be saved while this job is running. Reading overrides in
    // the same transaction as the writes prevents recreating regular classes.
    const created = await db.runTransaction(async tx => {
      const localDates = [...new Set(pending.map(item => item.localDate))];
      const overrides = await Promise.all(localDates.map(date =>
        tx.get(db.collection('schedule_template').doc(`holiday_${date}`))));
      const blocked = new Set(localDates.filter((_, i) => overrides[i].exists));
      const accepted = pending.filter(item => !blocked.has(item.localDate));
      accepted.forEach(item => tx.set(item.docRef, item.data, { merge: true }));
      return accepted.map(item => item.summary);
    });
    if (!created.length) return { created: 0 };
    console.log(
      `[generateDailyClasses] Created ${created.length} classes:`,
      created
    );

    const notificationRecord = {
      type: "daily-classes",
      classId: "Generación automática",
      userId: `Se generaron ${created.length} clases`,
      // Display names, so the admin list does not try to read these as document ids.
      className: "Generación automática",
      userName: `Se generaron ${created.length} clases`,
      sentAt: admin.firestore.FieldValue.serverTimestamp(),
      createdCount: created.length,
      classes: created,
    };

    // Store a summary notification so the admin dashboard highlights the run.
    await db.collection("notifications").add(notificationRecord);

    return { created: created.length, classes: created };
  }
);
